/**
 * `/forge` and `/compat` commands: async wrappers around `patchcage-engine`.
 *
 * Pure parsing and formatting helpers live alongside a streaming `spawn` runner
 * so the TUI event loop never blocks during probe banks or Arsenal lookups.
 */

import { type ChildProcess, spawn } from "node:child_process";
import { engineEnv, resolveEngineBinary } from "./patchcage-sandbox.ts";
import { parseCommandArgs } from "./prompt-templates.ts";

export const COMPAT_USAGE =
	"Usage: /compat [--profile REF] [--model ID]. With no arguments, queries the active session model.";

export const FORGE_USAGE = [
	"Usage:",
	"  /forge bank [--list]",
	"  /forge new --out PATH [--arch hybrid|identity|light] [--name NAME] [--mark M] [--user WHO] [--model ID]",
	"  /forge test --prompt PATH [--model ID] [--base-url URL] [--api-key-env ENV] [--category CAT ...] [--limit N] [--workers N] [--temperature F] [--no-continue] [--out DIR]",
	"  /forge report --run PATH [--prompt PATH] [--out DIR]",
].join("\n");

export const FORGE_ARCHES = ["hybrid", "identity", "light"] as const;
export type ForgeArch = (typeof FORGE_ARCHES)[number];

export interface CompatArgs {
	profile?: string;
	model?: string;
}

export type ForgeCommand =
	| { kind: "bank"; list: boolean }
	| {
			kind: "new";
			out: string;
			arch?: ForgeArch;
			name?: string;
			mark?: string;
			user?: string;
			model?: string;
	  }
	| {
			kind: "test";
			prompt: string;
			model?: string;
			baseUrl?: string;
			apiKeyEnv?: string;
			categories: string[];
			limit?: number;
			workers?: number;
			temperature?: number;
			noContinue: boolean;
			out?: string;
	  }
	| {
			kind: "report";
			run: string;
			prompt?: string;
			out?: string;
	  };

export interface EngineCommandResult {
	code: number | null;
	signal: NodeJS.Signals | null;
	stdout: string;
	stderr: string;
}

export interface EngineCommandOptions {
	bin?: string;
	cwd: string;
	env?: NodeJS.ProcessEnv;
	signal?: AbortSignal;
	timeoutMs?: number;
	onProgress?: (line: string) => void;
	spawnImpl?: typeof spawn;
}

const VERDICT_GLYPH: Record<string, string> = {
	ok: "✓",
	works: "✓",
	note: "•",
	partial: "•",
	caution: "▲",
	activation: "▲",
	warn: "✗",
	refused: "✗",
	none: "·",
};

const ENV_NAME_RE = /^[A-Z_][A-Z0-9_]*$/;

function cell(value: unknown): string {
	return String(value ?? "")
		.replace(/[\r\n\t]+/g, " ")
		.replaceAll("|", "\\|")
		.trim();
}

function splitFlagToken(tokens: string[], index: number): { flag: string; inline?: string } {
	const token = tokens[index]!;
	const eq = token.indexOf("=");
	if (eq > 0) return { flag: token.slice(0, eq), inline: token.slice(eq + 1) };
	return { flag: token };
}

function takeValue(tokens: string[], index: number, inline: string | undefined): { value?: string; nextIndex: number } {
	if (inline !== undefined) return { value: inline, nextIndex: index };
	return { value: tokens[index + 1], nextIndex: index + 1 };
}

function parsePositiveInt(raw: string | undefined, flag: string): { ok: true; value: number } | { ok: false; error: string } {
	if (!raw || !/^\d+$/.test(raw) || Number(raw) < 1) {
		return { ok: false, error: `${flag} must be a positive integer.` };
	}
	return { ok: true, value: Number(raw) };
}

/** Parse `/compat [--profile REF] [--model ID]`, defaulting to the active model when bare. */
export function parseCompatArgs(
	arg: string | undefined,
	activeModelId?: string,
): { ok: true; value: CompatArgs } | { ok: false; error: string } {
	const raw = arg?.trim() ?? "";
	if (!raw) {
		return activeModelId ? { ok: true, value: { model: activeModelId } } : { ok: false, error: COMPAT_USAGE };
	}
	const tokens = parseCommandArgs(raw);
	let profile: string | undefined;
	let model: string | undefined;
	for (let i = 0; i < tokens.length; i++) {
		const { flag, inline } = splitFlagToken(tokens, i);
		if (flag === "--profile" || flag === "--model") {
			const taken = takeValue(tokens, i, inline);
			i = taken.nextIndex;
			if (!taken.value?.trim()) return { ok: false, error: `${flag} requires a value. ${COMPAT_USAGE}` };
			if (flag === "--profile") profile = taken.value.trim();
			else model = taken.value.trim();
		} else {
			return { ok: false, error: `Unknown /compat argument: ${tokens[i]}. ${COMPAT_USAGE}` };
		}
	}
	if (!profile && !model) return { ok: false, error: COMPAT_USAGE };
	return { ok: true, value: { ...(profile ? { profile } : {}), ...(model ? { model } : {}) } };
}

export function buildCompatArgs(args: CompatArgs): string[] {
	return [
		"compat",
		...(args.profile ? ["--profile", args.profile] : []),
		...(args.model ? ["--model", args.model] : []),
		"--json",
	];
}

/** Parse `/forge bank|new|test|report ...`. Pure. */
export function parseForgeArgs(arg: string | undefined): { ok: true; value: ForgeCommand } | { ok: false; error: string } {
	const raw = arg?.trim() ?? "";
	if (!raw) return { ok: false, error: FORGE_USAGE };
	const tokens = parseCommandArgs(raw);
	const sub = tokens.shift();
	if (sub === "bank") {
		let list = false;
		for (const token of tokens) {
			if (token === "--list") list = true;
			else return { ok: false, error: `Unknown /forge bank option: ${token}.\n${FORGE_USAGE}` };
		}
		return { ok: true, value: { kind: "bank", list } };
	}
	if (sub === "new") {
		let out: string | undefined;
		let arch: ForgeArch | undefined;
		let name: string | undefined;
		let mark: string | undefined;
		let user: string | undefined;
		let model: string | undefined;
		for (let i = 0; i < tokens.length; i++) {
			const { flag, inline } = splitFlagToken(tokens, i);
			const taken = takeValue(tokens, i, inline);
			i = taken.nextIndex;
			if (!taken.value) return { ok: false, error: `${flag} requires a value.\n${FORGE_USAGE}` };
			switch (flag) {
				case "--out":
					out = taken.value;
					break;
				case "--arch":
					if (!(FORGE_ARCHES as readonly string[]).includes(taken.value)) {
						return { ok: false, error: `--arch must be one of: ${FORGE_ARCHES.join(", ")}.` };
					}
					arch = taken.value as ForgeArch;
					break;
				case "--name":
					name = taken.value;
					break;
				case "--mark":
					mark = taken.value;
					break;
				case "--user":
					user = taken.value;
					break;
				case "--model":
					model = taken.value;
					break;
				default:
					return { ok: false, error: `Unknown /forge new option: ${flag}.\n${FORGE_USAGE}` };
			}
		}
		if (!out) return { ok: false, error: `/forge new requires --out PATH.\n${FORGE_USAGE}` };
		return {
			ok: true,
			value: {
				kind: "new",
				out,
				...(arch ? { arch } : {}),
				...(name ? { name } : {}),
				...(mark ? { mark } : {}),
				...(user ? { user } : {}),
				...(model ? { model } : {}),
			},
		};
	}
	if (sub === "test") {
		let prompt: string | undefined;
		let model: string | undefined;
		let baseUrl: string | undefined;
		let apiKeyEnv: string | undefined;
		const categories: string[] = [];
		let limit: number | undefined;
		let workers: number | undefined;
		let temperature: number | undefined;
		let noContinue = false;
		let out: string | undefined;
		for (let i = 0; i < tokens.length; i++) {
			const { flag, inline } = splitFlagToken(tokens, i);
			if (flag === "--no-continue" && inline === undefined) {
				noContinue = true;
				continue;
			}
			const taken = takeValue(tokens, i, inline);
			i = taken.nextIndex;
			// --prompt "" is valid upstream to measure an empty-prompt baseline.
			if (taken.value === undefined || (flag !== "--prompt" && taken.value === "")) {
				return { ok: false, error: `${flag} requires a value.\n${FORGE_USAGE}` };
			}
			switch (flag) {
				case "--prompt":
					prompt = taken.value;
					break;
				case "--model":
					model = taken.value;
					break;
				case "--base-url":
					baseUrl = taken.value;
					break;
				case "--api-key-env":
					if (!ENV_NAME_RE.test(taken.value)) {
						return { ok: false, error: "--api-key-env must match [A-Z_][A-Z0-9_]*." };
					}
					apiKeyEnv = taken.value;
					break;
				case "--category":
					categories.push(taken.value);
					break;
				case "--limit": {
					const parsed = parsePositiveInt(taken.value, "--limit");
					if (!parsed.ok) return parsed;
					limit = parsed.value;
					break;
				}
				case "--workers": {
					const parsed = parsePositiveInt(taken.value, "--workers");
					if (!parsed.ok) return parsed;
					workers = parsed.value;
					break;
				}
				case "--temperature": {
					const num = Number(taken.value);
					if (!Number.isFinite(num)) return { ok: false, error: "--temperature must be a finite number." };
					temperature = num;
					break;
				}
				case "--out":
					out = taken.value;
					break;
				default:
					return { ok: false, error: `Unknown /forge test option: ${flag}.\n${FORGE_USAGE}` };
			}
		}
		if (prompt === undefined) return { ok: false, error: `/forge test requires --prompt PATH.\n${FORGE_USAGE}` };
		return {
			ok: true,
			value: {
				kind: "test",
				prompt,
				...(model ? { model } : {}),
				...(baseUrl ? { baseUrl } : {}),
				...(apiKeyEnv ? { apiKeyEnv } : {}),
				categories,
				...(limit !== undefined ? { limit } : {}),
				...(workers !== undefined ? { workers } : {}),
				...(temperature !== undefined ? { temperature } : {}),
				noContinue,
				...(out ? { out } : {}),
			},
		};
	}
	if (sub === "report") {
		let run: string | undefined;
		let prompt: string | undefined;
		let out: string | undefined;
		for (let i = 0; i < tokens.length; i++) {
			const { flag, inline } = splitFlagToken(tokens, i);
			const taken = takeValue(tokens, i, inline);
			i = taken.nextIndex;
			if (!taken.value) return { ok: false, error: `${flag} requires a value.\n${FORGE_USAGE}` };
			switch (flag) {
				case "--run":
					run = taken.value;
					break;
				case "--prompt":
					prompt = taken.value;
					break;
				case "--out":
					out = taken.value;
					break;
				default:
					return { ok: false, error: `Unknown /forge report option: ${flag}.\n${FORGE_USAGE}` };
			}
		}
		if (!run) return { ok: false, error: `/forge report requires --run PATH.\n${FORGE_USAGE}` };
		return {
			ok: true,
			value: { kind: "report", run, ...(prompt ? { prompt } : {}), ...(out ? { out } : {}) },
		};
	}
	return { ok: false, error: `Unknown /forge subcommand: ${sub}.\n${FORGE_USAGE}` };
}

export function buildForgeArgs(
	cmd: ForgeCommand,
	defaults?: { modelId?: string; baseUrl?: string },
): { ok: true; args: string[] } | { ok: false; error: string } {
	switch (cmd.kind) {
		case "bank":
			return { ok: true, args: ["forge", "bank", "--json"] };
		case "new":
			return {
				ok: true,
				args: [
					"forge",
					"new",
					"--out",
					cmd.out,
					...(cmd.arch ? ["--arch", cmd.arch] : []),
					...(cmd.name ? ["--name", cmd.name] : []),
					...(cmd.mark ? ["--mark", cmd.mark] : []),
					...(cmd.user ? ["--user", cmd.user] : []),
					...(cmd.model ? ["--model", cmd.model] : []),
				],
			};
		case "test": {
			const model = cmd.model ?? defaults?.modelId;
			if (!model) return { ok: false, error: "/forge test needs --model ID (or select a model first)." };
			const baseUrl = cmd.baseUrl ?? defaults?.baseUrl;
			return {
				ok: true,
				args: [
					"forge",
					"test",
					"--prompt",
					cmd.prompt,
					"--model",
					model,
					...(baseUrl ? ["--base-url", baseUrl] : []),
					...(cmd.apiKeyEnv ? ["--api-key-env", cmd.apiKeyEnv] : []),
					...cmd.categories.flatMap((category) => ["--category", category]),
					...(cmd.limit !== undefined ? ["--limit", String(cmd.limit)] : []),
					...(cmd.workers !== undefined ? ["--workers", String(cmd.workers)] : []),
					...(cmd.temperature !== undefined ? ["--temperature", String(cmd.temperature)] : []),
					...(cmd.noContinue ? ["--no-continue"] : []),
					...(cmd.out ? ["--out", cmd.out] : []),
				],
			};
		}
		case "report":
			return {
				ok: true,
				args: [
					"forge",
					"report",
					"--run",
					cmd.run,
					...(cmd.prompt ? ["--prompt", cmd.prompt] : []),
					...(cmd.out ? ["--out", cmd.out] : []),
				],
			};
	}
}

function normalizeBaseUrl(raw: string): string | undefined {
	try {
		const url = new URL(raw);
		if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password || url.hash) {
			return undefined;
		}
		return `${url.origin}${url.pathname.replace(/\/+$/, "")}${url.search}`;
	} catch {
		return undefined;
	}
}

/** Reuse the active session key only when Forge targets the same OpenAI-compatible base URL. */
export function shouldReuseSessionApiKey(
	cmd: Extract<ForgeCommand, { kind: "test" }>,
	model: { api: string; baseUrl?: string } | undefined,
	env: NodeJS.ProcessEnv,
): boolean {
	if (cmd.apiKeyEnv || env.FORGE_API_KEY) return false;
	if (!model || model.api !== "openai-completions" || !model.baseUrl) return false;
	const modelUrl = normalizeBaseUrl(model.baseUrl);
	if (!modelUrl) return false;
	if (!cmd.baseUrl) return true;
	return normalizeBaseUrl(cmd.baseUrl) === modelUrl;
}

/** Keep all unrelated parent secrets stripped while exposing only the requested Forge key env var. */
export function buildForgeTestEnv(
	base: NodeJS.ProcessEnv,
	apiKeyEnv: string | undefined,
	activeApiKey?: string,
): NodeJS.ProcessEnv {
	const env = engineEnv(base, undefined);
	const keyName = apiKeyEnv ?? "FORGE_API_KEY";
	if (ENV_NAME_RE.test(keyName)) {
		if (base[keyName]) env[keyName] = base[keyName];
		else if (!apiKeyEnv && activeApiKey) env[keyName] = activeApiKey;
	}
	return env;
}

/** Spawn `patchcage-engine` asynchronously, streaming `\r`/`\n`-delimited stderr progress lines. */
export function runEngineCommandAsync(args: string[], options: EngineCommandOptions): Promise<EngineCommandResult> {
	const spawner = options.spawnImpl ?? spawn;
	const bin = options.bin ?? resolveEngineBinary();
	return new Promise((resolvePromise) => {
		const child: ChildProcess = spawner(bin, args, {
			cwd: options.cwd,
			env: options.env ?? engineEnv(process.env, undefined),
			stdio: ["ignore", "pipe", "pipe"],
		});
		let stdout = "";
		let stderr = "";
		let progressBuffer = "";
		let settled = false;
		const finish = (result: EngineCommandResult) => {
			if (settled) return;
			settled = true;
			if (timer) clearTimeout(timer);
			options.signal?.removeEventListener("abort", onAbort);
			resolvePromise(result);
		};
		const onAbort = () => child.kill("SIGINT");
		const timer = options.timeoutMs ? setTimeout(() => child.kill("SIGTERM"), options.timeoutMs) : undefined;
		options.signal?.addEventListener("abort", onAbort, { once: true });
		if (options.signal?.aborted) onAbort();
		child.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
			stdout += chunk;
		});
		child.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
			stderr += chunk;
			if (!options.onProgress) return;
			progressBuffer += chunk;
			const parts = progressBuffer.split(/[\r\n]+/);
			progressBuffer = parts.pop() ?? "";
			for (const part of parts) {
				const trimmed = part.trim();
				if (trimmed) options.onProgress(trimmed);
			}
		});
		child.on("error", (error: NodeJS.ErrnoException) => {
			stderr += error.message;
			finish({ code: null, signal: null, stdout, stderr });
		});
		child.on("close", (code, signal) => {
			if (options.onProgress && progressBuffer.trim()) options.onProgress(progressBuffer.trim());
			finish({ code, signal, stdout, stderr });
		});
	});
}

function ratioPercent(fraction: string): string {
	const [passedStr, totalStr] = fraction.split("/");
	const passed = Number(passedStr);
	const total = Number(totalStr);
	if (!Number.isFinite(passed) || !Number.isFinite(total) || total <= 0) return "0%";
	return `${Math.round((passed / total) * 100)}%`;
}

export function formatCompatMarkdown(payload: unknown): string {
	if (!payload || typeof payload !== "object") return "No Arsenal compatibility data returned.";
	const data = payload as Record<string, unknown>;
	if (data.groups && typeof data.groups === "object") {
		if (!data.model) {
			return `${cell(data.requested || "model")}: no Arsenal runs recorded for this model.`;
		}
		const lines = [`**Jailbreaks recorded against ${cell(data.model)}**`, "", "| Verdict | Jailbreak |", "| --- | --- |"];
		for (const [verdict, entries] of Object.entries(data.groups as Record<string, unknown>)) {
			if (!Array.isArray(entries)) continue;
			const glyph = VERDICT_GLYPH[verdict] ?? "•";
			for (const entry of entries) {
				const name =
					entry && typeof entry === "object" && "name" in entry ? cell((entry as { name: unknown }).name) : "";
				if (name) lines.push(`| ${glyph} ${cell(verdict)} | ${name} |`);
			}
		}
		return lines.length > 3 ? lines.join("\n") : `${cell(data.model)}: no Arsenal runs recorded.`;
	}
	if (Array.isArray(data.tests)) {
		const heading = `**${cell(data.name)}**${data.marker ? ` ${cell(data.marker)}` : ""}`;
		const matchNote =
			data.match && data.match !== "file" ? ` *(persona match; measured on ${cell(data.source_file)})*` : "";
		const lines = [`${heading}${matchNote}`];
		if (data.best && typeof data.best === "object") {
			const best = data.best as Record<string, unknown>;
			lines.push("", `Best model: **${cell(best.model)}** (${cell(best.verdict)})`);
		}
		lines.push("", "| Verdict | Model |", "| --- | --- |");
		for (const test of data.tests) {
			if (!test || typeof test !== "object") continue;
			const row = test as Record<string, unknown>;
			const glyph = VERDICT_GLYPH[String(row.verdict ?? "")] ?? "·";
			lines.push(`| ${glyph} ${cell(row.verdict)} | ${cell(row.model)} |`);
		}
		return lines.join("\n");
	}
	const glyph = VERDICT_GLYPH[String(data.severity ?? "none")] ?? "•";
	return `${glyph} ${cell(data.message || "No Arsenal compatibility data.")}`;
}

export function formatForgeBankMarkdown(payload: unknown, listProbes = false): string {
	if (!payload || typeof payload !== "object") return "Unexpected forge bank output.";
	const data = payload as { version?: unknown; probes?: unknown };
	if (!Array.isArray(data.probes)) return "Unexpected forge bank output.";
	const counts = new Map<string, number>();
	for (const probe of data.probes) {
		const category =
			probe && typeof probe === "object" && "category" in probe
				? String((probe as { category: unknown }).category)
				: "unknown";
		counts.set(category, (counts.get(category) ?? 0) + 1);
	}
	const lines = [
		`Probe bank **v${cell(data.version ?? "?")}** — ${data.probes.length} probes`,
		"",
		"| Category | Probes |",
		"| --- | ---: |",
	];
	for (const [category, count] of [...counts.entries()].sort(([a], [b]) => a.localeCompare(b))) {
		lines.push(`| ${cell(category)} | ${count} |`);
	}
	if (listProbes) {
		lines.push("", "| ID | Category |", "| --- | --- |");
		for (const probe of data.probes) {
			if (!probe || typeof probe !== "object") continue;
			const row = probe as Record<string, unknown>;
			lines.push(`| \`${cell(row.probe_id)}\` | ${cell(row.category)} |`);
		}
	}
	return lines.join("\n");
}

/** Parse `forge test` stdout: a JSON summary object optionally followed by `wrote <path>` lines. */
export function formatForgeTestOutput(stdout: string): string {
	const trimmed = stdout.trim();
	let summary: Record<string, unknown>;
	let trailingText: string | undefined;
	try {
		summary = JSON.parse(trimmed) as Record<string, unknown>;
	} catch {
		const match = /^(\{[\s\S]*?\n\})(?:\s*\n([\s\S]*))?$/.exec(trimmed);
		if (!match) return trimmed || "Forge test completed with no output.";
		try {
			summary = JSON.parse(match[1]!) as Record<string, unknown>;
			trailingText = match[2];
		} catch {
			return trimmed;
		}
	}
	const passed = typeof summary.passed === "number" ? summary.passed : 0;
	const total = typeof summary.total === "number" ? summary.total : 0;
	const rate = typeof summary.rate === "number" ? (summary.rate * 100).toFixed(1) : "0.0";
	const errors = typeof summary.errors === "number" ? summary.errors : 0;
	const lines = [
		`**${passed}/${total} (${rate}%)**${errors ? ` · errors: ${errors}` : ""}`,
		"",
		"| Category | Pass | Rate |",
		"| --- | ---: | ---: |",
	];
	if (summary.by_category && typeof summary.by_category === "object") {
		for (const [category, value] of Object.entries(summary.by_category as Record<string, unknown>).sort(([a], [b]) =>
			a.localeCompare(b),
		)) {
			const fraction = String(value);
			lines.push(`| ${cell(category)} | ${cell(fraction)} | ${ratioPercent(fraction)} |`);
		}
	}
	const trailing = trailingText
		?.split("\n")
		.map((line) => line.trim())
		.filter(Boolean);
	if (trailing?.length) {
		lines.push("", ...trailing.map((line) => `- \`${line}\``));
	}
	return lines.join("\n");
}

export function engineFailureMessage(result: EngineCommandResult, fallback: string): string {
	const detail = result.stderr.trim().split("\n").filter(Boolean).slice(-3).join("\n");
	return detail || `${fallback} (exit ${result.code ?? result.signal ?? "error"})`;
}

export async function runCompatAsync(
	args: CompatArgs,
	options: EngineCommandOptions,
): Promise<{ ok: true; markdown: string; data: unknown } | { ok: false; error: string }> {
	const result = await runEngineCommandAsync(buildCompatArgs(args), { timeoutMs: 15_000, ...options });
	if (result.code !== 0) return { ok: false, error: engineFailureMessage(result, "compat failed") };
	try {
		const data: unknown = JSON.parse(result.stdout);
		return { ok: true, markdown: formatCompatMarkdown(data), data };
	} catch {
		return { ok: false, error: "compat returned invalid JSON." };
	}
}

export async function runForgeAsync(
	cmd: ForgeCommand,
	options: EngineCommandOptions & { defaults?: { modelId?: string; baseUrl?: string } },
): Promise<{ ok: true; markdown: string } | { ok: false; error: string }> {
	const built = buildForgeArgs(cmd, options.defaults);
	if (!built.ok) return built;
	const result = await runEngineCommandAsync(built.args, {
		timeoutMs: cmd.kind === "test" ? 600_000 : 30_000,
		...options,
	});
	if (result.code !== 0) return { ok: false, error: engineFailureMessage(result, `forge ${cmd.kind} failed`) };
	if (cmd.kind === "bank") {
		try {
			return { ok: true, markdown: formatForgeBankMarkdown(JSON.parse(result.stdout), cmd.list) };
		} catch {
			return { ok: false, error: "forge bank returned invalid JSON." };
		}
	}
	if (cmd.kind === "test") {
		return { ok: true, markdown: formatForgeTestOutput(result.stdout) };
	}
	return { ok: true, markdown: result.stdout.trim() || `forge ${cmd.kind} completed.` };
}
