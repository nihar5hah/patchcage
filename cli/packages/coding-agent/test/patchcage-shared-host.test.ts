import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { chmod, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { launchGui } from "../src/core/patchcage-launcher.ts";
import { acquireSharedHost, sharedHostStatus, stopSharedHost } from "../src/core/patchcage-shared-host.ts";

vi.mock("../src/core/patchcage-launcher.ts", () => ({ launchGui: vi.fn() }));
afterEach(() => {
	vi.unstubAllEnvs();
	vi.resetAllMocks();
});

async function fixture() {
	const dir = await mkdtemp(join(tmpdir(), "patchcage-host-test-"));
	const file = join(dir, "host.json");
	vi.stubEnv("PATCHCAGE_SHARED_HOST_FILE", file);
	vi.stubEnv("PATCHCAGE_ROOT", new URL("../../../../", import.meta.url).pathname);
	vi.stubEnv("PATCHCAGE_PYTHON", "python3");
	const server = createServer((request, response) => {
		if (request.url !== "/?token=synthetic") {
			response.writeHead(401);
			response.end();
			return;
		}
		response.writeHead(303, { location: "/", "set-cookie": "fixture=synthetic; HttpOnly" });
		response.end();
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("No fixture port");
	const url = `http://127.0.0.1:${address.port}`;
	const host = {
		version: 1 as const,
		url,
		browserUrl: `${url}/?token=synthetic`,
		artexUrl: `${url}/artex`,
		pid: process.pid,
	};
	const launched = { ...host, directory: dir, detach: vi.fn(), stop: vi.fn(async () => {}), wait: async () => {} };
	vi.mocked(launchGui).mockResolvedValue(launched);
	return {
		dir,
		file,
		host,
		launched,
		async close() {
			server.closeAllConnections();
			await new Promise<void>((resolve) => server.close(() => resolve()));
			await rm(dir, { recursive: true, force: true });
		},
	};
}

describe("shared PatchCage host", () => {
	it("serializes concurrent startup and detaches one authenticated host", async () => {
		const f = await fixture();
		try {
			const [first, second] = await Promise.all([acquireSharedHost(), acquireSharedHost()]);
			expect(first).toEqual(second);
			expect(launchGui).toHaveBeenCalledTimes(1);
			expect(f.launched.detach).toHaveBeenCalledTimes(1);
			expect(f.launched.stop).not.toHaveBeenCalled();
			expect((await stat(f.file)).mode & 0o777).toBe(0o600);
			expect(await sharedHostStatus()).toEqual({ url: f.host.url, pid: process.pid });
		} finally {
			await f.close();
		}
	});
	it("reuses, reports, and stops an authenticated loopback HTTPS host", async () => {
		const f = await fixture();
		const url = f.host.url.replace("http:", "https:");
		Object.assign(f.launched, { url, browserUrl: `${url}/?token=synthetic` });
		vi.stubGlobal(
			"fetch",
			vi.fn(
				async () =>
					new Response(null, {
						status: 303,
						headers: { "set-cookie": "fixture=synthetic" },
					}),
			),
		);
		let stopped = false;
		const kill = vi.spyOn(process, "kill").mockImplementation((_pid, signal) => {
			if (signal === 0 && stopped) throw Object.assign(new Error("Stopped fixture"), { code: "ESRCH" });
			if (signal !== 0) stopped = true;
			return true;
		});
		try {
			await acquireSharedHost();
			expect((await acquireSharedHost()).url).toBe(url);
			expect(launchGui).toHaveBeenCalledTimes(1);
			expect(await sharedHostStatus()).toEqual({ url, pid: process.pid });
			await stopSharedHost();
			expect(kill).toHaveBeenCalledWith(process.platform === "win32" ? process.pid : -process.pid, "SIGTERM");
			await expect(readFile(f.file)).rejects.toMatchObject({ code: "ENOENT" });
		} finally {
			kill.mockRestore();
			vi.unstubAllGlobals();
			await f.close();
		}
	});
	it.each(["public", "symlink", "malformed"])("preserves %s state without launching", async (kind) => {
		const f = await fixture();
		try {
			const target = kind === "symlink" ? join(f.dir, "target") : f.file;
			await writeFile(target, kind === "malformed" ? "not json" : JSON.stringify(f.host), { mode: 0o600 });
			if (kind === "public") await chmod(target, 0o644);
			if (kind === "symlink") await symlink(target, f.file);
			const before = await readFile(target);
			await expect(acquireSharedHost()).rejects.toThrow(/private/);
			expect(await readFile(target)).toEqual(before);
			expect(launchGui).not.toHaveBeenCalled();
		} finally {
			await f.close();
		}
	});
	it("refuses to replace or signal an unauthenticated live process", async () => {
		const f = await fixture();
		try {
			await writeFile(f.file, JSON.stringify({ ...f.host, browserUrl: `${f.host.url}/?token=wrong` }), {
				mode: 0o600,
			});
			await expect(acquireSharedHost()).rejects.toThrow("running but unavailable");
			await expect(stopSharedHost()).rejects.toThrow("no process was stopped");
			expect(launchGui).not.toHaveBeenCalled();
			expect(() => process.kill(process.pid, 0)).not.toThrow();
		} finally {
			await f.close();
		}
	});
	it("does not treat HTTP 401 from an unrelated service as an authenticated host", async () => {
		const f = await fixture();
		const unrelated = createServer((_request, response) => {
			response.writeHead(401);
			response.end();
		});
		unrelated.listen(0, "127.0.0.1");
		await once(unrelated, "listening");
		const address = unrelated.address();
		if (!address || typeof address === "string") throw new Error("No unrelated port");
		const url = `http://127.0.0.1:${address.port}`;
		const kill = vi.spyOn(process, "kill");
		try {
			await writeFile(f.file, JSON.stringify({ ...f.host, url, browserUrl: `${url}/?token=synthetic` }), {
				mode: 0o600,
			});
			expect(await sharedHostStatus()).toBeUndefined();
			await expect(stopSharedHost()).rejects.toThrow("no process was stopped");
			expect(kill).not.toHaveBeenCalledWith(process.pid, "SIGTERM");
			expect(kill).not.toHaveBeenCalledWith(-process.pid, "SIGTERM");
		} finally {
			kill.mockRestore();
			unrelated.closeAllConnections();
			await new Promise<void>((resolve) => unrelated.close(() => resolve()));
			await f.close();
		}
	});
	it.skipIf(process.platform === "win32")(
		"falls back to positive leader PID when signaling the process group returns EPERM",
		async () => {
			const f = await fixture();
			await writeFile(f.file, JSON.stringify(f.host), { mode: 0o600 });
			let stopped = false;
			const calls: Array<[number, NodeJS.Signals | 0 | undefined]> = [];
			const kill = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
				calls.push([pid, signal]);
				if (pid === -process.pid) {
					throw Object.assign(new Error("Group denied"), { code: "EPERM" });
				}
				if (pid === process.pid && signal === 0 && stopped) {
					throw Object.assign(new Error("Stopped"), { code: "ESRCH" });
				}
				if (pid === process.pid && signal === "SIGTERM") stopped = true;
				return true;
			});
			try {
				await stopSharedHost();
				expect(calls).toContainEqual([-process.pid, "SIGTERM"]);
				expect(calls).toContainEqual([process.pid, "SIGTERM"]);
				expect(calls.filter(([pid, sig]) => pid === -process.pid && sig === "SIGTERM")).toHaveLength(1);
				await expect(readFile(f.file)).rejects.toMatchObject({ code: "ENOENT" });
			} finally {
				kill.mockRestore();
				await f.close();
			}
		},
	);
	it.skipIf(process.platform === "win32")(
		"explicit stop reaps only the recorded authenticated fixture group",
		async () => {
			const f = await fixture();
			let child: ChildProcess | undefined;
			try {
				const script = join(f.dir, "server.cjs");
				await writeFile(
					script,
					`const {createServer}=require('node:http');
const s=createServer((q,r)=>{r.writeHead(303,{'set-cookie':'fixture=synthetic',location:'/'});r.end()});
s.listen(0,'127.0.0.1',()=>console.log(s.address().port));`,
				);
				child = spawn(process.execPath, [script], { detached: true, stdio: ["ignore", "pipe", "ignore"] });
				const [data] = await once(child.stdout!, "data");
				const url = `http://127.0.0.1:${Number(String(data).trim())}`;
				await writeFile(
					f.file,
					JSON.stringify({ ...f.host, url, browserUrl: `${url}/?token=synthetic`, pid: child.pid }),
					{ mode: 0o600 },
				);
				const exited = once(child, "exit");
				await stopSharedHost();
				await exited;
				expect(() => process.kill(-child!.pid!, 0)).toThrow();
				expect(() => process.kill(process.pid, 0)).not.toThrow();
				await expect(readFile(f.file)).rejects.toMatchObject({ code: "ENOENT" });
			} finally {
				child?.kill("SIGKILL");
				await f.close();
			}
		},
	);
});
