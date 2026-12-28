import { copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { acquireSharedHost } from "../src/core/patchcage-shared-host.ts";
import {
	announceBrowserLink,
	runSharedTerminal,
	sharedTerminalOptions,
} from "../src/core/patchcage-shared-terminal.ts";

vi.mock("../src/core/patchcage-shared-host.ts", () => ({ acquireSharedHost: vi.fn() }));
afterEach(() => {
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
});

describe("shared terminal launcher", () => {
	it("maps exact session and model options without mutating the host", () => {
		expect(
			sharedTerminalOptions([
				"--fork",
				"host-id",
				"--model",
				"opencode-go/glm-test",
				"--thinking",
				"low",
				"--name",
				"Shared",
				"one",
				"--",
				"--legacy",
			]),
		).toEqual({
			cwd: process.cwd(),
			sessionId: "host-id",
			fork: true,
			name: "Shared",
			modelSelection: { provider: "opencode-go", model: "glm-test", reasoningEffort: "low" },
			initialPrompt: "one\n--legacy",
		});
		expect(sharedTerminalOptions(["--continue"])).toEqual({ cwd: process.cwd(), continueSession: true });
		expect(sharedTerminalOptions(["--session-id", "exact-id"])).toEqual({
			cwd: process.cwd(),
			sessionId: "exact-id",
		});
	});
	it.each(
		[
			["--no-tools"],
			["--system-prompt", "text"],
			["@file"],
			["--resume"],
			["--unknown"],
			["--session", "one", "--continue"],
			["--model", "fuzzy"],
			["--thinking", "invalid"],
		].map((args) => [args]),
	)("rejects unsupported or conflicting options %j before startup", (args) => {
		expect(() => sharedTerminalOptions(args)).toThrow();
	});
	it.each([
		{ browserOnly: false, tty: false },
		{ browserOnly: true, tty: false },
		{ browserOnly: false, tty: true },
	])(
		"prepares once, attaches the exact ID, and keeps secrets out of argv/output (%j)",
		async ({ browserOnly, tty }) => {
			const directory = await mkdtemp(join(tmpdir(), "patchcage-terminal-launch-test-"));
			const stdinTTY = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
			const stdoutTTY = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
			let shortcut: string | undefined;
			const lines: string[] = [];
			vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
				lines.push(String(chunk));
				return true;
			});
			vi.stubEnv("PATCHCAGE_GUI_ROOT", directory);
			vi.stubEnv("PI_PACKAGE_DIR", directory);
			const calls = join(directory, "calls.jsonl");
			const token = "synthetic-private-fixture-token";
			vi.mocked(acquireSharedHost).mockResolvedValue({
				version: 1,
				pid: process.pid,
				url: "http://127.0.0.1:9876",
				browserUrl: `http://127.0.0.1:9876/?token=${token}`,
				artexUrl: "http://127.0.0.1:8787",
			});
			try {
				Object.defineProperty(process.stdin, "isTTY", { configurable: true, value: tty });
				Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: tty });
				await mkdir(join(directory, "scripts"));
				await mkdir(join(directory, "lib"));
				await mkdir(join(directory, "dist/bundle"), { recursive: true });
				await writeFile(join(directory, "package.json"), '{"type":"module"}');
				await copyFile(
					new URL("../../../../../deepseek-harness-gui/scripts/terminal-client.mjs", import.meta.url),
					join(directory, "scripts/terminal-client.mjs"),
				);
				await writeFile(
					join(directory, "dist/bundle/shared-tui.js"),
					`import {appendFileSync} from 'node:fs';
export function createSharedTerminalView() { appendFileSync(${JSON.stringify(calls)}, JSON.stringify({type:'view'})+'\\n'); return {fixture:true}; }
`,
				);
				await writeFile(
					join(directory, "lib/terminal.js"),
					`import {appendFile} from 'node:fs/promises';
const log = value => appendFile(${JSON.stringify(calls)}, JSON.stringify(value)+'\\n');
export async function prepareSession(options) { await log({type:'prepare', options, argv:process.argv}); return 'shared-host-id'; }
export async function runTerminal(options) { await log({type:'run', options}); }
`,
				);
				await runSharedTerminal(
					["--continue", "--name", "Session", ...(browserOnly ? [] : ["Initial prompt"])],
					browserOnly,
				);
				const entries = (await readFile(calls, "utf8"))
					.trim()
					.split("\n")
					.map((line) => JSON.parse(line));
				expect(entries.map((entry) => entry.type)).toEqual(
					browserOnly ? ["prepare"] : tty ? ["prepare", "view", "run"] : ["prepare", "run"],
				);
				expect(entries[0].options).toMatchObject({ continueSession: true, name: "Session" });
				expect(JSON.stringify(entries[0].argv)).not.toContain(token);
				expect(entries[0].options.initialPrompt).toBeUndefined();
				if (!browserOnly) {
					const running = entries.at(-1);
					expect(running.options).toMatchObject({
						sessionId: "shared-host-id",
						initialPrompt: "Initial prompt",
						...(tty ? { view: { fixture: true } } : {}),
					});
					for (const key of ["continueSession", "fork", "name", "modelSelection"])
						expect(running.options[key]).toBeUndefined();
				}
				const output = lines.join("");
				shortcut = output.match(/Private first-visit shortcut: (.+)\n/)?.[1];
				expect(output).not.toContain(token);
				expect(output).toContain(
					"http://127.0.0.1:9876/?patchcage-open=shared-host-id#patchcageSession=shared-host-id",
				);
				expect(shortcut).toBeTruthy();
				expect(output).toContain(`Browser sign-in shortcut: ${new URL(`file://${shortcut}`).href}`);
				if (tty) expect(entries.at(-1).options.browserSignIn).toBe(new URL(`file://${shortcut}`).href);
				expect(output).toContain("Browser (returning, needs the sign-in cookie): http://127.0.0.1:9876/");
				expect((await stat(shortcut!)).mode & 0o777).toBe(0o600);
				expect(await readFile(shortcut!, "utf8")).toContain(`?token=${token}#patchcageSession=shared-host-id`);
			} finally {
				if (stdinTTY) Object.defineProperty(process.stdin, "isTTY", stdinTTY);
				else Reflect.deleteProperty(process.stdin, "isTTY");
				if (stdoutTTY) Object.defineProperty(process.stdout, "isTTY", stdoutTTY);
				else Reflect.deleteProperty(process.stdout, "isTTY");
				if (shortcut) await rm(join(shortcut, ".."), { recursive: true, force: true });
				await rm(directory, { recursive: true, force: true });
			}
		},
	);
	it("announces a private sign-in shortcut without printing the reusable host token", async () => {
		const lines: string[] = [];
		vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
			lines.push(String(chunk));
			return true;
		});
		const token = "synthetic-announcement-token";
		vi.mocked(acquireSharedHost).mockResolvedValue({
			version: 1,
			pid: process.pid,
			url: "http://127.0.0.1:9876",
			browserUrl: `http://127.0.0.1:9876/?token=${token}`,
			artexUrl: "http://127.0.0.1:8787",
		});
		let shortcut: string | undefined;
		try {
			await announceBrowserLink();
			const output = lines.join("");
			shortcut = output.match(/Browser sign-in shortcut: (file:\/\/\/[^\n]+)\n/)?.[1];
			expect(output).not.toContain(token);
			expect(output).toContain("http://127.0.0.1:9876/");
			expect(shortcut).toBeTruthy();
			expect((await stat(new URL(shortcut!))).mode & 0o777).toBe(0o600);
			expect(await readFile(new URL(shortcut!), "utf8")).toContain(`?token=${token}`);
		} finally {
			if (shortcut) await rm(new URL(".", shortcut), { recursive: true, force: true });
		}
	});
});
