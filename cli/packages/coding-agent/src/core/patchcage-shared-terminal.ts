import { fork } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "../cli/args.ts";
import { getPackageDir } from "../config.ts";
import { acquireSharedHost } from "./patchcage-shared-host.ts";

/** Keep the reusable sign-in URL in an owner-private file; return only its path. */
export async function createBrowserSignInShortcut(url: string): Promise<string> {
	const directory = await mkdtemp(join(tmpdir(), "patchcage-browser-"));
	const file = join(directory, "open.html");
	await writeFile(
		file,
		`<!doctype html><meta charset="utf-8"><title>PatchCage</title><script>location.replace(${JSON.stringify(url).replaceAll("<", "\\u003c")})</script>`,
		{ flag: "wx", mode: 0o600 },
	);
	return file;
}

/**
 * Print the Web UI link on the Pi path so a bare `patchcage` still hands over a
 * working browser view. Best-effort: a Harness failure never blocks the terminal.
 */
export async function announceBrowserLink(timeoutMs = 20_000): Promise<void> {
	const acquisition = acquireSharedHost();
	void acquisition.catch(() => {});
	const timeout = new Promise<never>((_, reject) => {
		const signal = AbortSignal.timeout(timeoutMs);
		signal.addEventListener("abort", () => reject(new Error("the Harness host did not become ready")), {
			once: true,
		});
	});
	try {
		const host = await Promise.race([acquisition, timeout]);
		const returning = new URL(host.url);
		const shortcut = await createBrowserSignInShortcut(host.browserUrl);
		process.stderr.write(
			`Browser sign-in shortcut: ${pathToFileURL(shortcut).href}\nPatchCage Web UI (returning, needs the sign-in cookie): ${returning.href}\n`,
		);
	} catch (error) {
		process.stderr.write(
			`PatchCage Web UI unavailable: ${error instanceof Error ? error.message : "unknown error"}\n`,
		);
	}
}

/** Map supported shared-session options; Pi-specific switches require explicit legacy mode. */
export function sharedTerminalOptions(args: string[]) {
	const parsed = parseArgs(args);
	const supported = new Set([
		"messages",
		"fileArgs",
		"unknownFlags",
		"resumeFlags",
		"diagnostics",
		"session",
		"sessionId",
		"continue",
		"fork",
		"name",
		"provider",
		"model",
		"thinking",
	]);
	if (
		parsed.diagnostics.length ||
		parsed.unknownFlags.size ||
		parsed.fileArgs.length ||
		Object.keys(parsed).some((key) => !supported.has(key))
	) {
		throw new Error(
			"Use --legacy for Pi-specific options and file attachments. Shared sessions accept --session ID, --continue, --fork ID, --name, --provider, --model, and --thinking.",
		);
	}
	if ([parsed.session, parsed.sessionId, parsed.continue, parsed.fork].filter(Boolean).length > 1) {
		throw new Error("Choose one of --session, --session-id, --continue, or --fork");
	}
	let provider = parsed.provider;
	let model = parsed.model;
	if (model?.includes("/") && !provider) {
		const slash = model.indexOf("/");
		provider = model.slice(0, slash);
		model = model.slice(slash + 1);
	}
	if ((provider || model || parsed.thinking) && (!provider || !model)) {
		throw new Error("Shared model selection needs --provider NAME --model ID, or --model PROVIDER/ID");
	}
	return {
		cwd: process.cwd(),
		...(parsed.session || parsed.sessionId || parsed.fork
			? { sessionId: parsed.session ?? parsed.sessionId ?? parsed.fork }
			: {}),
		...(parsed.continue ? { continueSession: true } : {}),
		...(parsed.fork ? { fork: true } : {}),
		...(parsed.name ? { name: parsed.name } : {}),
		...(provider && model
			? { modelSelection: { provider, model, ...(parsed.thinking ? { reasoningEffort: parsed.thinking } : {}) } }
			: {}),
		...(parsed.messages.length ? { initialPrompt: parsed.messages.join("\n") } : {}),
	};
}

/** Attach one view to the shared host; disconnecting never stops the host or its agent. */
export async function runSharedTerminal(args: string[], browserOnly: boolean): Promise<void> {
	const options = sharedTerminalOptions(args);
	if (browserOnly && options.initialPrompt) throw new Error("Use terminal mode to submit an initial prompt");
	const root = resolve(process.env.PATCHCAGE_ROOT ?? resolve(getPackageDir(), "../../.."));
	const gui = resolve(process.env.PATCHCAGE_GUI_ROOT ?? resolve(root, "../deepseek-harness-gui"));
	const script = join(gui, "scripts/terminal-client.mjs");
	const viewModule =
		!browserOnly && process.stdin.isTTY && process.stdout.isTTY
			? join(getPackageDir(), "dist/bundle/shared-tui.js")
			: undefined;
	if (!existsSync(script) || !existsSync(join(gui, "lib/terminal.js"))) {
		throw new Error("The shared terminal is not built. Build the customized GUI plugin first, or use --legacy.");
	}
	if (viewModule && !existsSync(viewModule))
		throw new Error("The shared TUI is not built. Build the PatchCage CLI first.");
	const host = await acquireSharedHost();
	const child = fork(script, [], { execArgv: [], stdio: ["inherit", "inherit", "inherit", "ipc"] });
	let prepared = false;
	let handoff = Promise.resolve();
	const onSignal = (signal: NodeJS.Signals) => {
		process.exitCode = signal === "SIGINT" ? 130 : 143;
		child.kill(signal);
	};
	process.on("SIGINT", onSignal);
	process.on("SIGTERM", onSignal);
	try {
		await new Promise<void>((resolveDone, reject) => {
			child.once("error", () => reject(new Error("Could not start the shared terminal")));
			child.once("exit", (code, signal) => {
				if (signal) process.exitCode ||= signal === "SIGINT" ? 130 : 143;
				else if (code) process.exitCode ||= code;
				if (!prepared && !process.exitCode)
					reject(new Error("The shared terminal exited before selecting a session"));
				else resolveDone();
			});
			child.on("message", (message) => {
				if (
					prepared ||
					!message ||
					typeof message !== "object" ||
					!("type" in message) ||
					message.type !== "prepared" ||
					!("sessionId" in message) ||
					typeof message.sessionId !== "string" ||
					!message.sessionId ||
					message.sessionId.length > 512 ||
					/[\x00-\x20\x7f]/.test(message.sessionId)
				)
					return;
				prepared = true;
				const sessionId = message.sessionId;
				handoff = (async () => {
					const browserUrl = new URL(host.browserUrl);
					browserUrl.hash = new URLSearchParams({ patchcageSession: sessionId }).toString();
					const cleanUrl = new URL(browserUrl);
					cleanUrl.search = "";
					cleanUrl.searchParams.set("patchcage-open", sessionId);
					const file = await createBrowserSignInShortcut(browserUrl.href);
					process.stderr.write(
						`PatchCage session: ${sessionId}\nBrowser sign-in shortcut: ${pathToFileURL(file).href}\nBrowser (returning, needs the sign-in cookie): ${cleanUrl.href}\nPrivate first-visit shortcut: ${file}\n`,
					);
					if (viewModule)
						await new Promise<void>((resolveReady, rejectReady) => {
							child.send({ type: "view-ready", browserSignIn: pathToFileURL(file).href }, (error) =>
								error ? rejectReady(new Error("Could not start the terminal view")) : resolveReady(),
							);
						});
				})();
				// Contain async callback failures; the awaited handoff reports them below.
				void handoff.catch(() => child.kill("SIGTERM"));
			});
			child.send(
				{
					type: "attach",
					...(viewModule ? { viewModule } : {}),
					options: { ...options, url: host.browserUrl, browserOnly },
				},
				(error) => {
					if (error) reject(new Error("Could not send shared terminal options"));
				},
			);
		});
		await handoff;
	} finally {
		process.removeListener("SIGINT", onSignal);
		process.removeListener("SIGTERM", onSignal);
	}
}
