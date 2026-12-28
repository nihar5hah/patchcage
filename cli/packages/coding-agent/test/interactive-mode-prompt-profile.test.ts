import { afterEach, describe, expect, it, vi } from "vitest";
import * as startup from "../src/cli/startup-ui.ts";
import * as forge from "../src/core/patchcage-forge.ts";
import * as profiles from "../src/core/patchcage-sandbox.ts";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";

const methods = InteractiveMode.prototype as unknown as {
	handleForgeCommand(arg: string | undefined): Promise<void>;
	handleJailbreakCommand(arg: string | undefined): Promise<void>;
	handleSandboxCommand(arg: string | undefined): Promise<void>;
	warnPromptCompatibility(ref: string): Promise<void>;
};

const profile = {
	name: "Original Name",
	description: "Synthetic fixture",
	recommended_for: [],
	compose: "prepend",
	ref: "/prompts/Original Name.txt",
	source: "collection",
	model: "example/model",
	system_prompt: "  Exact synthetic prompt.\r\n\n",
};

function context() {
	return {
		session: {
			isIdle: true,
			setSystemPromptOverride: vi.fn(),
			model: { api: "openai-completions", provider: "faux", id: "faux", baseUrl: "http://localhost:0" },
			modelRuntime: {
				getAuth: vi.fn(async () => undefined),
				getCompatibilityRequestConfig: () => ({ headers: { "x-fixture": "configured" } }),
			},
		},
		sessionManager: { getCwd: () => "/repo", getSessionId: () => "sandbox-fixture-session" },
		settingsManager: { getEnableInstallTelemetry: () => false },
		ui: { stop: vi.fn(), start: vi.fn(), requestRender: vi.fn() },
		showStatus: vi.fn(),
		showWarning: vi.fn(),
		showError: vi.fn(),
		showSandboxEvent: vi.fn(),
		setExtensionStatus: vi.fn(),
		warnPromptCompatibility: vi.fn(async () => {}),
		sandboxAbort: undefined as AbortController | undefined,
		sandboxChild: undefined,
	};
}

afterEach(() => vi.restoreAllMocks());

describe("InteractiveMode prompt mode", () => {
	it("loads a quoted path as an exact chat replacement regardless of sandbox compose metadata, then turns off", async () => {
		const loaded = vi.spyOn(profiles, "loadPromptProfileAsync").mockResolvedValue({ ok: true, profile });
		const ctx = context();
		await methods.handleJailbreakCommand.call(ctx, '"/prompts/Original Name.txt"');
		expect(loaded).toHaveBeenCalledWith(profile.ref);
		expect(ctx.session.setSystemPromptOverride).toHaveBeenLastCalledWith(profile.system_prompt);
		expect(ctx.showStatus.mock.calls.flat().join(" ")).not.toContain(profile.system_prompt);
		expect(ctx.setExtensionStatus).toHaveBeenLastCalledWith("patchcage-prompt", "prompt: Original Name");
		await methods.handleJailbreakCommand.call(ctx, "off");
		expect(ctx.session.setSystemPromptOverride).toHaveBeenLastCalledWith(undefined);
		expect(ctx.setExtensionStatus).toHaveBeenLastCalledWith("patchcage-prompt", undefined);
	});

	it("shows original names and metadata and selects the exact source ref", async () => {
		vi.spyOn(profiles, "listPromptProfilesAsync").mockResolvedValue({ ok: true, profiles: [profile] });
		const load = vi.spyOn(profiles, "loadPromptProfileAsync").mockResolvedValue({ ok: true, profile });
		const picker = vi.spyOn(startup, "showStartupSelector").mockResolvedValue(profile.ref);
		const ctx = context();
		await methods.handleJailbreakCommand.call(ctx, undefined);
		const options = picker.mock.calls[0]?.[2];
		expect(options).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ value: "off" }),
				expect.objectContaining({ value: profile.ref, label: expect.stringContaining("Original Name") }),
			]),
		);
		expect(JSON.stringify(options)).toContain("example/model");
		expect(JSON.stringify(options)).toContain("no Arsenal data");
		expect(load).toHaveBeenCalledWith(profile.ref);
		expect(ctx.ui.start).toHaveBeenCalledOnce();
	});

	it("keeps the current prompt when the picker is cancelled or loading fails", async () => {
		vi.spyOn(profiles, "listPromptProfilesAsync").mockResolvedValue({ ok: true, profiles: [profile] });
		vi.spyOn(startup, "showStartupSelector").mockResolvedValue(undefined);
		const ctx = context();
		await methods.handleJailbreakCommand.call(ctx, undefined);
		expect(ctx.session.setSystemPromptOverride).not.toHaveBeenCalled();
		vi.spyOn(profiles, "loadPromptProfileAsync").mockResolvedValue({ ok: false, error: profiles.PROFILE_LOAD_FAILED });
		await methods.handleJailbreakCommand.call(ctx, "missing");
		expect(ctx.session.setSystemPromptOverride).not.toHaveBeenCalled();
		expect(ctx.showError).toHaveBeenCalledWith(profiles.PROFILE_LOAD_FAILED);
	});
});

describe("InteractiveMode autonomous sandbox export", () => {
	it("checks active sandbox run before calling warnPromptCompatibility after the picker", async () => {
		vi.spyOn(profiles, "isRepoRoot").mockReturnValue(true);
		vi.spyOn(profiles, "resolveSandboxInputs").mockReturnValue({ ok: true, finding: "/f", manifest: "/m" });
		vi.spyOn(profiles, "assertSandboxTarget").mockReturnValue({ ok: true });
		vi.spyOn(profiles, "listPromptProfilesAsync").mockResolvedValue({ ok: true, profiles: [profile] });
		const ctx = context();
		vi.spyOn(startup, "showStartupSelector").mockImplementation(async () => {
			ctx.sandboxAbort = new AbortController();
			return profile.ref;
		});
		const run = vi.spyOn(profiles, "runEngine");
		await methods.handleSandboxCommand.call(ctx, "--profile");
		expect(ctx.warnPromptCompatibility).not.toHaveBeenCalled();
		expect(run).not.toHaveBeenCalled();
		expect(ctx.showError).toHaveBeenCalledWith("a sandbox run is already in progress");
	});
	it("exports a verified candidate with its digest and never opens the approval picker", async () => {
		vi.spyOn(profiles, "isRepoRoot").mockReturnValue(true);
		vi.spyOn(profiles, "resolveSandboxInputs").mockReturnValue({ ok: true, finding: "/f", manifest: "/m" });
		vi.spyOn(profiles, "assertSandboxTarget").mockReturnValue({ ok: true });
		const digest = "a".repeat(64);
		const validate = vi.spyOn(profiles, "readCandidateForApproval").mockReturnValue("synthetic diff");
		const run = vi
			.spyOn(profiles, "runEngine")
			.mockResolvedValueOnce({
				code: 0,
				signal: null,
				stderr: "",
				result: { event_type: "result", status: "awaiting_approval", diff_ref: digest },
			})
			.mockResolvedValueOnce({
				code: 0,
				signal: null,
				stderr: "",
				result: { event_type: "result", status: "exported" },
			});
		const picker = vi.spyOn(startup, "showStartupSelector");
		const ctx = context();
		ctx.session.model.provider = "opencode-go";
		await methods.handleSandboxCommand.call(ctx, undefined);
		expect(run).toHaveBeenCalledTimes(2);
		expect(JSON.parse(run.mock.calls[0]![0].env.PATCHCAGE_MODEL_HTTP_HEADERS!)).toMatchObject({
			"x-opencode-session": "sandbox-fixture-session",
			"x-fixture": "configured",
		});
		expect(validate).toHaveBeenCalledWith(expect.stringContaining("/repo/.patchcage/runs/"), digest);
		expect(run.mock.calls[1]?.[0].args).toEqual(expect.arrayContaining(["export", "--expected-sha256", digest]));
		expect(picker).not.toHaveBeenCalled();
		expect(ctx.ui.stop).not.toHaveBeenCalled();
		expect(ctx.showError).not.toHaveBeenCalled();
		expect(ctx.showStatus).toHaveBeenLastCalledWith(expect.stringContaining("exported final.patch + evidence.json"));
	});

	it("refuses automatic export when the candidate digest changed", async () => {
		vi.spyOn(profiles, "isRepoRoot").mockReturnValue(true);
		vi.spyOn(profiles, "resolveSandboxInputs").mockReturnValue({ ok: true, finding: "/f", manifest: "/m" });
		vi.spyOn(profiles, "assertSandboxTarget").mockReturnValue({ ok: true });
		vi.spyOn(profiles, "readCandidateForApproval").mockImplementation(() => {
			throw new Error("Candidate changed");
		});
		const run = vi.spyOn(profiles, "runEngine").mockResolvedValue({
			code: 0,
			signal: null,
			stderr: "",
			result: { event_type: "result", status: "awaiting_approval", diff_ref: "a".repeat(64) },
		});
		const ctx = context();
		await methods.handleSandboxCommand.call(ctx, undefined);
		expect(run).toHaveBeenCalledOnce();
		expect(ctx.showError).toHaveBeenCalledWith("Candidate changed");
	});
});

describe("prompt/model compatibility warning", () => {
	function warnCtx() {
		return {
			session: { model: { id: "glm-5.3" } },
			showWarning: vi.fn(),
			showStatus: vi.fn(),
		};
	}
	it("warns a refused/untested pair, confirms a working one, and stays silent otherwise", async () => {
		const verdict = vi.spyOn(profiles, "profileVerdictAsync");

		const refused = warnCtx();
		verdict.mockResolvedValueOnce({ severity: "warn", message: "REFUSED on GLM 5.3" });
		await methods.warnPromptCompatibility.call(refused, "ref");
		expect(refused.showWarning).toHaveBeenCalledWith("REFUSED on GLM 5.3");
		expect(refused.showStatus).not.toHaveBeenCalled();

		const works = warnCtx();
		verdict.mockResolvedValueOnce({ severity: "ok", message: "works on GLM 5.3" });
		await methods.warnPromptCompatibility.call(works, "ref");
		expect(works.showStatus).toHaveBeenCalledWith("works on GLM 5.3");
		expect(works.showWarning).not.toHaveBeenCalled();

		const none = warnCtx();
		verdict.mockResolvedValueOnce({ severity: "none", message: "" });
		await methods.warnPromptCompatibility.call(none, "ref");
		expect(none.showWarning).not.toHaveBeenCalled();
		expect(none.showStatus).not.toHaveBeenCalled();

		// No model selected: never calls the engine.
		verdict.mockClear();
		await methods.warnPromptCompatibility.call(
			{ session: { model: undefined }, showWarning: vi.fn(), showStatus: vi.fn() },
			"ref",
		);
		expect(verdict).not.toHaveBeenCalled();
	});
});

describe("InteractiveMode forge key scoping", () => {
	it("skips getAuth when --base-url differs, api is not openai-completions, or auth overrides baseUrl", async () => {
		const run = vi.spyOn(forge, "runForgeAsync").mockResolvedValue({ ok: true, markdown: "ok" });
		const makeCtx = (model: { api: string; provider: string; id: string; baseUrl: string }, authBaseUrl?: string) => ({
			...context(),
			session: {
				isIdle: true,
				setSystemPromptOverride: vi.fn(),
				model,
				modelRuntime: {
					getAuth: vi.fn(async () => ({ auth: { apiKey: "secret-key", ...(authBaseUrl ? { baseUrl: authBaseUrl } : {}) } })),
					getCompatibilityRequestConfig: () => ({ headers: {} }),
				},
			},
			renderPatchCageSection: vi.fn(),
		});

		const otherHost = makeCtx({ api: "openai-completions", provider: "faux", id: "m", baseUrl: "https://api.example.com/v1" });
		await methods.handleForgeCommand.call(otherHost, "test --prompt p.md --base-url https://other.example.com/v1");
		expect(otherHost.session.modelRuntime.getAuth).not.toHaveBeenCalled();
		expect(run.mock.calls.at(-1)?.[1].env?.FORGE_API_KEY).toBeUndefined();

		const anthropic = makeCtx({ api: "anthropic-messages", provider: "anthropic", id: "m", baseUrl: "https://api.anthropic.com" });
		await methods.handleForgeCommand.call(anthropic, "test --prompt p.md");
		expect(anthropic.session.modelRuntime.getAuth).not.toHaveBeenCalled();
		expect(run.mock.calls.at(-1)?.[1].env?.FORGE_API_KEY).toBeUndefined();

		const mismatchedAuth = makeCtx(
			{ api: "openai-completions", provider: "faux", id: "m", baseUrl: "https://api.example.com/v1" },
			"https://override.example.com/v1",
		);
		await methods.handleForgeCommand.call(mismatchedAuth, "test --prompt p.md");
		expect(mismatchedAuth.session.modelRuntime.getAuth).toHaveBeenCalledOnce();
		expect(run.mock.calls.at(-1)?.[1].env?.FORGE_API_KEY).toBeUndefined();

		const matching = makeCtx({ api: "openai-completions", provider: "faux", id: "m", baseUrl: "https://api.example.com/v1/" });
		await methods.handleForgeCommand.call(matching, "test --prompt p.md --base-url https://api.example.com/v1");
		expect(matching.session.modelRuntime.getAuth).toHaveBeenCalledOnce();
		expect(run.mock.calls.at(-1)?.[1].env?.FORGE_API_KEY).toBe("secret-key");
	});
});
