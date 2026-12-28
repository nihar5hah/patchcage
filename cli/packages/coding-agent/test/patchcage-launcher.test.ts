import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { launchGui, parseLaunchArgs } from "../src/core/patchcage-launcher.ts";

afterEach(() => vi.unstubAllEnvs());

// Real, harmless child processes only: no Docker, provider, browser, or REA startup.
async function fixtures(dir: string, bridgeBody?: string) {
	const harness = join(dir, "harness");
	const plugin = join(dir, "gui");
	const bridge = join(dir, "artex.mjs");
	await mkdir(join(harness, "apps/cli/lib"), { recursive: true });
	await mkdir(join(plugin, "lib"), { recursive: true });
	await writeFile(join(plugin, "lib/client.js"), "");
	await writeFile(
		bridge,
		`
import fs from 'node:fs';
const events = ${JSON.stringify(join(dir, "artex-actions"))};
const action = process.argv.at(-1);
fs.appendFileSync(events, action + '\\n');
${
	bridgeBody ??
	`console.log(JSON.stringify({ok:false,error:'Synthetic broken ARTEX bridge'}));
process.exit(1);`
}
`,
	);
	await writeFile(
		join(harness, "apps/cli/lib/bin.js"),
		`
const fs = require('node:fs');
process.on('SIGTERM', () => process.exit(0));
fs.writeFileSync(${JSON.stringify(join(dir, "pid"))}, String(process.pid));
fs.writeFileSync(${JSON.stringify(join(dir, "ready-path"))}, process.env.PATCHCAGE_READY_FILE);
fs.writeFileSync(${JSON.stringify(join(dir, "harness-launch"))}, JSON.stringify({args:process.argv.slice(2),artexUrl:process.env.PATCHCAGE_ARTEX_URL,apiUrl:process.env.ARTEX_URL}));
fs.writeFileSync(process.env.PATCHCAGE_READY_FILE, JSON.stringify({url:'http://127.0.0.1:32123/?token=synthetic-private-token',pid:process.pid}));
setInterval(() => {}, 1000);
`,
	);
	vi.stubEnv("PATCHCAGE_DSH_ROOT", harness);
	vi.stubEnv("PATCHCAGE_GUI_ROOT", plugin);
	vi.stubEnv("PATCHCAGE_GUI_PORT", undefined);
	vi.stubEnv("PATCHCAGE_ROOT", dir);
	vi.stubEnv("PATCHCAGE_ARTEX_URL", undefined);
	vi.stubEnv("ARTEX_URL", undefined);
	vi.stubEnv("PATCHCAGE_PYTHON", process.execPath);
	vi.stubEnv("PATCHCAGE_ARTEX_BRIDGE", bridge);
	return harness;
}

describe("PatchCage companion selection", () => {
	it("launches the full Pi CLI directly for ordinary interactive chat", () => {
		expect(parseLaunchArgs([], true)).toEqual({ args: [], guiOnly: false, startGui: false });
	});
	it.each(["--shared", "--attach"])("opts into shared DSH mode with %s", (flag) => {
		expect(parseLaunchArgs([flag, "hello"], true)).toEqual({
			args: ["hello"],
			guiOnly: false,
			startGui: true,
		});
		for (const prefix of [["--"], ["--name"]]) {
			const args = [...prefix, flag];
			expect(parseLaunchArgs(args, true)).toEqual({ args, guiOnly: false, startGui: false });
		}
	});
	it("does not launch a server for scripts or informational commands even with --shared", () => {
		for (const args of [
			[],
			["--shared", "--help"],
			["--shared", "--print", "hello"],
			["--shared", "--mode", "rpc"],
			["--shared", "--no-gui"],
		]) {
			expect(parseLaunchArgs(args, args.length > 0).startGui).toBe(false);
		}
	});
	it("leaves non-chat commands independent of GUI artifacts while honoring GUI-only", () => {
		for (const args of [
			["--export", "synthetic-session.jsonl"],
			["install", "synthetic-package"],
			["remove", "synthetic-package"],
			["uninstall", "synthetic-package"],
			["update"],
			["list"],
			["config"],
			["auth"],
			["auth", "unknown-command"],
		]) {
			expect(parseLaunchArgs(["--shared", ...args], true)).toEqual({ args, guiOnly: false, startGui: false });
			for (const explicit of [
				["--gui-only", ...args],
				[...args, "--gui-only"],
			]) {
				expect(parseLaunchArgs(explicit, true)).toEqual({ args, guiOnly: true, startGui: true });
			}
		}
	});
	it("keeps command words and export literals as ordinary prompt messages or option values", () => {
		for (const word of ["install", "remove", "uninstall", "update", "list", "config", "auth", "--export"]) {
			for (const prefix of [["--"], ["--name"], ["hello"], ["--model", "synthetic-model"]]) {
				const args = [...prefix, word];
				expect(parseLaunchArgs(["--shared", ...args], true)).toEqual({ args, guiOnly: false, startGui: true });
			}
		}
	});
	it("allows a dedicated GUI command and strips launcher flags", () => {
		expect(parseLaunchArgs(["--gui-only"], false)).toEqual({ args: [], guiOnly: true, startGui: true });
		expect(parseLaunchArgs(["--no-gui", "--model", "local"], true).args).toEqual(["--model", "local"]);
	});
	it("keeps legacy and local flags explicit and preserves literal argument boundaries", () => {
		expect(parseLaunchArgs(["--shared", "--legacy", "hello"], true)).toEqual({
			args: ["hello"],
			guiOnly: false,
			startGui: false,
		});
		for (const prefix of [["--"], ["--name"]]) {
			const args = [...prefix, "--legacy"];
			expect(parseLaunchArgs(["--shared", ...args], true)).toEqual({ args, guiOnly: false, startGui: true });
		}
	});
	it.each(["--gui-only", "--no-gui"])("preserves %s after the end of options", (flag) => {
		for (const interactive of [true, false]) {
			const args = ["--", flag];
			expect(parseLaunchArgs(["--shared", ...args], interactive)).toEqual({
				args,
				guiOnly: false,
				startGui: interactive,
			});
		}
	});
	it.each(["--name", "-n", "--model", "--system-prompt", "--append-system-prompt", "--extension", "-e", "--tools"])(
		"preserves launcher flags used as %s values",
		(option) => {
			for (const flag of ["--gui-only", "--no-gui"]) {
				const args = [option, flag];
				expect(parseLaunchArgs(["--shared", ...args], true)).toEqual({ args, guiOnly: false, startGui: true });
			}
		},
	);
	it.each(["--help", "-h", "--version", "-v", "--list-models", "--print", "-p", "--mode", "--startup-benchmark"])(
		"does not suppress the GUI for %s used as a message or option value",
		(flag) => {
			for (const prefix of ["--", "--name"]) {
				const args = [prefix, flag];
				expect(parseLaunchArgs(["--shared", ...args], true)).toEqual({ args, guiOnly: false, startGui: true });
			}
		},
	);
	it("keeps repeated launcher literals while GUI-only overrides no-GUI", () => {
		expect(parseLaunchArgs(["--gui-only", "--no-gui", "--name", "--gui-only", "--", "--no-gui"], false)).toEqual({
			args: ["--name", "--gui-only", "--", "--no-gui"],
			guiOnly: true,
			startGui: true,
		});
	});
	it("continues parsing options after messages and a consumed double dash", () => {
		expect(parseLaunchArgs(["--shared", "hello", "--name", "--", "--no-gui"], true)).toEqual({
			args: ["hello", "--name", "--"],
			guiOnly: false,
			startGui: false,
		});
	});
	it.each(["--use-theme", "--tui-mode", "--list-models", "--print"])(
		"recognizes launcher flags when %s does not consume flag-shaped values",
		(option) => {
			expect(parseLaunchArgs([option, "--gui-only"], false)).toEqual({
				args: [option],
				guiOnly: true,
				startGui: true,
			});
		},
	);
	it("only recognizes exact launcher flag spellings", () => {
		const args = ["--gui-only=true", "--no-gui=value"];
		expect(parseLaunchArgs(["--shared", ...args], true)).toEqual({ args, guiOnly: false, startGui: true });
		expect(parseLaunchArgs(["--shared", ...args, "--no-gui"], true)).toEqual({
			args,
			guiOnly: false,
			startGui: false,
		});
	});

	it.each([undefined, "0", "65535"])(
		"launches a browser server on port %s with its private first-visit URL",
		async (port) => {
			const dir = await mkdtemp(join(tmpdir(), "patchcage-launch-test-"));
			let gui: Awaited<ReturnType<typeof launchGui>> | undefined;
			try {
				await fixtures(dir);
				vi.stubEnv("PATCHCAGE_GUI_PORT", port);
				gui = await launchGui();
				expect(gui.url).toBe("http://127.0.0.1:32123");
				expect(gui.browserUrl).toBe("http://127.0.0.1:32123/?token=synthetic-private-token");
				expect(gui.artexUrl).toBe("http://127.0.0.1:8787");
				const launched = JSON.parse(await readFile(join(dir, "harness-launch"), "utf8"));
				expect(launched.args).toEqual([
					"--profile",
					"web",
					"--patch",
					expect.any(String),
					"--port",
					port ?? "0",
					"--no-open",
				]);
				expect(launched.artexUrl).toBeUndefined();
				expect(launched.apiUrl).toBeUndefined();
				const ready = await readFile(join(dir, "ready-path"), "utf8");
				await gui.stop();
				await gui.wait();
				await expect(readFile(ready)).rejects.toMatchObject({ code: "ENOENT" });
				await expect(readFile(join(dir, "artex-actions"))).rejects.toMatchObject({ code: "ENOENT" });
			} finally {
				await gui?.stop();
				await rm(dir, { recursive: true, force: true });
			}
		},
	);

	it.each(["", "-1", "65536", "1.5", "1e3", " 1", "NaN", "Infinity"])(
		"rejects invalid port %s before any child starts",
		async (port) => {
			const dir = await mkdtemp(join(tmpdir(), "patchcage-port-test-"));
			try {
				await fixtures(dir);
				vi.stubEnv("PATCHCAGE_GUI_PORT", port);
				await expect(launchGui()).rejects.toThrow("PATCHCAGE_GUI_PORT must be an integer from 0 to 65535");
				await expect(readFile(join(dir, "artex-actions"))).rejects.toMatchObject({ code: "ENOENT" });
				await expect(readFile(join(dir, "pid"))).rejects.toMatchObject({ code: "ENOENT" });
			} finally {
				await rm(dir, { recursive: true, force: true });
			}
		},
	);

	it.each(["absent", "broken", "blocking"])(
		"launches Harness without ARTEX or Docker when the bridge is %s",
		async (state) => {
			const dir = await mkdtemp(join(tmpdir(), "patchcage-artex-test-"));
			const events = ["exit", "SIGINT", "SIGTERM"] as const;
			const listeners = events.map((event) => process.listenerCount(event));
			let gui: Awaited<ReturnType<typeof launchGui>> | undefined;
			try {
				await fixtures(
					dir,
					state === "blocking"
						? "setInterval(() => {}, 1000); setTimeout(() => process.exit(1), 2000);"
						: undefined,
				);
				if (state === "absent") await rm(join(dir, "artex.mjs"));
				vi.stubEnv("PATH", "");
				gui = await launchGui();
				expect(gui.url).toBe("http://127.0.0.1:32123");
				expect(gui.artexUrl).toBe("http://127.0.0.1:8787");
				await gui.stop();
				await expect(readFile(join(dir, "artex-actions"))).rejects.toMatchObject({ code: "ENOENT" });
				expect(events.map((event) => process.listenerCount(event))).toEqual(listeners);
			} finally {
				await gui?.stop();
				await rm(dir, { recursive: true, force: true });
			}
		},
	);

	it.each([
		["https://browser.example.invalid/artex/", "http://127.0.0.1:18787", "https://browser.example.invalid/artex/"],
		["https://browser.example.invalid/artex/", "invalid API hint", "https://browser.example.invalid/artex/"],
		[undefined, "http://127.0.0.1:18787", "http://127.0.0.1:18787"],
	])("uses browser hint %s then API hint %s without forcing an override", async (browserHint, apiHint, expected) => {
		const dir = await mkdtemp(join(tmpdir(), "patchcage-artex-hint-"));
		let gui: Awaited<ReturnType<typeof launchGui>> | undefined;
		try {
			await fixtures(dir);
			vi.stubEnv("PATCHCAGE_ARTEX_URL", browserHint);
			vi.stubEnv("ARTEX_URL", apiHint);
			gui = await launchGui();
			expect(gui.artexUrl).toBe(expected);
			const launched = JSON.parse(await readFile(join(dir, "harness-launch"), "utf8"));
			expect(launched.artexUrl).toBe(browserHint);
			expect(launched.apiUrl).toBe(apiHint);
			await expect(readFile(join(dir, "artex-actions"))).rejects.toMatchObject({ code: "ENOENT" });
		} finally {
			await gui?.stop();
			await rm(dir, { recursive: true, force: true });
		}
	});

	for (const variable of ["PATCHCAGE_ARTEX_URL", "ARTEX_URL"]) {
		it.each([
			"",
			"invalid browser hint",
			"file:///fixture",
			"ftp://example.invalid",
			"https://synthetic-user:synthetic-password@example.invalid",
			"http://example.invalid/?synthetic-query=private",
			"http://example.invalid/#synthetic-fragment",
		])(`keeps invalid ${variable} out of discovery without blocking chat: %j`, async (hint) => {
			const dir = await mkdtemp(join(tmpdir(), "patchcage-invalid-artex-hint-"));
			let gui: Awaited<ReturnType<typeof launchGui>> | undefined;
			try {
				await fixtures(dir);
				vi.stubEnv(variable, hint);
				gui = await launchGui();
				expect(gui.artexUrl).toBe("http://127.0.0.1:8787");
				const launched = JSON.parse(await readFile(join(dir, "harness-launch"), "utf8"));
				// Explicit inputs reach GUI validation, including invalid values.
				expect(launched.artexUrl).toBe(variable === "PATCHCAGE_ARTEX_URL" ? hint : undefined);
				expect(launched.apiUrl).toBe(variable === "ARTEX_URL" ? hint : undefined);
				expect(await readFile(join(gui.directory, "server.log"), "utf8")).toBe("");
				await expect(readFile(join(dir, "artex-actions"))).rejects.toMatchObject({ code: "ENOENT" });
			} finally {
				await gui?.stop();
				await rm(dir, { recursive: true, force: true });
			}
		});
	}

	it.skipIf(process.platform === "win32").each([
		["startup", "SIGINT", 130],
		["startup", "SIGTERM", 143],
		["GUI-only", "SIGINT", 130],
		["GUI-only", "SIGTERM", 143],
		["TUI", "SIGTERM", 0],
	] as const)("cleans up an owned GUI during %s on %s", async (phase, kind, exitCode) => {
		const dir = await mkdtemp(join(tmpdir(), "patchcage-signal-test-"));
		let parent: ChildProcess | undefined;
		let unrelated: ChildProcess | undefined;
		let parentExit: Promise<unknown> | undefined;
		let unrelatedExit: Promise<unknown> | undefined;
		let pid: number | undefined;
		try {
			const harness = await fixtures(dir);
			await writeFile(
				join(harness, "apps/cli/lib/bin.js"),
				`
const fs = require('node:fs');
process.on('SIGTERM', () => {
  fs.writeFileSync(${JSON.stringify(join(dir, "term-seen"))}, 'stopped');
  ${phase === "GUI-only" && kind === "SIGTERM" ? "" : "process.exit(0);"}
});
fs.writeFileSync(${JSON.stringify(join(dir, "ready-path"))}, process.env.PATCHCAGE_READY_FILE);
${phase === "startup" ? "" : "fs.writeFileSync(process.env.PATCHCAGE_READY_FILE, JSON.stringify({url:'http://127.0.0.1:32123'}));"}
fs.writeFileSync(${JSON.stringify(join(dir, "pid"))}, String(process.pid));
setInterval(() => {}, 1000);
`,
			);
			const parentFile = join(dir, "parent.mjs");
			await writeFile(
				parentFile,
				`
import { writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import onExit from ${JSON.stringify(new URL("../../../node_modules/signal-exit/index.js", import.meta.url).href)};
import { launchGui } from ${JSON.stringify(new URL("../src/core/patchcage-launcher.ts", import.meta.url).href)};
// Match the passive signal-exit listener installed by CLI dependencies.
onExit(() => {});
try {
const gui = await launchGui();
${
	phase === "TUI"
		? `
let shuttingDown = false;
process.prependListener('SIGTERM', () => {
  if (shuttingDown) return;
  shuttingDown = true;
  void (async () => {
    await gui.stop();
    await delay(150);
    writeFileSync(${JSON.stringify(join(dir, "terminal-restored"))}, 'restored');
    process.exit(0);
  })();
});`
		: ""
}
writeFileSync(${JSON.stringify(join(dir, "parent-ready"))}, 'ready');
await gui.wait();
await gui.stop();
} catch { process.exitCode ||= 1; }
`,
			);
			unrelated = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
			unrelatedExit = once(unrelated, "exit");
			await once(unrelated, "spawn");
			parent = spawn(process.execPath, [parentFile], {
				stdio: "ignore",
				env: process.env,
			});
			const exited = once(parent, "exit", { signal: AbortSignal.timeout(15_000) });
			parentExit = exited;
			await vi.waitFor(() => readFile(join(dir, phase === "startup" ? "pid" : "parent-ready")), {
				timeout: 5_000,
				interval: 25,
			});
			pid = Number(await readFile(join(dir, "pid"), "utf8"));
			const started = Date.now();
			parent.kill(kind);
			const [code, signal] = await exited;
			expect(Date.now() - started).toBeLessThan(12_000);
			expect(() => process.kill(-pid!, 0)).toThrowError(expect.objectContaining({ code: "ESRCH" }));
			expect(code ?? (signal === kind ? exitCode : undefined)).toBe(exitCode);
			expect(await readFile(join(dir, "term-seen"), "utf8")).toBe("stopped");
			expect(() => process.kill(unrelated!.pid!, 0)).not.toThrow();
			if (phase === "TUI") {
				expect(await readFile(join(dir, "terminal-restored"), "utf8")).toBe("restored");
			}
		} finally {
			parent?.kill("SIGKILL");
			unrelated?.kill("SIGKILL");
			await parentExit?.catch(() => {});
			await unrelatedExit;
			pid ??= Number(await readFile(join(dir, "pid"), "utf8").catch(() => "0")) || undefined;
			if (pid) {
				try {
					process.kill(-pid, "SIGKILL");
				} catch (error) {
					expect((error as NodeJS.ErrnoException).code).toBe("ESRCH");
				}
			}
			const ready = await readFile(join(dir, "ready-path"), "utf8").catch(() => undefined);
			if (ready) await rm(join(ready, ".."), { recursive: true, force: true });
			await rm(dir, { recursive: true, force: true });
		}
	});

	it.skipIf(process.platform === "win32").each(["running", "exited", "startup failure"])(
		"awaits stubborn descendants when the launcher is %s",
		async (state) => {
			const dir = await mkdtemp(join(tmpdir(), "patchcage-launch-test-"));
			const events = ["exit", "SIGINT", "SIGTERM"] as const;
			const listeners = events.map((event) => process.listenerCount(event));
			let gui: Awaited<ReturnType<typeof launchGui>> | undefined;
			let pid: number | undefined;
			try {
				const harness = await fixtures(dir);
				await writeFile(
					join(harness, "apps/cli/lib/bin.js"),
					`
const fs = require('node:fs');
const { spawn } = require('node:child_process');
fs.writeFileSync(${JSON.stringify(join(dir, "pid"))}, String(process.pid));
fs.writeFileSync(${JSON.stringify(join(dir, "ready-path"))}, process.env.PATCHCAGE_READY_FILE);
process.on('SIGTERM', () => process.exit(0));
const descendant = spawn(process.execPath, ['-e', ${JSON.stringify(`
process.on('SIGTERM', () => {});
process.send('ready');
process.disconnect();
setInterval(() => {}, 1000);
`)}], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
descendant.once('message', () => {
  fs.writeFileSync(process.env.PATCHCAGE_READY_FILE, JSON.stringify({url: ${JSON.stringify(state === "startup failure" ? "http://example.invalid" : "http://127.0.0.1:32123")}}));
});
setInterval(() => {}, 1000);
`,
				);
				if (state === "startup failure") {
					await expect(launchGui()).rejects.toThrow("GUI did not advertise a loopback address");
				} else {
					gui = await launchGui();
				}
				const ownedPid = Number(await readFile(join(dir, "pid"), "utf8"));
				pid = ownedPid;
				if (state === "exited") {
					process.kill(ownedPid, "SIGTERM");
					await gui!.wait();
				}
				if (gui) {
					expect(() => process.kill(-ownedPid, 0)).not.toThrow();
					await Promise.all([gui.stop(), gui.stop()]);
				}
				expect(() => process.kill(-ownedPid, 0)).toThrowError(expect.objectContaining({ code: "ESRCH" }));
				expect(events.map((event) => process.listenerCount(event))).toEqual(listeners);
				await expect(readFile(join(dir, "artex-actions"))).rejects.toMatchObject({ code: "ENOENT" });
				const ready = await readFile(join(dir, "ready-path"), "utf8");
				if (state === "startup failure") {
					await readFile(join(ready, "..", "server.log"));
				} else {
					await expect(readFile(ready)).rejects.toMatchObject({ code: "ENOENT" });
				}
			} finally {
				pid ??= Number(await readFile(join(dir, "pid"), "utf8").catch(() => "0")) || undefined;
				if (pid) {
					try {
						process.kill(-pid, "SIGKILL");
					} catch (error) {
						expect(["ESRCH", "EPERM"]).toContain((error as NodeJS.ErrnoException).code);
					}
				}
				await gui?.stop();
				const ready = await readFile(join(dir, "ready-path"), "utf8").catch(() => undefined);
				if (ready) await rm(join(ready, ".."), { recursive: true, force: true });
				await rm(dir, { recursive: true, force: true });
			}
		},
	);
});
