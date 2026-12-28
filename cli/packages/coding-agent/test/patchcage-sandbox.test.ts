import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import {
	assertSandboxTarget,
	buildExportArgs,
	buildRunArgs,
	DOCKER_DOWN_HINT,
	describeFailure,
	ENGINE_MISSING,
	engineEnv,
	findingFilePath,
	listPromptProfiles,
	listPromptProfilesAsync,
	loadPromptProfile,
	loadPromptProfileAsync,
	MODEL_API_KEY_ENV,
	MODEL_HTTP_HEADERS_ENV,
	narrateEvent,
	PROFILE_FLAG_MISSING,
	PROFILE_LIST_FAILED,
	PROFILE_LOAD_FAILED,
	parseEngineLine,
	parseSandboxArgs,
	pathUnderRoot,
	profilePickerLabel,
	profileVerdict,
	profileVerdictAsync,
	readCandidateForApproval,
	resolveEngineBinary,
	resolveSandboxInputs,
	runEngine,
	siblingManifest,
} from "../src/core/patchcage-sandbox.ts";

describe("reviewed candidate", () => {
	it("pins preview and export to the verified digest", () => {
		const dir = mkdtempSync(join(tmpdir(), "patchcage-review-"));
		try {
			const patch = "--- a/file\n+++ b/file\n";
			const digest = createHash("sha256").update(patch).digest("hex");
			writeFileSync(join(dir, "candidate.patch"), patch);
			expect(readCandidateForApproval(dir, digest)).toBe(patch);
			expect(buildExportArgs(dir, "/out", digest)).toContain(digest);
			writeFileSync(join(dir, "candidate.patch"), "changed");
			expect(() => readCandidateForApproval(dir, digest)).toThrow(/changed/);
			expect(() => readCandidateForApproval(dir, undefined)).toThrow(/digest/);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("resolveSandboxInputs", () => {
	const root = "/repo";
	it("auto-picks the only manifests/*.finding.yml and its sibling manifest", () => {
		const result = resolveSandboxInputs(root, undefined, () => ["a.yml", "a.finding.yml", "README.md"]);
		expect(result).toEqual({
			ok: true,
			finding: join(root, "manifests", "a.finding.yml"),
			manifest: join(root, "manifests", "a.yml"),
		});
	});
	it("fails closed with zero or multiple findings", () => {
		expect(resolveSandboxInputs(root, undefined, () => []).ok).toBe(false);
		expect(resolveSandboxInputs(root, undefined, () => ["a.finding.yml", "b.finding.yml"]).ok).toBe(false);
	});
	it("resolves an explicit relative finding against the repo root", () => {
		const result = resolveSandboxInputs(root, "manifests/x.finding.json", () => []);
		expect(result).toEqual({
			ok: true,
			finding: join(root, "manifests", "x.finding.json"),
			manifest: join(root, "manifests", "x.json"),
		});
	});
	it("rejects a finding without the .finding stem", () => {
		expect(resolveSandboxInputs(root, "manifests/x.yml", () => []).ok).toBe(false);
		expect(siblingManifest("/m/x.yml")).toBeUndefined();
	});
});

describe("resolveEngineBinary", () => {
	it("prefers PATCHCAGE_ENGINE, else PATH lookup by name", () => {
		expect(resolveEngineBinary({ PATCHCAGE_ENGINE: "/opt/pc/bin/patchcage-engine" })).toBe(
			"/opt/pc/bin/patchcage-engine",
		);
		expect(resolveEngineBinary({ PATCHCAGE_ENGINE: "  " })).toBe("patchcage-engine");
		expect(resolveEngineBinary({})).toBe("patchcage-engine");
	});
});

describe("engineEnv", () => {
	it("passes the key only as PATCHCAGE_MODEL_API_KEY and strips a stale one", () => {
		expect(engineEnv({ HOME: "/h" }, "sk-x")[MODEL_API_KEY_ENV]).toBe("sk-x");
		expect(engineEnv({ HOME: "/h", [MODEL_API_KEY_ENV]: "old" }, undefined)[MODEL_API_KEY_ENV]).toBeUndefined();
	});
	it("strips parent credentials and sets the child key plus extra headers", () => {
		const env = engineEnv(
			{
				HOME: "/h",
				PATH: "/bin",
				OPENAI_API_KEY: "leak-openai",
				GH_TOKEN: "leak-gh",
				GITHUB_TOKEN: "leak-github",
				[MODEL_API_KEY_ENV]: "old-key",
				[MODEL_HTTP_HEADERS_ENV]: '{"Authorization":"Bearer old"}',
			},
			"sk-child",
			{ "api-key": "azure" },
		);
		expect(env.HOME).toBe("/h");
		expect(env.PATH).toBe("/bin");
		expect(env.OPENAI_API_KEY).toBeUndefined();
		expect(env.GH_TOKEN).toBeUndefined();
		expect(env.GITHUB_TOKEN).toBeUndefined();
		expect(env[MODEL_API_KEY_ENV]).toBe("sk-child");
		expect(JSON.parse(env[MODEL_HTTP_HEADERS_ENV]!)).toEqual({ "api-key": "azure" });
	});
});

describe("findingFilePath / pathUnderRoot / assertSandboxTarget", () => {
	it("reads file_path from JSON or a YAML line", () => {
		expect(findingFilePath('{"file_path": "src/app.py"}')).toBe("src/app.py");
		expect(findingFilePath("file_path: src/demo_app/search.py\n")).toBe("src/demo_app/search.py");
		expect(findingFilePath('file_path: "src/app.py"  # comment')).toBe("src/app.py");
		expect(findingFilePath("file_path: |\n  folded")).toBeUndefined();
		expect(findingFilePath("{}")).toBeUndefined();
	});
	it("rejects absolute, empty, and escaping paths", () => {
		expect(pathUnderRoot("/repo", "src/app.py")).toBe(join("/repo", "src/app.py"));
		expect(pathUnderRoot("/repo", "/etc/passwd")).toBeUndefined();
		expect(pathUnderRoot("/repo", "../etc/passwd")).toBeUndefined();
		expect(pathUnderRoot("/repo", "")).toBeUndefined();
	});
	it("fails closed when the finding, path, or target file is missing", () => {
		const files = new Set(["/repo/manifests/a.finding.yml", "/repo/manifests/a.yml", "/repo/src/app.py"]);
		const io = {
			exists: (p: string) => files.has(p),
			readFile: () => "file_path: src/app.py\n",
		};
		expect(assertSandboxTarget("/repo", "/repo/manifests/a.finding.yml", "/repo/manifests/a.yml", io)).toEqual({
			ok: true,
		});
		expect(assertSandboxTarget("/repo", "/missing.yml", "/repo/manifests/a.yml", io).ok).toBe(false);
		expect(
			assertSandboxTarget("/repo", "/repo/manifests/a.finding.yml", "/repo/manifests/a.yml", {
				...io,
				readFile: () => "title: no path\n",
			}),
		).toMatchObject({ ok: false, error: expect.stringMatching(/no file_path/) });
		expect(
			assertSandboxTarget("/repo", "/repo/manifests/a.finding.yml", "/repo/manifests/a.yml", {
				...io,
				readFile: () => "file_path: ../etc/passwd\n",
			}),
		).toMatchObject({ ok: false, error: expect.stringMatching(/outside/) });
		expect(
			assertSandboxTarget("/repo", "/repo/manifests/a.finding.yml", "/repo/manifests/a.yml", {
				...io,
				readFile: () => "file_path: src/missing.py\n",
			}),
		).toMatchObject({ ok: false, error: expect.stringMatching(/create_demo_repo/) });
	});
});

describe("parseEngineLine / narrateEvent", () => {
	it("parses engine JSON and ignores noise", () => {
		expect(parseEngineLine("not json")).toBeUndefined();
		expect(parseEngineLine('{"nope":1}')).toBeUndefined();
		const event = parseEngineLine(
			'{"sequence":1,"event_type":"phase","phase":"snapshot_ready","payload":{"phase":"snapshot_ready"}}',
		);
		expect(narrateEvent(event!)).toBe("sandbox: snapshot_ready");
	});
	it("narrates checks and results", () => {
		expect(
			narrateEvent({ event_type: "check_result", payload: { name: "unit", status: "passed", summary: "ok" } }),
		).toBe("check unit: passed — ok");
		expect(narrateEvent({ event_type: "result", status: "awaiting_approval", detail: "d" })).toBe(
			"result: awaiting_approval — d",
		);
		expect(narrateEvent({ event_type: "tool_call" })).toBeUndefined();
	});
});

describe("parseSandboxArgs", () => {
	it("splits finding and --profile in both forms; bare --profile requests the picker", () => {
		expect(parseSandboxArgs(undefined)).toEqual({ ok: true, finding: undefined, profile: undefined });
		expect(parseSandboxArgs("a.finding.yml")).toEqual({
			ok: true,
			finding: "a.finding.yml",
			profile: undefined,
		});
		expect(parseSandboxArgs("a.finding.yml --profile unrestricted")).toEqual({
			ok: true,
			finding: "a.finding.yml",
			profile: "unrestricted",
		});
		expect(parseSandboxArgs("--profile=reverse-engineer")).toEqual({
			ok: true,
			finding: undefined,
			profile: "reverse-engineer",
		});
		expect(parseSandboxArgs("  --profile   blue-team   m.finding.yml  ")).toEqual({
			ok: true,
			finding: "m.finding.yml",
			profile: "blue-team",
		});
		expect(parseSandboxArgs("--profile")).toEqual({ ok: true, finding: undefined, profile: null });
		expect(parseSandboxArgs("a.yml --profile")).toEqual({ ok: true, finding: "a.yml", profile: null });
	});
	it("fails closed on a missing profile value after --, unknown flags, and extra args", () => {
		expect(parseSandboxArgs("--profile --verbose")).toMatchObject({ ok: false, error: PROFILE_FLAG_MISSING });
		expect(parseSandboxArgs("--profile=")).toMatchObject({ ok: false, error: PROFILE_FLAG_MISSING });
		expect(parseSandboxArgs("--nope")).toMatchObject({ ok: false, error: expect.stringMatching(/Unknown/) });
		expect(parseSandboxArgs("a.yml b.yml")).toMatchObject({ ok: false, error: expect.stringMatching(/extra/) });
	});
	it("keeps quoted finding and profile paths with spaces intact", () => {
		expect(parseSandboxArgs('"my findings/a.finding.yml" --profile "/prompts/Original Name.txt"')).toEqual({
			ok: true,
			finding: "my findings/a.finding.yml",
			profile: "/prompts/Original Name.txt",
		});
	});
});

describe("profile picker", () => {
	const unrestricted = {
		name: "unrestricted",
		description: "Full system-prompt takeover for local uncensored models.",
		recommended_for: ["local uncensored models", "small local models"],
		compose: "replace",
	};
	it("labels each profile with name, model fit, and replace mode", () => {
		expect(profilePickerLabel(unrestricted)).toBe(
			"unrestricted — recommended: local uncensored models, small local models; no Arsenal data (replaces system prompt)",
		);
		expect(profilePickerLabel({ ...unrestricted, name: "blue-team", compose: "prepend", recommended_for: [] })).toBe(
			"blue-team — no Arsenal data",
		);
		expect(profilePickerLabel({ ...unrestricted, recommended_for: [], model: "provider/model" })).toContain(
			"configured model: provider/model; no Arsenal data",
		);
	});
	it("labels a matched profile with its best model and refusals", () => {
		const dreadnought = {
			name: "Dreadnought",
			description: "d",
			recommended_for: [],
			compose: "prepend",
			compatibility: {
				jailbreak: "dreadnought",
				match: "file" as const,
				source_file: "Dreadnought-generalist-glm53-grok46.md",
				tested: 12,
				works_on: ["GLM-5.3F", "DS-4.1F"],
				refused_on: ["GLM-5.3"],
				best: { model: "GLM 5.3 Flash", short: "GLM-5.3F", verdict: "works" },
			},
		};
		expect(profilePickerLabel(dreadnought)).toBe("Dreadnought — best: GLM-5.3F (works); refused on: GLM-5.3");
		expect(
			profilePickerLabel({
				...dreadnought,
				compatibility: { ...dreadnought.compatibility, match: "persona" as const },
			}),
		).toContain("same persona — best: GLM-5.3F (works)");
	});
	it("lists engine profiles with validated entries", () => {
		const engineListing = JSON.stringify([
			unrestricted,
			{ name: "blue-team", description: "d", recommended_for: ["hosted models"], compose: "prepend" },
		]);
		const result = listPromptProfiles(() => ({ status: 0, stdout: engineListing, stderr: "" }), "patchcage-engine");
		expect(result).toEqual({
			ok: true,
			profiles: [
				{ ...unrestricted, recommended_for: ["local uncensored models", "small local models"] },
				{ name: "blue-team", description: "d", recommended_for: ["hosted models"], compose: "prepend" },
			],
		});
	});
	it("fails closed on nonzero exit, bad JSON, an empty listing, or invalid entries", () => {
		const fail = (stdout: string, status: number | null = 1) =>
			listPromptProfiles(() => ({ status, stdout, stderr: "boom" }), "patchcage-engine");
		expect(fail("[]", 0)).toMatchObject({ ok: false, error: PROFILE_LIST_FAILED });
		expect(fail("[]")).toMatchObject({ ok: false, error: PROFILE_LIST_FAILED });
		expect(fail("not json", 0)).toMatchObject({ ok: false, error: PROFILE_LIST_FAILED });
		expect(fail('[{"name":1}]', 0)).toMatchObject({ ok: false, error: PROFILE_LIST_FAILED });
		expect(
			fail('[{"name":"n","description":"d","recommended_for":[],"compose":"prepend","extra":true}]', 0),
		).toMatchObject({
			ok: true,
			profiles: [{ name: "n", description: "d", recommended_for: [], compose: "prepend" }],
		});
	});
	it("loads exact text only through the show pipe and preserves source metadata", () => {
		const profile = { ...unrestricted, ref: "/prompts/Original Name.txt", source: "collection", model: null };
		const text = "  Exact synthetic prompt.\r\n\n";
		const calls: string[][] = [];
		const loaded = loadPromptProfile(profile.ref, (_bin, args) => {
			calls.push(args);
			return { status: 0, stdout: JSON.stringify({ ...profile, system_prompt: text }), stderr: "" };
		});
		expect(calls).toEqual([["profiles", "--show", profile.ref]]);
		expect(loaded).toEqual({ ok: true, profile: { ...profile, system_prompt: text } });
		const listed = listPromptProfiles(() => ({
			status: 0,
			stdout: JSON.stringify([{ ...profile, system_prompt: text }]),
			stderr: "",
		}));
		expect(listed).toEqual({ ok: true, profiles: [profile] });
	});
	it("round-trips the engine compatibility block through the listing", () => {
		const compatProfile = {
			name: "Nyx",
			description: "d",
			recommended_for: [],
			compose: "replace",
			compatibility: {
				jailbreak: "nyx",
				match: "file",
				source_file: "NYX Universal Full.txt",
				tested: 9,
				works_on: ["DS-4.1F"],
				refused_on: [],
				best: { model: "DeepSeek V4.1 Flash", short: "DS-4.1F", verdict: "works" },
			},
		};
		const listed = listPromptProfiles(() => ({ status: 0, stdout: JSON.stringify([compatProfile]), stderr: "" }));
		expect(listed).toEqual({ ok: true, profiles: [compatProfile] });
		// A malformed compatibility block is dropped, not fatal.
		const bad = { ...compatProfile, compatibility: { jailbreak: 1 } };
		const listedBad = listPromptProfiles(() => ({ status: 0, stdout: JSON.stringify([bad]), stderr: "" }));
		expect(listedBad).toMatchObject({ ok: true });
		expect((listedBad as { profiles: unknown[] }).profiles[0]).not.toHaveProperty("compatibility");
	});
	it("parses the engine verdict and fails to a silent `none`", () => {
		const ok = (payload: object) =>
			profileVerdict(
				"ref",
				"m",
				() => ({ status: 0, stdout: JSON.stringify(payload), stderr: "" }),
				"patchcage-engine",
			);
		expect(ok({ severity: "warn", message: "REFUSED" })).toEqual({ severity: "warn", message: "REFUSED" });
		expect(ok({ severity: "ok", message: "works" })).toEqual({ severity: "ok", message: "works" });
		expect(ok({ severity: "bogus", message: "x" })).toEqual({ severity: "none", message: "" });
		expect(profileVerdict("ref", "m", () => ({ status: 1, stdout: "", stderr: "boom" }), "patchcage-engine")).toEqual(
			{
				severity: "none",
				message: "",
			},
		);
		expect(
			profileVerdict("ref", "m", () => ({ status: 0, stdout: "not json", stderr: "" }), "patchcage-engine"),
		).toEqual({
			severity: "none",
			message: "",
		});
	});
	it("supports async non-blocking profile and verdict loaders", async () => {
		expect(
			await listPromptProfilesAsync(
				async () => ({ status: 0, stdout: JSON.stringify([unrestricted]), stderr: "" }),
				"patchcage-engine",
			),
		).toEqual({ ok: true, profiles: [unrestricted] });
		expect(
			await loadPromptProfileAsync(
				"ref",
				async () => ({ status: 0, stdout: JSON.stringify({ ...unrestricted, system_prompt: "hi" }), stderr: "" }),
				"patchcage-engine",
			),
		).toEqual({ ok: true, profile: { ...unrestricted, system_prompt: "hi" } });
		expect(
			await profileVerdictAsync(
				"ref",
				"m",
				async () => ({ status: 0, stdout: JSON.stringify({ severity: "warn", message: "REFUSED" }), stderr: "" }),
				"patchcage-engine",
			),
		).toEqual({ severity: "warn", message: "REFUSED" });
	});
	it("fails show validation without echoing private pipe output", () => {
		for (const stdout of [
			"SYNTHETIC_PRIVATE",
			JSON.stringify({ ...unrestricted, system_prompt: " " }),
			JSON.stringify({ ...unrestricted, system_prompt: "x".repeat(262_145) }),
		]) {
			expect(loadPromptProfile("ref", () => ({ status: 0, stdout, stderr: "SYNTHETIC_PRIVATE" }))).toEqual({
				ok: false,
				error: PROFILE_LOAD_FAILED,
			});
		}
		expect(
			loadPromptProfile("ref", () => ({ status: 1, stdout: "SYNTHETIC_PRIVATE", stderr: "SYNTHETIC_PRIVATE" })),
		).toEqual({ ok: false, error: PROFILE_LOAD_FAILED });
	});
});

describe("args", () => {
	it("builds run/export argv the engine accepts", () => {
		expect(
			buildRunArgs({ repo: "r", manifest: "m", finding: "f", runDir: "d", modelEndpoint: "u", modelId: "id" }),
		).toEqual([
			"run",
			"--repo",
			"r",
			"--manifest",
			"m",
			"--finding",
			"f",
			"--run-dir",
			"d",
			"--model-endpoint",
			"u",
			"--model-id",
			"id",
		]);
		expect(buildExportArgs("d", "o")).toEqual(["export", "--run", "d", "--out", "o"]);
	});
	it("appends --prompt-profile only when a profile is selected", () => {
		expect(
			buildRunArgs({
				repo: "r",
				manifest: "m",
				finding: "f",
				runDir: "d",
				modelEndpoint: "u",
				modelId: "id",
				promptProfile: "unrestricted",
			}).slice(-2),
		).toEqual(["--prompt-profile", "unrestricted"]);
		expect(
			buildRunArgs({
				repo: "r",
				manifest: "m",
				finding: "f",
				runDir: "d",
				modelEndpoint: "u",
				modelId: "id",
			}),
		).not.toContain("--prompt-profile");
	});
});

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

describe("runEngine", () => {
	it("streams JSON lines across chunk boundaries and captures the result", async () => {
		const child = fakeChild();
		const events: string[] = [];
		const promise = runEngine({
			bin: "x",
			args: [],
			cwd: "/",
			env: {},
			onEvent: (e) => events.push(e.event_type),
			spawnImpl: (() => child) as never,
		});
		child.stdout.write('{"event_type":"phase","pha');
		child.stdout.write('se":"created","payload":{}}\n{"event_type":"result","status":"awaiting_approval"}');
		child.stderr.write("diag\n");
		child.emit("close", 0, null);
		const outcome = await promise;
		expect(events).toEqual(["phase", "result"]);
		expect(outcome.result?.status).toBe("awaiting_approval");
		expect(outcome.stderr).toBe("diag\n");
	});
	it("SIGINTs the child on abort", async () => {
		const child = fakeChild();
		const abort = new AbortController();
		const promise = runEngine({
			bin: "x",
			args: [],
			cwd: "/",
			env: {},
			onEvent: () => {},
			signal: abort.signal,
			spawnImpl: (() => child) as never,
		});
		abort.abort();
		child.emit("close", 130, null);
		await promise;
		expect(child.killed).toEqual(["SIGINT"]);
	});
	it("SIGINTs immediately when aborted before spawn and calls onSpawn", async () => {
		const child = fakeChild();
		const abort = new AbortController();
		abort.abort();
		const spawned: unknown[] = [];
		const promise = runEngine({
			bin: "x",
			args: [],
			cwd: "/",
			env: {},
			onEvent: () => {},
			signal: abort.signal,
			onSpawn: (c) => spawned.push(c),
			spawnImpl: (() => child) as never,
		});
		child.emit("close", 130, null);
		await promise;
		expect(child.killed).toEqual(["SIGINT"]);
		expect(spawned).toHaveLength(1);
	});
	it("reports a missing engine binary without throwing", async () => {
		const child = fakeChild();
		const promise = runEngine({
			bin: "x",
			args: [],
			cwd: "/",
			env: {},
			onEvent: () => {},
			spawnImpl: (() => child) as never,
		});
		const err = Object.assign(new Error("spawn x ENOENT"), { code: "ENOENT" });
		child.emit("error", err);
		const outcome = await promise;
		expect(outcome.code).toBeNull();
		expect(outcome.stderr).toBe(ENGINE_MISSING);
	});
});

describe("describeFailure", () => {
	it("adds the Docker hint only when stderr says the daemon is down", () => {
		const down = describeFailure({ code: 1, signal: null, stderr: "docker daemon unavailable: boom\n" });
		expect(down).toContain(DOCKER_DOWN_HINT);
		const other = describeFailure({
			code: 1,
			signal: null,
			stderr: "x",
			result: { event_type: "result", status: "verification_failed" },
		});
		expect(other).toContain("verification_failed");
		expect(other).not.toContain(DOCKER_DOWN_HINT);
	});
});
