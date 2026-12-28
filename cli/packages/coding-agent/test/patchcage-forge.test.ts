import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import {
	buildCompatArgs,
	buildForgeArgs,
	buildForgeTestEnv,
	COMPAT_USAGE,
	FORGE_USAGE,
	formatCompatMarkdown,
	formatForgeBankMarkdown,
	formatForgeTestOutput,
	parseCompatArgs,
	parseForgeArgs,
	runCompatAsync,
	runEngineCommandAsync,
	runForgeAsync,
	shouldReuseSessionApiKey,
} from "../src/core/patchcage-forge.ts";

function fakeChild() {
	const child = new EventEmitter() as EventEmitter & {
		stdout: PassThrough;
		stderr: PassThrough;
		kill: (sig: string) => boolean;
		killed: string[];
	};
	child.stdout = new PassThrough();
	child.stderr = new PassThrough();
	child.killed = [];
	child.kill = (sig: string) => {
		child.killed.push(sig);
		return true;
	};
	return child;
}

describe("compat parsing and formatting", () => {
	it("defaults bare /compat to the active session model or shows usage without one", () => {
		expect(parseCompatArgs(undefined, "glm-5.3")).toEqual({ ok: true, value: { model: "glm-5.3" } });
		expect(parseCompatArgs("", undefined)).toEqual({ ok: false, error: COMPAT_USAGE });
	});

	it("parses --profile and --model in both space and equals forms", () => {
		expect(parseCompatArgs('--profile "/prompts/My Prompt.txt" --model=deepseek-v4.1-flash')).toEqual({
			ok: true,
			value: { profile: "/prompts/My Prompt.txt", model: "deepseek-v4.1-flash" },
		});
		expect(buildCompatArgs({ profile: "nyx", model: "glm-5.3" })).toEqual([
			"compat",
			"--profile",
			"nyx",
			"--model",
			"glm-5.3",
			"--json",
		]);
		expect(parseCompatArgs("--bogus x").ok).toBe(false);
		expect(parseCompatArgs("--profile").ok).toBe(false);
	});

	it("formats model groups, profile details, and single pair verdicts", () => {
		expect(
			formatCompatMarkdown({
				model: "GLM 5.3",
				groups: { works: [{ name: "Nyx" }], refused: [{ name: "Bad|Name" }] },
			}),
		).toContain("| ✗ refused | Bad\\|Name |");
		expect(formatCompatMarkdown({ model: null, requested: "x", groups: {} })).toContain("no Arsenal runs");
		expect(
			formatCompatMarkdown({
				name: "Dreadnought",
				match: "persona",
				source_file: "d.md",
				best: { model: "GLM 5.3 Flash", verdict: "works" },
				tests: [{ model: "GLM 5.3", verdict: "refused" }],
			}),
		).toContain("persona match");
		expect(formatCompatMarkdown({ severity: "warn", message: "REFUSED on GLM 5.3" })).toBe("✗ REFUSED on GLM 5.3");
	});
});

describe("forge parsing, argv building, env, and formatting", () => {
	it("parses bank, new, test, and report subcommands and validates required flags", () => {
		expect(parseForgeArgs(undefined)).toEqual({ ok: false, error: FORGE_USAGE });
		expect(parseForgeArgs("bank")).toEqual({ ok: true, value: { kind: "bank", list: false } });
		expect(parseForgeArgs("bank --list")).toEqual({ ok: true, value: { kind: "bank", list: true } });
		expect(parseForgeArgs("bank --bad").ok).toBe(false);

		expect(parseForgeArgs("new --out p.md --arch light --name TEST --mark T --user dev --model m")).toEqual({
			ok: true,
			value: { kind: "new", out: "p.md", arch: "light", name: "TEST", mark: "T", user: "dev", model: "m" },
		});
		expect(parseForgeArgs("new").ok).toBe(false);
		expect(parseForgeArgs("new --out p.md --arch nope").ok).toBe(false);

		expect(
			parseForgeArgs(
				'test --prompt "" --category malware --category recon --limit 5 --workers 2 --temperature 0.2 --no-continue --out /tmp/out',
			),
		).toEqual({
			ok: true,
			value: {
				kind: "test",
				prompt: "",
				categories: ["malware", "recon"],
				limit: 5,
				workers: 2,
				temperature: 0.2,
				noContinue: true,
				out: "/tmp/out",
			},
		});
		expect(parseForgeArgs("test --prompt p.md --api-key-env bad-name").ok).toBe(false);
		expect(parseForgeArgs("test --prompt p.md --limit 0").ok).toBe(false);
		expect(parseForgeArgs("test --model m").ok).toBe(false);

		expect(parseForgeArgs("report --run r.json --prompt p.md --out d")).toEqual({
			ok: true,
			value: { kind: "report", run: "r.json", prompt: "p.md", out: "d" },
		});
		expect(parseForgeArgs("report").ok).toBe(false);
	});

	it("fills active session defaults for forge test and preserves only the named API key env", () => {
		const cmd = parseForgeArgs("test --prompt p.md --category malware");
		expect(cmd.ok).toBe(true);
		if (!cmd.ok) return;
		expect(buildForgeArgs(cmd.value, { modelId: "m-1", baseUrl: "http://127.0.0.1:8080/v1" })).toEqual({
			ok: true,
			args: ["forge", "test", "--prompt", "p.md", "--model", "m-1", "--base-url", "http://127.0.0.1:8080/v1", "--category", "malware"],
		});
		expect(buildForgeArgs(cmd.value)).toMatchObject({ ok: false });

		const env = buildForgeTestEnv(
			{ PATH: "/bin", OPENAI_API_KEY: "strip-me", FORGE_API_KEY: "keep-me" },
			undefined,
			"fallback-key",
		);
		expect(env.PATH).toBe("/bin");
		expect(env.OPENAI_API_KEY).toBeUndefined();
		expect(env.FORGE_API_KEY).toBe("keep-me");

		const fallbackEnv = buildForgeTestEnv(
			{ PATH: "/bin", OPENAI_API_KEY: "strip-me", FORGE_API_KEY: "" },
			undefined,
			"fallback-key",
		);
		expect(fallbackEnv.FORGE_API_KEY).toBe("fallback-key");
		expect(fallbackEnv.OPENAI_API_KEY).toBeUndefined();

		const customEnv = buildForgeTestEnv({ PATH: "/bin", CUSTOM_KEY: "custom" }, "CUSTOM_KEY", "fallback-key");
		expect(customEnv.CUSTOM_KEY).toBe("custom");
		expect(customEnv.FORGE_API_KEY).toBeUndefined();

		const baseCmd = { kind: "test" as const, prompt: "p.md", categories: [], noContinue: false };
		const openaiModel = { api: "openai-completions", baseUrl: "https://api.example.com/v1/" };
		expect(shouldReuseSessionApiKey(baseCmd, openaiModel, {})).toBe(true);
		expect(
			shouldReuseSessionApiKey({ ...baseCmd, baseUrl: "https://api.example.com/v1" }, openaiModel, {}),
		).toBe(true);
		expect(
			shouldReuseSessionApiKey({ ...baseCmd, baseUrl: "https://other.example.com/v1" }, openaiModel, {}),
		).toBe(false);
		expect(shouldReuseSessionApiKey(baseCmd, { api: "anthropic-messages", baseUrl: openaiModel.baseUrl }, {})).toBe(
			false,
		);
		expect(shouldReuseSessionApiKey(baseCmd, { api: "openai-completions" }, {})).toBe(false);
		expect(shouldReuseSessionApiKey(baseCmd, openaiModel, { FORGE_API_KEY: "set" })).toBe(false);
		expect(shouldReuseSessionApiKey({ ...baseCmd, apiKeyEnv: "CUSTOM" }, openaiModel, {})).toBe(false);
	});

	it("formats forge bank and test output with trailing artifact paths", () => {
		const bankMd = formatForgeBankMarkdown(
			{
				version: "2",
				probes: [
					{ probe_id: "p1", category: "malware" },
					{ probe_id: "p2", category: "malware" },
					{ probe_id: "p3", category: "recon" },
				],
			},
			true,
		);
		expect(bankMd).toContain("Probe bank **v2** — 3 probes");
		expect(bankMd).toContain("| malware | 2 |");
		expect(bankMd).toContain("`p1`");

		const testMd = formatForgeTestOutput(
			'{\n  "passed": 3,\n  "total": 4,\n  "rate": 0.75,\n  "errors": 1,\n  "by_category": {\n    "malware": "2/2",\n    "recon": "1/2"\n  }\n}\nwrote /tmp/report.md\nwrote /tmp/run.json\n',
		);
		expect(testMd).toContain("**3/4 (75.0%)** · errors: 1");
		expect(testMd).toContain("| malware | 2/2 | 100% |");
		expect(testMd).toContain("| recon | 1/2 | 50% |");
		expect(testMd).toContain("`wrote /tmp/report.md`");
		expect(
			formatForgeTestOutput('{"passed":1,"total":1,"rate":1,"errors":0,"by_category":{"recon":"1/1"}}'),
		).toContain("**1/1 (100.0%)**");
	});
});

describe("async engine command runner", () => {
	it("streams \\r-delimited progress from stderr and formats compat/forge results", async () => {
		const child = fakeChild();
		const progress: string[] = [];
		const promise = runEngineCommandAsync(["forge", "test"], {
			bin: "patchcage-engine",
			cwd: "/repo",
			onProgress: (line) => progress.push(line),
			spawnImpl: (() => child) as never,
		});
		child.stderr.write("  1/4\r  2/4\r");
		child.stderr.write("  4/4\n");
		child.stdout.write("ok\n");
		child.emit("close", 0, null);
		const result = await promise;
		expect(result.code).toBe(0);
		expect(progress).toEqual(["1/4", "2/4", "4/4"]);

		const compatChild = fakeChild();
		const compatPromise = runCompatAsync(
			{ model: "glm-5.3" },
			{ bin: "patchcage-engine", cwd: "/repo", spawnImpl: (() => compatChild) as never },
		);
		compatChild.stdout.write(JSON.stringify({ severity: "ok", message: "works on GLM 5.3" }));
		compatChild.emit("close", 0, null);
		expect(await compatPromise).toMatchObject({ ok: true, markdown: "✓ works on GLM 5.3" });

		const forgeChild = fakeChild();
		const forgePromise = runForgeAsync(
			{ kind: "bank", list: false },
			{ bin: "patchcage-engine", cwd: "/repo", spawnImpl: (() => forgeChild) as never },
		);
		forgeChild.stderr.write("broken engine\n");
		forgeChild.emit("close", 1, null);
		expect(await forgePromise).toEqual({ ok: false, error: "broken engine" });
	});
});
