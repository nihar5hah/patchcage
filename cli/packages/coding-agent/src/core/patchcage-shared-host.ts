import { spawn } from "node:child_process";
import { once } from "node:events";
import { constants, existsSync } from "node:fs";
import { type FileHandle, mkdir, open, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { getAgentDir, getPackageDir } from "../config.ts";
import { launchGui } from "./patchcage-launcher.ts";

interface SharedHost {
	version: 1;
	url: string;
	browserUrl: string;
	artexUrl: string;
	pid: number;
}

/** Private discovery state for the PatchCage host, separate from saved conversations. */
export function sharedHostFile(): string {
	return resolve(process.env.PATCHCAGE_SHARED_HOST_FILE ?? join(getAgentDir(), "shared-host.json"));
}

function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
		throw error;
	}
}

/** Read only owner-private regular files; never follow a credential-file symlink. */
async function readHost(file: string): Promise<SharedHost | undefined> {
	let handle: FileHandle;
	try {
		handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw new Error("Could not open private PatchCage host state");
	}
	try {
		const stat = await handle.stat();
		if (
			!stat.isFile() ||
			stat.size > 16_384 ||
			(stat.mode & 0o077) !== 0 ||
			(process.getuid && stat.uid !== process.getuid())
		)
			throw new Error("Invalid private host file");
		const value: unknown = JSON.parse(await handle.readFile("utf8"));
		if (
			!value ||
			typeof value !== "object" ||
			!("version" in value) ||
			value.version !== 1 ||
			!("pid" in value) ||
			typeof value.pid !== "number" ||
			!Number.isSafeInteger(value.pid) ||
			value.pid <= 1 ||
			!("url" in value) ||
			typeof value.url !== "string" ||
			!("browserUrl" in value) ||
			typeof value.browserUrl !== "string" ||
			!("artexUrl" in value) ||
			typeof value.artexUrl !== "string"
		)
			throw new Error("Invalid host state");
		const url = new URL(value.browserUrl);
		if (
			!["http:", "https:"].includes(url.protocol) ||
			!["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) ||
			url.username ||
			url.password ||
			url.origin !== value.url ||
			!url.searchParams.get("token")
		) {
			throw new Error("Invalid host address");
		}
		return { version: 1, pid: value.pid, url: value.url, browserUrl: value.browserUrl, artexUrl: value.artexUrl };
	} catch {
		throw new Error("PatchCage host state must be a valid owner-private file");
	} finally {
		await handle.close();
	}
}

async function authenticate(host: SharedHost): Promise<boolean> {
	// Only the token-exchange URL returning a 303 redirect with a session cookie
	// proves this live process holds the saved PatchCage host token.
	try {
		const response = await fetch(host.browserUrl, { redirect: "manual", signal: AbortSignal.timeout(5_000) });
		await response.body?.cancel();
		return response.status === 303 && response.headers.has("set-cookie");
	} catch {
		return false;
	}
}

/** Serialize host discovery/start/stop across terminal processes without a second session store. */
async function withHostLock<T>(run: (file: string) => Promise<T>): Promise<T> {
	const file = sharedHostFile();
	await mkdir(dirname(file), { recursive: true, mode: 0o700 });
	const root = resolve(process.env.PATCHCAGE_ROOT ?? resolve(getPackageDir(), "../../.."));
	const venv = join(root, ".venv/bin/python");
	const python = process.env.PATCHCAGE_PYTHON ?? (existsSync(venv) ? venv : "python3");
	// The existing Python runtime exposes the kernel lock; process death releases it without stale-lock recovery.
	const child = spawn(python, [join(root, "scripts/shared_host_lock.py"), `${file}.lock`], {
		stdio: ["pipe", "pipe", "ignore"],
		env: { PATH: process.env.PATH ?? "" },
	});
	const exited = once(child, "exit");
	const timeout = AbortSignal.timeout(320_000);
	try {
		const ready = await Promise.race([
			once(child.stdout!, "data", { signal: timeout }).then(([data]) => String(data) === "locked\n"),
			exited.then(() => false),
		]);
		if (!ready) throw new Error("Could not acquire the PatchCage host lock");
		return await run(file);
	} finally {
		child.stdin!.end();
		child.kill("SIGTERM");
		await exited;
	}
}

/** Reuse the authenticated host or publish one owned host, then detach its lifetime from this view. */
export async function acquireSharedHost(): Promise<SharedHost> {
	return withHostLock(async (file) => {
		const previous = await readHost(file);
		if (previous && alive(previous.pid)) {
			if (!(await authenticate(previous))) throw new Error("The saved PatchCage host is running but unavailable");
			return previous;
		}
		if (previous) await rm(file);
		const launched = await launchGui();
		try {
			const host: SharedHost = {
				version: 1,
				url: launched.url,
				browserUrl: launched.browserUrl,
				artexUrl: launched.artexUrl,
				pid: launched.pid,
			};
			await writeFile(file, JSON.stringify(host), { mode: 0o600, flag: "wx" });
			launched.detach();
			return host;
		} catch (error) {
			await launched.stop();
			throw error;
		}
	});
}

/** Report a saved running host without printing its authentication material. */
export async function sharedHostStatus(): Promise<{ url: string; pid: number } | undefined> {
	const host = await readHost(sharedHostFile());
	return host && alive(host.pid) && (await authenticate(host)) ? { url: host.url, pid: host.pid } : undefined;
}

function hostAlive(host: SharedHost): boolean {
	if (process.platform !== "win32") {
		try {
			process.kill(-host.pid, 0);
			return true;
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code !== "EPERM" && code !== "ESRCH") throw error;
		}
	}
	return alive(host.pid);
}

/** Signal the host group first, then the positive leader PID when group signaling is refused. */
function signalHost(host: SharedHost, kind: NodeJS.Signals): void {
	if (process.platform !== "win32") {
		try {
			process.kill(-host.pid, kind);
			return;
		} catch (error) {
			// EPERM was observed on macOS for adopted group leaders; fall back to the leader PID.
			const code = (error as NodeJS.ErrnoException).code;
			if (code !== "EPERM" && code !== "ESRCH") throw error;
		}
	}
	try {
		process.kill(host.pid, kind);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
	}
}

/** Explicitly stop only the authenticated host recorded by PatchCage; never stop ARTEX services. */
export async function stopSharedHost(): Promise<void> {
	await withHostLock(async (file) => {
		const host = await readHost(file);
		if (!host) return;
		if (alive(host.pid)) {
			if (!(await authenticate(host)))
				throw new Error("Cannot verify the saved PatchCage host; no process was stopped");
			signalHost(host, "SIGTERM");
			const deadline = Date.now() + 5_000;
			while (hostAlive(host) && Date.now() < deadline) await delay(25);
			if (hostAlive(host)) signalHost(host, "SIGKILL");
			const killedDeadline = Date.now() + 5_000;
			while (hostAlive(host) && Date.now() < killedDeadline) await delay(25);
			if (hostAlive(host)) throw new Error(`PatchCage host process tree did not stop (PID ${host.pid})`);
		}
		await rm(file);
	});
}
