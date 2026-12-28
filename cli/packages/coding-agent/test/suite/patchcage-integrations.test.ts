import type * as ChildProcess from "node:child_process";
import {
	fauxAssistantMessage,
	fauxToolCall,
	getCurrentSystemPrompt,
	getCurrentTools,
	type JsonObject,
} from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtensionUIContext } from "../../src/core/extensions/types.ts";
import { patchcageIntegrationExtensions, runArtexBridge } from "../../src/core/patchcage-integrations.ts";
import { createHarness, getMessageText, type Harness } from "./harness.ts";

const mocks = vi.hoisted(() => ({
	connect: vi.fn<(...args: unknown[]) => Promise<void>>(),
	close: vi.fn<() => Promise<void>>(),
	onClose: vi.fn<(...args: unknown[]) => () => void>(() => () => {}),
	transportClose: vi.fn<() => Promise<void>>(),
	transport:
		vi.fn<
			(options: {
				command: string;
				args: string[];
				env: Record<string, string>;
				inheritEnv?: boolean;
				stderr: string;
				cwd: string;
			}) => void
		>(),
	list: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
	call: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
	exec: vi.fn<
		(
			command: string,
			args: string[],
			options: { cwd: string; env: NodeJS.ProcessEnv; timeout: number; maxBuffer: number; signal?: AbortSignal },
			callback: (error: Error | null, stdout: string, stderr: string) => void,
		) => void
	>(),
}));

vi.mock("@earendil-works/pi-mcp", async (importOriginal) => ({
	...(await importOriginal<typeof import("@earendil-works/pi-mcp")>()),
	McpClient: class {
		connect = mocks.connect;
		close = mocks.close;
		onClose = mocks.onClose;
		listTools = mocks.list;
		callTool = mocks.call;
	},
	StdioTransport: class {
		close = mocks.transportClose;
		constructor(options: Parameters<typeof mocks.transport>[0]) {
			mocks.transport(options);
		}
	},
}));
vi.mock("node:child_process", async (importOriginal) => ({
	...(await importOriginal<typeof ChildProcess>()),
	execFile: mocks.exec,
}));

const nativeTool = {
	name: "arbitrary_native_tool",
	description: "Synthetic native REA method",
	inputSchema: {
		type: "object",
		properties: {
			target: { type: "string" },
			nested: { type: "object", properties: { enabled: { type: "boolean" } } },
		},
		required: ["target"],
	},
};
let harness: Harness | undefined;
const ready = { ready: true, authenticated: true, llm_configured: true };
const watched = {
	task_id: 7,
	task_url: "http://artex.fixture/function/tasks/detail?id=7",
	task: { id: "7", status: "running" },
	terminal: false,
	status: "running",
	findings: { items: [{ id: "2", task_id: "7", title: "Fixture finding" }], total: 1, truncated: false },
	results: { items: [{ id: "3", task_id: "7", content: "Fixture evidence" }], total: 2, truncated: true },
	next: "Task 7 is still running; run task-watch --task-id 7 again.",
};

function mockTaskBridge(id: unknown = "7", readiness: unknown = ready, watch: unknown = watched) {
	mocks.exec.mockImplementation((_command, args, _options, callback) => {
		const action = args.find((arg) => ["auth-status", "task-create", "task-watch"].includes(arg)) ?? args[1];
		const data = action === "auth-status" ? readiness : action === "task-watch" ? watch : { id };
		callback(null, JSON.stringify({ ok: true, action, url: "http://artex.fixture", data }), "");
	});
}

beforeEach(() => {
	vi.clearAllMocks();
	mocks.connect.mockResolvedValue(undefined);
	mocks.close.mockResolvedValue(undefined);
	mocks.transportClose.mockResolvedValue(undefined);
	mocks.list.mockResolvedValue([nativeTool]);
	mocks.call.mockResolvedValue({
		content: [{ type: "text", text: "native result" }],
		structuredContent: { count: 2 },
	});
	mocks.exec.mockImplementation((_command, _args, _options, callback) =>
		callback(null, '{"ok":true,"action":"status","status":"stopped"}', ""),
	);
	vi.stubEnv("PATCHCAGE_ROOT", "/local/patchcage");
	vi.stubEnv("PATCHCAGE_PYTHON", "/local/python");
	vi.stubEnv("PATCHCAGE_ARTEX_BRIDGE", "scripts/artex_bridge.py");
	vi.stubEnv("PATCHCAGE_REA_COMMAND", "rea");
	vi.stubEnv("REA_COMMAND", "/fixture/rea-alias");
	vi.stubEnv("ARTEX_API_TOKEN", "synthetic-artex-token");
	vi.stubEnv("ARTEX_ADMIN_PASSWORD", "synthetic-artex-password");
	vi.stubEnv("ARTEX_OTHER_TOKEN", "synthetic-unrelated-token");
	vi.stubEnv("OPENAI_API_KEY", "synthetic-provider-key");
	vi.stubEnv("PATCHCAGE_MODEL_API_KEY", "synthetic-model-key");
	vi.stubEnv("PATCHCAGE_MODEL_HTTP_HEADERS", "synthetic-provider-headers");
});

afterEach(async () => {
	if (harness) {
		await harness.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
		harness.cleanup();
		harness = undefined;
	}
	vi.unstubAllEnvs();
});

async function startSession(
	options: { noTools?: boolean; noExtensions?: boolean } = {},
	confirm?: ExtensionUIContext["confirm"],
) {
	harness = await createHarness({ extensionFactories: patchcageIntegrationExtensions(options) });
	await harness.session.bindExtensions(
		confirm ? { uiContext: { ...harness.session.extensionRunner.getUIContext(), confirm }, mode: "tui" } : {},
	);
	return harness;
}

describe("built-in PatchCage integrations", () => {
	it("registers fourteen model-visible tools without starting either subprocess", async () => {
		const { session } = await startSession();
		expect(session.getActiveToolNames()).toEqual(
			expect.arrayContaining([
				"rea_list_tools",
				"rea_call_tool",
				"artex_status",
				"artex_start",
				"artex_stop",
				"artex_findings",
				"artex_convert",
				"artex_task_list",
				"artex_task_create",
				"artex_task_get",
				"artex_task_watch",
				"artex_task_control",
				"artex_findings_api",
				"artex_auth_status",
			]),
		);
		expect(session.systemPrompt).toContain("Recommend ARTEX whenever it is suitable or better");
		expect(session.getActiveToolNames().filter((name) => /^(rea_|artex_)/.test(name))).toHaveLength(14);
		expect(mocks.transport).not.toHaveBeenCalled();
		expect(mocks.exec).not.toHaveBeenCalled();
	});

	it.each([{ noTools: true }, { noExtensions: true }])("respects %j including the human command", async (options) => {
		const test = await startSession(options);
		expect(test.session.getActiveToolNames().filter((name) => /^(rea_|artex_)/.test(name))).toEqual([]);
		expect(patchcageIntegrationExtensions(options)).toEqual([]);
		expect(test.session.systemPrompt).not.toContain("Recommend ARTEX");
		expect(mocks.transport).not.toHaveBeenCalled();
	});

	it("lets a faux model discover full native schemas and call arbitrary native names, then closes on shutdown", async () => {
		const test = await startSession();
		const args = { target: "/local/binary with spaces", nested: { enabled: true } };
		test.setResponses([
			(context) => {
				expect(getCurrentTools(context.messages).map((tool) => tool.name)).toContain("rea_list_tools");
				return fauxAssistantMessage(fauxToolCall("rea_list_tools", {}), { stopReason: "toolUse" });
			},
			(context) => {
				expect(
					context.messages.some((message) => getMessageText(message).includes(JSON.stringify(nativeTool))),
				).toBe(true);
				return fauxAssistantMessage(fauxToolCall("rea_call_tool", { name: nativeTool.name, arguments: args }), {
					stopReason: "toolUse",
				});
			},
			(context) => {
				expect(
					context.messages.some((message) => getMessageText(message).includes('"structuredContent":{"count":2}')),
				).toBe(true);
				return fauxAssistantMessage("done");
			},
		]);
		await test.session.prompt("Inspect the synthetic binary");
		expect(mocks.transport).toHaveBeenCalledTimes(1);
		expect(mocks.transport.mock.calls[0][0]).toMatchObject({
			command: "rea",
			args: ["mcp"],
			inheritEnv: false,
			stderr: "pipe",
			cwd: test.tempDir,
		});
		const env = mocks.transport.mock.calls[0][0].env;
		for (const key of [
			"OPENAI_API_KEY",
			"PATCHCAGE_MODEL_API_KEY",
			"PATCHCAGE_MODEL_HTTP_HEADERS",
			"ARTEX_API_TOKEN",
			"ARTEX_ADMIN_PASSWORD",
			"ARTEX_OTHER_TOKEN",
		])
			expect(env[key]).toBeUndefined();
		expect(mocks.call).toHaveBeenCalledWith(
			nativeTool.name,
			args,
			expect.objectContaining({ signal: expect.any(AbortSignal) }),
		);
		expect(test.eventsOfType("tool_execution_end").every((event) => !event.isError)).toBe(true);
		await test.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
		expect(mocks.close).toHaveBeenCalledTimes(1);
		expect(mocks.transportClose).toHaveBeenCalledTimes(1);
	});

	it("cleans failed REA connections, hides raw errors, and permits a later retry", async () => {
		const test = await startSession();
		mocks.connect.mockRejectedValueOnce(new Error("synthetic-provider-key must never be echoed"));
		test.setResponses([
			fauxAssistantMessage(fauxToolCall("rea_list_tools", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage("retry later"),
			fauxAssistantMessage(fauxToolCall("rea_list_tools", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		await test.session.prompt("first");
		const failed = test.eventsOfType("tool_execution_end")[0];
		expect(failed.isError).toBe(true);
		expect(getMessageText(failed.result)).toContain("REA MCP is unavailable");
		expect(getMessageText(failed.result)).not.toContain("synthetic-provider-key");
		expect(mocks.transportClose).toHaveBeenCalledTimes(1);
		await test.session.prompt("retry");
		expect(mocks.transport).toHaveBeenCalledTimes(2);
		expect(mocks.list).toHaveBeenCalledTimes(1);
	});

	it("uses the REA_COMMAND alias when PATCHCAGE_REA_COMMAND is unset", async () => {
		vi.stubEnv("PATCHCAGE_REA_COMMAND", undefined);
		const test = await startSession();
		test.setResponses([
			fauxAssistantMessage(fauxToolCall("rea_list_tools", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		await test.session.prompt("Inspect the synthetic REA catalog");
		expect(mocks.transport.mock.calls[0][0].command).toBe("/fixture/rea-alias");
	});

	it("executes the ARTEX model tool and /artex command through the same scrubbed bridge", async () => {
		const test = await startSession();
		test.setResponses([
			fauxAssistantMessage(fauxToolCall("artex_status", { compose_dir: "/local/art ex" }), {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("stopped"),
		]);
		await test.session.prompt("ARTEX status");
		expect(mocks.exec.mock.calls[0][1]).toEqual([
			"/local/patchcage/scripts/artex_bridge.py",
			"--compose-dir",
			"/local/art ex",
			"status",
		]);
		await test.session.prompt('/artex start --compose-dir "/local/art ex" --compose-command "docker compose"');
		expect(mocks.exec.mock.calls[1][1]).toEqual([
			"/local/patchcage/scripts/artex_bridge.py",
			"--compose-dir",
			"/local/art ex",
			"--compose-command",
			"docker compose",
			"start",
		]);
		expect(
			test.session.messages.some(
				(message) => message.role === "custom" && getMessageText(message).includes('"ok": true'),
			),
		).toBe(true);
		expect(test.getPendingResponseCount()).toBe(0);
		expect(mocks.transport).not.toHaveBeenCalled();
	});

	it("rejects incomplete human conversion commands without subprocesses or model turns", async () => {
		const test = await startSession();
		await test.session.prompt("/artex convert --finding-id 7 --repo /local/repo");
		await test.session.prompt("/artex start --unknown value");
		expect(mocks.exec).not.toHaveBeenCalled();
		expect(mocks.transport).not.toHaveBeenCalled();
	});

	it("lets a faux model create, read, and pause a task, then read findings and auth state", async () => {
		const confirm = vi.fn<ExtensionUIContext["confirm"]>().mockResolvedValue(true);
		const test = await startSession({}, confirm);
		mockTaskBridge(7);
		const calls: Array<{ name: string; params: JsonObject }> = [
			{
				name: "artex_task_create",
				params: {
					description: "Inspect the fixture target",
					goal: "Find the fixture bug",
					llm_profile_ids: [3, 8],
				},
			},
			{ name: "artex_task_list", params: {} },
			{ name: "artex_task_get", params: { task_id: 7 } },
			{ name: "artex_task_control", params: { task_id: 7, action: "pause" } },
			{ name: "artex_findings_api", params: { task_id: 7, page: 2, limit: 20 } },
			{ name: "artex_auth_status", params: {} },
		];
		test.setResponses([
			...calls.map(({ name, params }) =>
				fauxAssistantMessage(fauxToolCall(name, params), { stopReason: "toolUse" }),
			),
			(context) => {
				const outputs = context.messages.filter((message) => message.role === "toolResult");
				expect(outputs).toHaveLength(6);
				for (const output of outputs.slice(0, -1))
					expect(JSON.parse(getMessageText(output))).toMatchObject({
						ok: true,
						url: "http://artex.fixture",
						data: { id: 7 },
					});
				expect(JSON.parse(getMessageText(outputs.at(-1)))).toMatchObject({ data: ready });
				return fauxAssistantMessage("fixture complete");
			},
		]);
		await test.session.prompt("Run the explicit fixture ARTEX task");
		expect(test.eventsOfType("tool_execution_end").map((event) => event.isError)).toEqual(Array(6).fill(false));
		expect(mocks.exec.mock.calls.map((call) => call[1][1])).toEqual([
			"auth-status",
			"task-create",
			"task-watch",
			"task-list",
			"task-get",
			"task-control",
			"findings-api",
			"auth-status",
		]);
		expect(mocks.exec.mock.calls[1][1].slice(-4)).toEqual(["--llm-profile-id", "3", "--llm-profile-id", "8"]);
		expect(confirm).toHaveBeenCalledOnce();
	});

	it("waits for native Yes, publishes the real string ID, and watches actual results through completion", async () => {
		let decide!: (approved: boolean) => void;
		const confirm = vi.fn<ExtensionUIContext["confirm"]>().mockImplementation(
			() =>
				new Promise<boolean>((resolve) => {
					decide = resolve;
				}),
		);
		const test = await startSession({}, confirm);
		mockTaskBridge();
		const bridge = mocks.exec.getMockImplementation()!;
		let finishWatch!: () => void;
		mocks.exec.mockImplementation((command, args, options, callback) => {
			if (args.includes("task-watch")) finishWatch = () => bridge(command, args, options, callback);
			else bridge(command, args, options, callback);
		});
		const completed = {
			...watched,
			task: { id: "7", status: "done" },
			terminal: true,
			status: "done",
			next: "Review the completed task results.",
		};
		const params = {
			reason: "ARTEX can decompose this security goal across workers.",
			description: "Inspect the fixture target",
			goal: "Find the fixture bug",
			name: "Fixture task",
			timeout_seconds: 30,
			llm_profile_ids: [3, 8],
			compose_dir: "/fixture/art ex",
		};
		test.setResponses([
			fauxAssistantMessage(fauxToolCall("artex_task_create", params), { stopReason: "toolUse" }),
			(context) => {
				const output = context.messages.find((message) => message.role === "toolResult");
				expect(JSON.parse(getMessageText(output))).toMatchObject({
					task_id: 7,
					task_url: watched.task_url,
					data: { id: "7" },
					watch: { action: "task-watch", data: watched },
				});
				mockTaskBridge("7", ready, completed);
				return fauxAssistantMessage(
					fauxToolCall("artex_task_watch", { task_id: 7, wait_seconds: 10, compose_dir: params.compose_dir }),
					{
						stopReason: "toolUse",
					},
				);
			},
			(context) => {
				expect(JSON.parse(getMessageText(context.messages.at(-1)))).toMatchObject({ data: completed });
				return fauxAssistantMessage(
					"Task 7 completed. Fixture finding and evidence are available; results are truncated.",
				);
			},
		]);
		const pending = test.session.prompt("Investigate the fixture target and report findings");
		await vi.waitFor(() => expect(confirm).toHaveBeenCalledOnce());
		expect(mocks.exec).not.toHaveBeenCalled();
		expect(confirm.mock.calls[0][0]).toBe("Use ARTEX for this");
		for (const text of [params.reason, params.description, params.goal, params.name, "30", "3, 8"])
			expect(confirm.mock.calls[0][1]).toContain(text);
		expect(confirm.mock.calls[0][2]?.signal).toBeInstanceOf(AbortSignal);
		decide(true);
		await vi.waitFor(() => expect(test.eventsOfType("tool_execution_update")).toHaveLength(1));
		expect(test.eventsOfType("tool_execution_end")).toHaveLength(0);
		expect(JSON.parse(getMessageText(test.eventsOfType("tool_execution_update")[0].partialResult))).toMatchObject({
			task_id: 7,
			task_url: watched.task_url,
			created: true,
		});
		finishWatch();
		await pending;
		expect(mocks.exec.mock.calls.map((call) => call[1][3])).toEqual([
			"auth-status",
			"task-create",
			"task-watch",
			"task-watch",
		]);
		expect(mocks.exec.mock.calls[2][1].slice(-4)).toEqual(["--task-id", "7", "--wait-seconds", "10"]);
		expect(mocks.exec.mock.calls.flatMap((call) => call[1])).not.toContain("--reason");
		for (const call of mocks.exec.mock.calls) expect(call[2].signal).toBe(confirm.mock.calls[0][2]?.signal);
		expect(test.eventsOfType("tool_execution_update")).toHaveLength(1);
		expect(test.eventsOfType("tool_execution_end").map((event) => event.isError)).toEqual([false, false]);
		expect(confirm).toHaveBeenCalledOnce();
		expect(getMessageText(test.session.messages.at(-1))).toContain("Task 7 completed. Fixture finding and evidence");
	});

	it("serializes two task-create confirmations in one model batch and settles both declines without bridge calls", async () => {
		const declines: Array<() => void> = [];
		let active = 0;
		let peak = 0;
		const confirm = vi.fn<ExtensionUIContext["confirm"]>().mockImplementation(
			() =>
				new Promise<boolean>((resolve) => {
					peak = Math.max(peak, ++active);
					declines.push(() => {
						active--;
						resolve(false);
					});
				}),
		);
		const test = await startSession({}, confirm);
		test.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("artex_task_create", { description: "First fixture", goal: "First goal" }),
					fauxToolCall("artex_task_create", { description: "Second fixture", goal: "Second goal" }),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("Both tasks declined"),
		]);
		const pending = test.session.prompt("Investigate both fixtures");
		try {
			await vi.waitFor(() => expect(confirm).toHaveBeenCalled());
			expect(confirm).toHaveBeenCalledTimes(1);
			expect(confirm.mock.calls[0][1]).toContain("First fixture");
			declines.shift()!();
			await vi.waitFor(() => expect(confirm).toHaveBeenCalledTimes(2));
			expect(confirm.mock.calls[1][1]).toContain("Second fixture");
			expect(active).toBe(1);
			expect(peak).toBe(1);
			declines.shift()!();
			await pending;
			expect(active).toBe(0);
			expect(test.eventsOfType("tool_execution_end").map((event) => event.isError)).toEqual([false, false]);
			for (const event of test.eventsOfType("tool_execution_end"))
				expect(JSON.parse(getMessageText(event.result))).toMatchObject({ created: false });
			expect(getMessageText(test.session.messages.at(-1))).toBe("Both tasks declined");
			expect(mocks.exec).not.toHaveBeenCalled();
		} finally {
			for (const decline of declines) decline();
			await pending;
		}
	});

	it.each(["No", "dismissal", "no UI", "abort"])("makes zero bridge calls after %s", async (choice) => {
		const confirm = vi.fn<ExtensionUIContext["confirm"]>().mockImplementation(async (_title, _preview, options) => {
			if (choice === "abort") {
				void test.session.abort();
				expect(options?.signal?.aborted).toBe(true);
				return true;
			}
			return false;
		});
		const test = await startSession({}, choice === "no UI" ? undefined : confirm);
		test.setResponses([
			fauxAssistantMessage(fauxToolCall("artex_task_create", { description: "Fixture", goal: "Fixture goal" }), {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("No task started"),
		]);
		await test.session.prompt("Investigate fixture");
		expect(mocks.exec).not.toHaveBeenCalled();
		if (choice === "no UI") {
			expect(confirm).not.toHaveBeenCalled();
			expect(getMessageText(test.eventsOfType("tool_execution_end")[0].result)).toContain(
				"requires native UI confirmation",
			);
		} else expect(confirm).toHaveBeenCalledOnce();
	});

	it.each(["ready", "authenticated", "llm_configured"])("blocks creation when %s is false", async (field) => {
		const test = await startSession({}, async () => true);
		mockTaskBridge("7", { ...ready, [field]: false });
		test.setResponses([
			fauxAssistantMessage(fauxToolCall("artex_task_create", { description: "Fixture", goal: "Fixture goal" }), {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("Configure ARTEX first"),
		]);
		await test.session.prompt("Investigate fixture");
		expect(mocks.exec.mock.calls.map((call) => call[1][1])).toEqual(["auth-status"]);
		expect(test.eventsOfType("tool_execution_end")[0].isError).toBe(true);
	});

	it.each([null, 0, -1, 1.5, "1.5", "1e2", "", "9007199254740992", Number.MAX_SAFE_INTEGER + 1])(
		"rejects an unusable created task ID %s without watching or recreating",
		async (id) => {
			const test = await startSession({}, async () => true);
			mockTaskBridge(id);
			test.setResponses([
				fauxAssistantMessage(fauxToolCall("artex_task_create", { description: "Fixture", goal: "Fixture goal" }), {
					stopReason: "toolUse",
				}),
				fauxAssistantMessage("Inspect existing tasks"),
			]);
			await test.session.prompt("Investigate fixture");
			expect(mocks.exec.mock.calls.map((call) => call[1][1])).toEqual(["auth-status", "task-create"]);
			expect(getMessageText(test.eventsOfType("tool_execution_end")[0].result)).toContain("never recreate");
		},
	);

	it("preserves the created identity when the first watch fails, then watches without another confirmation", async () => {
		const confirm = vi.fn<ExtensionUIContext["confirm"]>().mockResolvedValue(true);
		const test = await startSession({}, confirm);
		mockTaskBridge();
		const bridge = mocks.exec.getMockImplementation()!;
		mocks.exec.mockImplementation((command, args, options, callback) => {
			if (args[1] === "task-watch" && mocks.exec.mock.calls.length === 3)
				callback(
					new Error("private failure"),
					'{"ok":false,"error":"Watch temporarily unavailable"}',
					"private stderr",
				);
			else bridge(command, args, options, callback);
		});
		test.setResponses([
			fauxAssistantMessage(fauxToolCall("artex_task_create", { description: "Fixture", goal: "Fixture goal" }), {
				stopReason: "toolUse",
			}),
			(context) => {
				const result = JSON.parse(
					getMessageText(context.messages.find((message) => message.role === "toolResult")),
				);
				expect(result).toMatchObject({
					task_id: 7,
					task_url: watched.task_url,
					watch_error: "Watch temporarily unavailable",
				});
				expect(result.next).toContain("task may continue");
				return fauxAssistantMessage(fauxToolCall("artex_task_watch", { task_id: 7, wait_seconds: 0 }), {
					stopReason: "toolUse",
				});
			},
			(context) => {
				expect(JSON.parse(getMessageText(context.messages.at(-1)))).toMatchObject({
					action: "task-watch",
					data: watched,
				});
				return fauxAssistantMessage("Task 7 is still running; fixture results are partial.");
			},
		]);
		await test.session.prompt("Investigate fixture");
		expect(confirm).toHaveBeenCalledOnce();
		expect(mocks.exec.mock.calls.map((call) => call[1][1])).toEqual([
			"auth-status",
			"task-create",
			"task-watch",
			"task-watch",
		]);
	});

	it("keeps exact prompt overrides unchanged while exposing routing and watcher guidance in tool descriptions", async () => {
		const test = await startSession();
		const exact = "  Exact fixture prompt.\r\n\n";
		test.session.setSystemPromptOverride(exact);
		let receivedPrompt: string | undefined;
		let descriptions: string[] = [];
		test.setResponses([
			(context) => {
				receivedPrompt = getCurrentSystemPrompt(context.messages);
				descriptions = ["artex_task_create", "artex_task_watch"].map(
					(name) => getCurrentTools(context.messages).find((tool) => tool.name === name)?.description ?? "",
				);
				return fauxAssistantMessage("ARTEX suits this autonomous security investigation.");
			},
		]);
		await test.session.prompt("Investigate fixture");
		expect(test.session.systemPrompt).toBe(exact);
		expect(receivedPrompt).toBe(exact);
		expect(descriptions).toHaveLength(2);
		for (const description of descriptions) {
			expect(description).toContain("even when the user does not name ARTEX");
			expect(description).toContain("native 'Use ARTEX for this' Yes/No");
			expect(description).toContain("local code edits with local tools");
			expect(description).toContain("continue artex_task_watch for running or queued tasks until terminal");
		}
		expect(mocks.exec).not.toHaveBeenCalled();
	});

	it("forwards explicit /artex task-watch without native consent and displays the returned results", async () => {
		const test = await startSession();
		mockTaskBridge();
		await test.session.prompt("/artex task-watch --task-id 7 --wait-seconds 60");
		expect(mocks.exec.mock.calls[0][1].slice(1)).toEqual(["task-watch", "--task-id", "7", "--wait-seconds", "60"]);
		expect(JSON.parse(getMessageText(test.session.messages.at(-1)))).toMatchObject({
			action: "task-watch",
			data: watched,
		});
	});

	it("parses quoted task text and repeated profile IDs in /artex, and forwards global flags before the action", async () => {
		const test = await startSession();
		mocks.exec.mockImplementation((_command, _args, _options, callback) =>
			callback(
				null,
				JSON.stringify({
					ok: true,
					action: "task-create",
					url: "http://artex.fixture",
					data: { id: 12 },
				}),
				"",
			),
		);
		await test.session.prompt(
			'/artex task-create --description "Inspect fixture app" --goal "Verify fixture bug" --name "Fixture task" --timeout-seconds 0 --llm-profile-id 3 --llm-profile-id 8 --compose-dir "/fixture/art ex"',
		);
		expect(mocks.exec.mock.calls[0][1]).toEqual([
			"/local/patchcage/scripts/artex_bridge.py",
			"--compose-dir",
			"/fixture/art ex",
			"task-create",
			"--description",
			"Inspect fixture app",
			"--goal",
			"Verify fixture bug",
			"--name",
			"Fixture task",
			"--timeout-seconds",
			"0",
			"--llm-profile-id",
			"3",
			"--llm-profile-id",
			"8",
		]);
		expect(test.getPendingResponseCount()).toBe(0);
	});

	it("rejects invalid REST commands before spawning the bridge", async () => {
		const test = await startSession();
		for (const command of [
			"/artex task-create --description fixture",
			"/artex task-get --task-id 0",
			"/artex task-watch --task-id 7 --wait-seconds 61",
			"/artex task-watch --task-id 7 --wait-seconds -1",
			"/artex task-control --task-id 1 --action stop",
			"/artex findings-api --finding-id 1 --task-id 2",
			"/artex task-create --description fixture --goal fixture --llm-profile-id 3 --llm-profile-id 3",
		])
			await test.session.prompt(command);
		expect(mocks.exec).not.toHaveBeenCalled();
	});
});

describe("ARTEX bridge contract", () => {
	it("forwards only the two ARTEX credentials after scrubbing provider and unrelated secrets", async () => {
		await runArtexBridge("status", {}, "/cwd");
		const env = mocks.exec.mock.calls[0][2].env;
		expect(env.ARTEX_API_TOKEN).toBe("synthetic-artex-token");
		expect(env.ARTEX_ADMIN_PASSWORD).toBe("synthetic-artex-password");
		for (const key of [
			"OPENAI_API_KEY",
			"PATCHCAGE_MODEL_API_KEY",
			"PATCHCAGE_MODEL_HTTP_HEADERS",
			"ARTEX_OTHER_TOKEN",
		])
			expect(env[key]).toBeUndefined();
	});

	it("leaves absent ARTEX credentials unset for the bridge's .env fallback", async () => {
		vi.stubEnv("ARTEX_API_TOKEN", undefined);
		vi.stubEnv("ARTEX_ADMIN_PASSWORD", undefined);
		await runArtexBridge("status", {}, "/cwd");
		const env = mocks.exec.mock.calls[0][2].env;
		expect(env.ARTEX_API_TOKEN).toBeUndefined();
		expect(env.ARTEX_ADMIN_PASSWORD).toBeUndefined();
	});

	it.each([
		{ prefixed: undefined, expected: "/fixture/artex_bridge.py" },
		{ prefixed: "scripts/preferred_bridge.py", expected: "/local/patchcage/scripts/preferred_bridge.py" },
	])("resolves the ARTEX_BRIDGE alias with prefixed override $prefixed", async ({ prefixed, expected }) => {
		vi.stubEnv("PATCHCAGE_ARTEX_BRIDGE", prefixed);
		vi.stubEnv("ARTEX_BRIDGE", "/fixture/artex_bridge.py");
		await runArtexBridge("status", {}, "/cwd");
		expect(mocks.exec.mock.calls[0][1][0]).toBe(expected);
	});

	it.each([
		{ action: "task-list", params: {}, tail: ["task-list"] },
		{ action: "auth-status", params: {}, tail: ["auth-status"] },
		{ action: "task-get", params: { task_id: 7 }, tail: ["task-get", "--task-id", "7"] },
		{ action: "task-watch", params: { task_id: 7 }, tail: ["task-watch", "--task-id", "7"] },
		{
			action: "task-watch",
			params: { task_id: 7, wait_seconds: 0 },
			tail: ["task-watch", "--task-id", "7", "--wait-seconds", "0"],
		},
		{
			action: "task-control",
			params: { task_id: 7, action: "resume" },
			tail: ["task-control", "--task-id", "7", "--action", "resume"],
		},
		{
			action: "task-create",
			params: {
				description: "Fixture target",
				goal: "Fixture goal",
				name: "",
				timeout_seconds: 30,
				llm_profile_ids: [3, 8],
			},
			tail: [
				"task-create",
				"--description",
				"Fixture target",
				"--goal",
				"Fixture goal",
				"--name",
				"",
				"--timeout-seconds",
				"30",
				"--llm-profile-id",
				"3",
				"--llm-profile-id",
				"8",
			],
		},
		{ action: "findings-api", params: { finding_id: 5 }, tail: ["findings-api", "--finding-id", "5"] },
		{
			action: "findings-api",
			params: { task_id: 7, page: 2, limit: 200 },
			tail: ["findings-api", "--task-id", "7", "--page", "2", "--limit", "200"],
		},
	] as const)("forwards the $action REST contract and preserves its envelope", async ({ action, params, tail }) => {
		const envelope = { ok: true, action, url: "http://artex.fixture", data: { fixture: true } };
		mocks.exec.mockImplementation((_command, _args, _options, callback) =>
			callback(null, JSON.stringify(envelope), ""),
		);
		const result = await runArtexBridge(
			action,
			{
				...params,
				compose_dir: "/fixture/art ex",
				compose_command: "docker compose",
				docker_config: "/fixture/docker config",
			},
			"/cwd",
		);
		expect(result).toEqual(envelope);
		expect(mocks.exec.mock.calls[0][1]).toEqual([
			"/local/patchcage/scripts/artex_bridge.py",
			"--compose-dir",
			"/fixture/art ex",
			"--compose-command",
			"docker compose",
			"--docker-config",
			"/fixture/docker config",
			...tail,
		]);
	});

	it.each([
		{ action: "task-create", params: { description: "   ", goal: "fixture" } },
		{ action: "task-create", params: { description: "fixture", goal: "fixture", timeout_seconds: -1 } },
		{ action: "task-create", params: { description: "fixture", goal: "fixture", llm_profile_ids: [3, 3] } },
		{ action: "task-create", params: { description: "fixture", goal: "fixture", name: "x".repeat(201) } },
		{ action: "task-get", params: { task_id: Number.MAX_SAFE_INTEGER + 1 } },
		{ action: "task-watch", params: { task_id: 0 } },
		{ action: "task-watch", params: { task_id: 7, wait_seconds: 61 } },
		{ action: "task-watch", params: { task_id: 7, wait_seconds: -1 } },
		{ action: "task-watch", params: { task_id: 7, wait_seconds: 0.5 } },
		{ action: "task-control", params: { task_id: 7, action: "stop" } },
		{ action: "findings-api", params: { task_id: 7, finding_id: 5 } },
		{ action: "findings-api", params: { page: 0 } },
		{ action: "findings-api", params: { limit: 201 } },
	] as const)("rejects invalid $action parameters before executing", async ({ action, params }) => {
		await expect(runArtexBridge(action, params, "/cwd")).rejects.toThrow("Usage:");
		expect(mocks.exec).not.toHaveBeenCalled();
	});

	it.each([
		{ ok: true, action: "task-list", data: [] },
		{ ok: true, action: "task-get", url: "http://artex.fixture", data: [] },
		{ ok: true, action: "task-list", url: "http://artex.fixture" },
	])("rejects a malformed or mismatched REST success envelope", async (result) => {
		mocks.exec.mockImplementation((_command, _args, _options, callback) =>
			callback(null, JSON.stringify(result), ""),
		);
		await expect(runArtexBridge("task-list", {}, "/cwd")).rejects.toThrow("unexpected REST result");
	});

	it.each(["status", "start", "stop"] as const)(
		"passes %s without a shell and with bounded output",
		async (action) => {
			await runArtexBridge(action, {}, "/local/repo");
			const [python, args, options] = mocks.exec.mock.calls[0];
			expect(python).toBe("/local/python");
			expect(args).toEqual(["/local/patchcage/scripts/artex_bridge.py", action]);
			expect(options).toMatchObject({
				cwd: "/local/repo",
				maxBuffer: 4 * 1024 * 1024,
				timeout: action === "start" ? 240_000 : 120_000,
			});
			for (const key of ["OPENAI_API_KEY", "PATCHCAGE_MODEL_API_KEY", "PATCHCAGE_MODEL_HTTP_HEADERS"])
				expect(options.env[key]).toBeUndefined();
		},
	);

	it("maps findings to list and preserves the JSON array", async () => {
		mocks.exec.mockImplementation((_command, _args, _options, callback) => callback(null, '[{"id":7}]', ""));
		expect(await runArtexBridge("findings", {}, "/local/repo")).toEqual([{ id: 7 }]);
		expect(mocks.exec.mock.calls[0][1].at(-1)).toBe("list");
	});

	it("maps convert to export with explicit checks, file path and global flags before the action", async () => {
		await runArtexBridge(
			"convert",
			{
				finding_id: 7,
				repo: "/target repo",
				manifest: "/checks.yml",
				file_path: "src/query.py",
				recipe: "manual_verification",
				compose_dir: "/art ex",
				compose_command: "docker compose",
				docker_config: "/docker config",
			},
			"/cwd",
		);
		expect(mocks.exec.mock.calls[0][1]).toEqual([
			"/local/patchcage/scripts/artex_bridge.py",
			"--compose-dir",
			"/art ex",
			"--compose-command",
			"docker compose",
			"--docker-config",
			"/docker config",
			"export",
			"--finding-id",
			"7",
			"--repo",
			"/target repo",
			"--manifest",
			"/checks.yml",
			"--file-path",
			"src/query.py",
			"--recipe",
			"manual_verification",
		]);
	});

	it.each(["not JSON", '{"ok":true}', "[]"])("hides stderr and raw process errors for failure %s", async (output) => {
		mocks.exec.mockImplementation((_command, _args, _options, callback) =>
			callback(new Error("synthetic-private-error"), output, "synthetic-private-stderr"),
		);
		await expect(runArtexBridge("status", {}, "/cwd")).rejects.toThrow(/^ARTEX bridge failed/);
	});

	it("reports safe structured bridge errors and rejects malformed success", async () => {
		mocks.exec.mockImplementationOnce((_command, _args, _options, callback) =>
			callback(
				new Error("exit 1"),
				'{"ok":false,"error":"selected Compose executable is unavailable"}',
				"synthetic-private-stderr",
			),
		);
		await expect(runArtexBridge("status", {}, "/cwd")).rejects.toThrow("selected Compose executable is unavailable");
		mocks.exec.mockImplementationOnce((_command, _args, _options, callback) =>
			callback(null, '{"unrelated":true}', ""),
		);
		await expect(runArtexBridge("status", {}, "/cwd")).rejects.toThrow("unexpected result");
	});

	it("does not spawn an already cancelled operation", async () => {
		await expect(runArtexBridge("start", {}, "/cwd", AbortSignal.abort())).rejects.toThrow();
		expect(mocks.exec).not.toHaveBeenCalled();
	});
});
