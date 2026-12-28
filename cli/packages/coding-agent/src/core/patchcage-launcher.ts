import { type ChildProcess, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, open, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "../cli/args.ts";
import { getPackageDir } from "../config.ts";

/** True when the invocation only prints something, so no TUI or browser link is due. */
export function isInformational(args: string[], interactive: boolean): boolean {
	const parsed = parseArgs(args);
	return (
		!interactive ||
		// main dispatches these commands only at argv[0], before parsing chat options.
		["install", "remove", "uninstall", "update", "list", "config", "auth"].includes(args[0]) ||
		Boolean(
			parsed.help ||
				parsed.version ||
				parsed.listModels !== undefined ||
				parsed.print ||
				parsed.mode ||
				parsed.unknownFlags.has("startup-benchmark"),
		)
	);
}

/**
 * Split launcher flags from the Pi argument list.
 *
 * Bare `patchcage` launches the full Pi CLI fork directly. `--shared` / `--attach`
 * opt into the shared Harness host; `--gui-only` prints the browser link without
 * attaching a terminal. `--local`/`--legacy`/`--no-gui` explicitly select Pi.
 */
export function parseLaunchArgs(args: string[], interactive: boolean) {
	const forwarded: string[] = [];
	let guiOnly = false;
	let shared = false;
	const launcherFlags = new Set(["--gui-only", "--shared", "--attach", "--no-gui", "--legacy", "--local"]);
	for (const arg of args) {
		// Pi leaves this probe unknown only in option positions, not values or after --.
		// ponytail: Prefix reparsing is O(n²); expose token positions in parseArgs if argv grows large.
		if (launcherFlags.has(arg) && parseArgs([...forwarded, "--no-gui"]).unknownFlags.get("no-gui") === true) {
			if (arg === "--gui-only") guiOnly = true;
			if (arg === "--shared" || arg === "--attach") shared = true;
			if (arg === "--local" || arg === "--legacy" || arg === "--no-gui") shared = false;
			continue;
		}
		forwarded.push(arg);
	}
	const parsed = parseArgs(forwarded);
	const attach = shared && !isInformational(forwarded, interactive) && !parsed.export;
	return {
		args: forwarded,
		guiOnly,
		// --gui-only is inherently non-interactive: it prints the link and exits.
		startGui: guiOnly || attach,
	};
}

/** The Harness profile PatchCage boots; `web` carries the installed PatchCage integrations. */
export function harnessProfile(): string {
	return process.env.PATCHCAGE_DSH_PROFILE ?? "web";
}

/**
 * Locate the Harness CLI that actually owns the profile.
 *
 * PatchCage must boot the *installed* Harness, not a sibling source checkout:
 * the profile under `$DSH_HOME/profiles/<name>` links its own `node_modules`
 * (the customized build) and layers the integrations that add rewind and
 * shared model preferences. A sibling checkout has neither.
 *
 * The profile's `node_modules` symlink is resolved last, so an upgrade of the
 * installed release is picked up without editing PatchCage.
 */
export function resolveHarnessBin(root: string): { bin: string; profile: string; attempted: string[] } {
	const profile = harnessProfile();
	const attempted: string[] = [];
	const consider = (candidate: string): string | undefined => {
		attempted.push(candidate);
		return existsSync(candidate) ? candidate : undefined;
	};
	const explicitBin = process.env.PATCHCAGE_DSH_BIN;
	if (explicitBin) {
		const found = consider(resolve(explicitBin));
		if (found) return { bin: found, profile, attempted };
	}
	const dshRoot = process.env.PATCHCAGE_DSH_ROOT;
	if (dshRoot) {
		const base = resolve(dshRoot);
		const found =
			consider(join(base, "apps/cli/lib/bin.js")) ??
			consider(join(base, "node_modules/@deepseek-ai/dsh/lib/bin.js")) ??
			consider(join(base, "runtime/node_modules/@deepseek-ai/dsh/lib/bin.js"));
		if (found) return { bin: found, profile, attempted };
	}
	// The working checkout first: an installed release whose packages were pruned
	// cannot host the GUI, and the profile layer supplies the customizations either way.
	const sibling = consider(resolve(root, "../deepseek-harness/apps/cli/lib/bin.js"));
	if (sibling) return { bin: sibling, profile, attempted };
	const home = resolve(process.env.DSH_HOME ?? join(homedir(), ".dsh"));
	const installed = consider(join(home, "profiles", profile, "node_modules/@deepseek-ai/dsh/lib/bin.js"));
	if (installed) return { bin: installed, profile, attempted };
	throw new Error(
		`PatchCage could not find a DeepSeek Harness CLI. Set PATCHCAGE_DSH_BIN, or install the ${profile} profile under ${home}. Tried:\n${attempted.join("\n")}`,
	);
}

/** Launch Harness independently of ARTEX; own only its process tree. */
export async function launchGui(): Promise<{
	url: string;
	browserUrl: string;
	artexUrl: string;
	pid: number;
	directory: string;
	wait: () => Promise<void>;
	stop: () => Promise<void>;
	detach: () => void;
}> {
	const port = process.env.PATCHCAGE_GUI_PORT ?? "0";
	if (!/^\d+$/.test(port) || Number(port) > 65535) {
		throw new Error("PATCHCAGE_GUI_PORT must be an integer from 0 to 65535");
	}
	const root = resolve(process.env.PATCHCAGE_ROOT ?? resolve(getPackageDir(), "../../.."));
	const gui = resolve(process.env.PATCHCAGE_GUI_ROOT ?? resolve(root, "../deepseek-harness-gui"));
	const { bin, profile } = resolveHarnessBin(root);
	if (!existsSync(join(gui, "lib/client.js"))) {
		throw new Error("PatchCage GUI is not built. Run scripts/setup_gui.sh, or set PATCHCAGE_GUI_ROOT.");
	}
	let dir: string | undefined;
	const startup = new AbortController();
	let child: ChildProcess | undefined;
	let exited = true;
	let spawnError = false;
	let done = Promise.resolve();
	const signal = (kind: NodeJS.Signals | 0) => {
		if (!child?.pid) return false;
		try {
			if (process.platform === "win32") return !exited && child.kill(kind);
			else process.kill(-child.pid, kind);
			return true;
		} catch (error) {
			if (kind === 0 && (error as NodeJS.ErrnoException).code === "EPERM") return true;
			if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
			return false;
		}
	};
	// process.exit() cannot await graceful shutdown; do not leave stubborn descendants behind.
	const onExit = () => {
		startup.abort();
		signal("SIGKILL");
	};
	process.once("exit", onExit);
	const waitForTree = async () => {
		const deadline = Date.now() + 5_000;
		// The detached process group outlives its leader and its output handles.
		while (signal(0) || !exited) {
			if (Date.now() >= deadline) return false;
			await delay(25);
		}
		return true;
	};
	let stopping: Promise<void> | undefined;
	const stop = (preserveLog = false) => {
		stopping ??= (async () => {
			startup.abort(new Error("PatchCage startup cancelled"));
			signal("SIGTERM");
			if (!(await waitForTree())) {
				signal("SIGKILL");
				if (!(await waitForTree())) throw new Error("PatchCage GUI process tree did not stop");
			}
			if (!preserveLog && dir) await rm(dir, { recursive: true, force: true });
		})().finally(() => {
			process.removeListener("exit", onExit);
			process.removeListener("SIGINT", onSignal);
			process.removeListener("SIGTERM", onSignal);
		});
		return stopping;
	};
	let interrupted = false;
	const onSignal = (kind: NodeJS.Signals) => {
		if (interrupted) return;
		interrupted = true;
		process.exitCode = kind === "SIGINT" ? 130 : 143;
		void stop()
			.catch((error: unknown) => {
				process.stderr.write(`${error instanceof Error ? error.message : "PatchCage GUI cleanup failed"}\n`);
			})
			.finally(() => {
				// Restore normal signal handling after cleanup, including any TUI handler.
				process.kill(process.pid, kind);
			});
	};
	process.on("SIGINT", onSignal);
	process.on("SIGTERM", onSignal);
	try {
		let artexUrl = "http://127.0.0.1:8787";
		try {
			const url = new URL(process.env.PATCHCAGE_ARTEX_URL ?? process.env.ARTEX_URL ?? artexUrl);
			if (["http:", "https:"].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash) {
				artexUrl = `${url.origin}${url.pathname === "/" ? "" : url.pathname}`;
			}
		} catch {
			// The GUI reports invalid ARTEX configuration only when ARTEX is requested.
		}
		dir = await mkdtemp(join(tmpdir(), "patchcage-gui-"));
		const readyFile = join(dir, "ready.json");
		const logFile = join(dir, "server.log");
		const overlay = join(dir, "launch.yml");
		await writeFile(
			overlay,
			"- id: web-runtime\n  config:\n    openBrowser: false\n    printUrl: false\n    surfaceContext: true\n",
			{ mode: 0o600 },
		);
		const log = await open(logFile, "a", 0o600);
		try {
			startup.signal.throwIfAborted();
			child = spawn(process.execPath, [bin, "--profile", profile, "--patch", overlay, "--port", port, "--no-open"], {
				cwd: process.cwd(),
				stdio: ["ignore", log.fd, log.fd],
				detached: process.platform !== "win32",
				env: {
					...process.env,
					PATCHCAGE_ROOT: root,
					PATCHCAGE_READY_FILE: readyFile,
				},
			});
			exited = false;
			// Attach listeners before yielding: spawn errors can arrive immediately.
			done = new Promise<void>((resolveDone) => {
				const onDone = () => {
					exited = true;
					child?.removeListener("exit", onDone);
					child?.removeListener("error", onError);
					resolveDone();
				};
				const onError = () => {
					spawnError = true;
					onDone();
				};
				child?.once("exit", onDone);
				child?.once("error", onError);
			});
		} finally {
			await log.close();
		}
		const deadline = Date.now() + 60_000;
		while (!exited && Date.now() < deadline) {
			startup.signal.throwIfAborted();
			try {
				const value: unknown = JSON.parse(await readFile(readyFile, "utf8"));
				if (typeof value === "object" && value !== null && "url" in value && typeof value.url === "string") {
					const url = new URL(value.url);
					if (
						!["http:", "https:"].includes(url.protocol) ||
						!["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) ||
						url.username ||
						url.password
					)
						throw new Error("GUI did not advertise a loopback address");
					startup.signal.throwIfAborted();
					return {
						url: url.origin,
						browserUrl: value.url,
						artexUrl,
						pid: child!.pid!,
						directory: dir,
						wait: () => done,
						stop,
						detach: () => {
							process.removeListener("exit", onExit);
							process.removeListener("SIGINT", onSignal);
							process.removeListener("SIGTERM", onSignal);
							child?.unref();
						},
					};
				}
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT" && !(error instanceof SyntaxError)) throw error;
			}
			await delay(100);
		}
		throw new Error(
			spawnError
				? "Could not start the PatchCage GUI process"
				: `PatchCage GUI did not become ready. Inspect ${logFile}`,
		);
	} catch (error) {
		const failure = startup.signal.aborted ? startup.signal.reason : error;
		// Preserve the bounded diagnostic log on failed startup; it can contain private runtime data.
		await stop(true);
		throw failure;
	}
}
