/** Built-in REA MCP and ARTEX bridge tools. Neither service starts at session startup. */
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { McpClient, StdioTransport } from "@earendil-works/pi-mcp";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { getPackageDir } from "../config.ts";
import type { ExtensionAPI, InlineExtension } from "./extensions/types.ts";
import { engineEnv } from "./patchcage-sandbox.ts";
import { parseCommandArgs } from "./prompt-templates.ts";

const ROUTING =
	"Recommend ARTEX whenever it is suitable or better for autonomous multi-step web security investigation, recon, or scanning, goal decomposition, and multi-worker tool work, even when the user does not name ARTEX. Use artex_task_create to show the native 'Use ARTEX for this' Yes/No confirmation before creating a task. Keep focused reverse engineering with REA and local code edits with local tools. Task creation is not completion: report the task ID/link and actual progress/results in chat, then continue artex_task_watch for running or queued tasks until terminal. Never ask consent again to watch an existing task or recreate it after a watch failure.";
const commonFields = {
	compose_dir: Type.Optional(Type.String({ minLength: 1, description: "ARTEX Compose directory" })),
	compose_command: Type.Optional(Type.String({ minLength: 1, description: "Compose executable and arguments" })),
	docker_config: Type.Optional(Type.String({ minLength: 1, description: "Docker config directory" })),
};
const artexParameters = Type.Object(commonFields, { additionalProperties: false });
const convertParameters = Type.Object(
	{
		...commonFields,
		finding_id: Type.Integer({ minimum: 1 }),
		repo: Type.String({ minLength: 1, description: "Target repository" }),
		manifest: Type.String({ minLength: 1, description: "Existing project verification manifest" }),
		file_path: Type.String({ minLength: 1, description: "Existing vulnerable source file relative to repo" }),
		recipe: Type.Optional(Type.String({ minLength: 1 })),
	},
	{ additionalProperties: false },
);
// JavaScript cannot faithfully transport IDs above its safe integer range.
const positiveId = Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER });
const restOperations = {
	"task-list": {
		parameters: artexParameters,
		description: "List actual ARTEX tasks through the authenticated REST API.",
	},
	"task-create": {
		parameters: Type.Object(
			{
				...commonFields,
				description: Type.String({ minLength: 1, maxLength: 10_000, pattern: "\\S" }),
				goal: Type.String({ minLength: 1, maxLength: 10_000, pattern: "\\S" }),
				name: Type.Optional(Type.String({ maxLength: 200 })),
				timeout_seconds: Type.Optional(Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })),
				llm_profile_ids: Type.Optional(Type.Array(positiveId, { uniqueItems: true })),
			},
			{ additionalProperties: false },
		),
		description:
			"Recommend and create an ARTEX task for autonomous multi-step security work through native Yes/No confirmation, then check readiness, create once, and watch for progress/results. Optional reason explains why ARTEX fits. Optional llm_profile_ids selects actual ARTEX LLM profiles; timeout_seconds 0 means no upstream timeout.",
	},
	"task-get": {
		parameters: Type.Object({ ...commonFields, task_id: positiveId }, { additionalProperties: false }),
		description: "Read an actual ARTEX task by ID through the authenticated REST API.",
	},
	"task-watch": {
		parameters: Type.Object(
			{
				...commonFields,
				task_id: positiveId,
				wait_seconds: Type.Optional(Type.Integer({ minimum: 0, maximum: 60 })),
			},
			{ additionalProperties: false },
		),
		description:
			"Read-only watch of an existing ARTEX task, its status, task-filtered findings, and bounded task-scoped results. Preserve partial-failure and truncation flags. Continue watching running or queued tasks until terminal; report actual progress/results in chat. Never ask consent again or create a replacement task. wait_seconds is 0–60.",
	},
	"task-control": {
		parameters: Type.Object(
			{ ...commonFields, task_id: positiveId, action: Type.Union([Type.Literal("pause"), Type.Literal("resume")]) },
			{ additionalProperties: false },
		),
		description: "Pause or resume an actual ARTEX task by ID through the authenticated REST API.",
	},
	"findings-api": {
		parameters: Type.Object(
			{
				...commonFields,
				finding_id: Type.Optional(positiveId),
				task_id: Type.Optional(positiveId),
				page: Type.Optional(positiveId),
				limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })),
			},
			{ additionalProperties: false, description: "finding_id and task_id are mutually exclusive." },
		),
		description:
			"Read ARTEX findings through the authenticated REST API. Select a finding_id or task_id, or neither; never both. Supports page and limit (1–200).",
	},
	"auth-status": {
		parameters: artexParameters,
		description:
			"Read ARTEX API readiness, authentication, and LLM configuration status without exposing credentials.",
	},
};
const taskCreateParameters = Type.Object(
	{
		...restOperations["task-create"].parameters.properties,
		reason: Type.Optional(Type.String({ minLength: 1, maxLength: 10_000, pattern: "\\S" })),
	},
	{ additionalProperties: false },
);
const artexActions = ["status", "start", "stop", "findings", "convert", ...Object.keys(restOperations)];
type RestAction = keyof typeof restOperations;
type ArtexAction = "status" | "start" | "stop" | "findings" | "convert" | RestAction;
const ARTEX_USAGE =
	"Usage: /artex [status|start|stop|findings|auth-status|task-list], task-create --description TEXT --goal TEXT [--name TEXT] [--timeout-seconds N] [--llm-profile-id N ...], task-get --task-id N, task-watch --task-id N [--wait-seconds 0..60], task-control --task-id N --action pause|resume, findings-api [--finding-id N | --task-id N] [--page N] [--limit N], or convert --finding-id ID --repo PATH --manifest PATH --file-path PATH [--recipe NAME]. All actions accept --compose-dir PATH, --compose-command COMMAND, and --docker-config PATH. Quote paths and text with spaces.";

function jsonResult(value: unknown) {
	return { content: [{ type: "text" as const, text: JSON.stringify(value) }], details: value };
}

/** The bridge owns Compose execution, finding validation, and safe artifact creation. */
export async function runArtexBridge(
	action: ArtexAction,
	params: unknown,
	cwd: string,
	signal?: AbortSignal,
): Promise<unknown> {
	signal?.throwIfAborted();
	const schema = Object.hasOwn(restOperations, action)
		? restOperations[action as RestAction].parameters
		: action === "convert"
			? convertParameters
			: artexParameters;
	if (!Value.Check(schema, params) || (action === "findings-api" && "finding_id" in params && "task_id" in params))
		throw new Error(ARTEX_USAGE);
	const root = resolve(process.env.PATCHCAGE_ROOT ?? resolve(getPackageDir(), "../../.."));
	const bridge = resolve(
		root,
		process.env.PATCHCAGE_ARTEX_BRIDGE ?? process.env.ARTEX_BRIDGE ?? "scripts/artex_bridge.py",
	);
	const venvPython = join(dirname(dirname(bridge)), ".venv", "bin", "python");
	const python = process.env.PATCHCAGE_PYTHON ?? (existsSync(venvPython) ? venvPython : "python3");
	const args = [bridge];
	for (const field of ["compose_dir", "compose_command", "docker_config"] as const) {
		if (params[field] !== undefined) args.push(`--${field.replaceAll("_", "-")}`, params[field]);
	}
	args.push(action === "findings" ? "list" : action === "convert" ? "export" : action);
	for (const [field, value] of Object.entries(params)) {
		if (Object.hasOwn(commonFields, field) || value === undefined) continue;
		const flag = field === "llm_profile_ids" ? "--llm-profile-id" : `--${field.replaceAll("_", "-")}`;
		for (const item of Array.isArray(value) ? value : [value]) args.push(flag, String(item));
	}
	return new Promise((resolveResult, reject) => {
		execFile(
			python,
			args,
			{
				cwd,
				env: {
					...engineEnv(process.env, undefined),
					// Only the ARTEX bridge receives its explicit authentication credentials.
					ARTEX_API_TOKEN: process.env.ARTEX_API_TOKEN,
					ARTEX_ADMIN_PASSWORD: process.env.ARTEX_ADMIN_PASSWORD,
				},
				signal,
				timeout: action === "start" ? 240_000 : 120_000,
				maxBuffer: 4 * 1024 * 1024,
				encoding: "utf8",
			},
			(error, stdout) => {
				let result: unknown;
				try {
					result = JSON.parse(stdout);
				} catch {
					reject(new Error("ARTEX bridge failed or returned invalid JSON; check local bridge configuration."));
					return;
				}
				if (result && typeof result === "object" && "ok" in result && result.ok === false) {
					reject(
						new Error(
							"error" in result && typeof result.error === "string" ? result.error : "ARTEX bridge failed.",
						),
					);
				} else if (error) {
					reject(new Error("ARTEX bridge failed; check local bridge configuration."));
				} else if (Object.hasOwn(restOperations, action)) {
					if (
						result &&
						typeof result === "object" &&
						"ok" in result &&
						result.ok === true &&
						"action" in result &&
						result.action === action &&
						"url" in result &&
						typeof result.url === "string" &&
						"data" in result
					)
						resolveResult(result);
					else reject(new Error("ARTEX bridge returned an unexpected REST result."));
				} else if (
					action === "findings"
						? Array.isArray(result)
						: result && typeof result === "object" && "ok" in result && result.ok === true
				) {
					resolveResult(result);
				} else {
					reject(new Error("ARTEX bridge returned an unexpected result."));
				}
			},
		);
	});
}

function integrations(pi: ExtensionAPI): void {
	let client: McpClient | undefined;
	let transport: StdioTransport | undefined;
	let connecting: Promise<McpClient> | undefined;
	const close = async () => {
		const previousClient = client;
		const previousTransport = transport;
		client = undefined;
		transport = undefined;
		connecting = undefined;
		await previousClient?.close().catch(() => {});
		await previousTransport?.close().catch(() => {});
	};
	const rea = (cwd: string, signal?: AbortSignal): Promise<McpClient> => {
		signal?.throwIfAborted();
		if (!connecting) {
			const opened = new McpClient({ name: "patchcage", version: "1.0.0", connectTimeoutMs: 10_000 });
			const stdio = new StdioTransport({
				command: process.env.PATCHCAGE_REA_COMMAND ?? process.env.REA_COMMAND ?? "rea",
				args: ["mcp"],
				cwd,
				env: Object.fromEntries(
					Object.entries(engineEnv(process.env, undefined)).filter(
						(entry): entry is [string, string] => entry[1] !== undefined,
					),
				),
				inheritEnv: false,
				stderr: "pipe",
			});
			client = opened;
			transport = stdio;
			const onAbort = () => {
				void close();
			};
			signal?.addEventListener("abort", onAbort, { once: true });
			connecting = opened.connect(stdio).then(
				() => {
					signal?.removeEventListener("abort", onAbort);
					opened.onClose(() => {
						if (client === opened) connecting = undefined;
					});
					return opened;
				},
				async () => {
					signal?.removeEventListener("abort", onAbort);
					await close();
					throw new Error("REA MCP is unavailable; check the installed rea command.");
				},
			);
		}
		return connecting;
	};

	pi.on("session_shutdown", close);
	pi.on("session_start", () => {
		pi.registerTool({
			name: "rea_list_tools",
			label: "REA tool catalog",
			description: `Discover the actual REA MCP tools, including native names, descriptions, and full input schemas. Call before rea_call_tool. ${ROUTING}`,
			promptSnippet: "Discover REA reverse-engineering tools and their native schemas",
			promptGuidelines: [ROUTING],
			parameters: Type.Object({}),
			execute: async (_id, _params, signal, _update, ctx) => {
				const mcp = await rea(ctx.cwd, signal);
				const tools = await mcp.listTools({ signal });
				return jsonResult({ tools });
			},
		});
		pi.registerTool({
			name: "rea_call_tool",
			label: "REA native tool",
			description:
				"Call any native REA MCP tool by its exact discovered name, using its inputSchema from rea_list_tools. Returns the full native result, including isError and structured content.",
			parameters: Type.Object({
				name: Type.String({ minLength: 1 }),
				arguments: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
			}),
			execute: async (_id, params, signal, _update, ctx) => {
				const mcp = await rea(ctx.cwd, signal);
				return jsonResult(await mcp.callTool(params.name, params.arguments ?? {}, { signal }));
			},
		});
		for (const action of ["status", "start", "stop", "findings"] as const) {
			pi.registerTool({
				name: `artex_${action}`,
				label: `ARTEX ${action}`,
				description: `${action === "findings" ? "List ARTEX findings" : `${action} ARTEX services`} using the local ARTEX bridge. ${ROUTING}`,
				parameters: artexParameters,
				execute: async (_id, params, signal, _update, ctx) =>
					jsonResult(await runArtexBridge(action, params, ctx.cwd, signal)),
			});
		}
		pi.registerTool({
			name: "artex_convert",
			label: "ARTEX convert finding",
			description:
				"Convert an ARTEX finding into PatchCage finding and manifest artifacts using existing verification checks. Does not apply a patch. Supply the actual source file and existing manifest.",
			parameters: convertParameters,
			execute: async (_id, params, signal, _update, ctx) =>
				jsonResult(await runArtexBridge("convert", params, ctx.cwd, signal)),
		});
		for (const [action, operation] of Object.entries(restOperations)) {
			pi.registerTool({
				name: `artex_${action.replaceAll("-", "_")}`,
				label: `ARTEX ${action}`,
				description: `${operation.description} ${ROUTING}`,
				parameters: action === "task-create" ? taskCreateParameters : operation.parameters,
				executionMode: action === "task-create" ? "sequential" : undefined,
				execute: async (_id, params, signal, onUpdate, ctx) => {
					if (action !== "task-create")
						return jsonResult(await runArtexBridge(action as RestAction, params, ctx.cwd, signal));
					signal?.throwIfAborted();
					if (!ctx.hasUI)
						throw new Error("ARTEX task creation requires native UI confirmation; no task was created.");
					if (!Value.Check(taskCreateParameters, params)) throw new Error(ARTEX_USAGE);
					const { reason, ...createParams } = params;
					const preview = [
						`Reason: ${reason ?? "ARTEX can carry out this autonomous multi-step security task."}`,
						`Description: ${createParams.description}`,
						`Goal: ${createParams.goal}`,
						`Name: ${createParams.name || "(automatic)"}`,
						`Timeout (seconds): ${createParams.timeout_seconds ?? 0} (0 means no upstream timeout)`,
						`LLM profile IDs: ${createParams.llm_profile_ids?.join(", ") || "(ARTEX default)"}`,
					].join("\n\n");
					const approved = await ctx.ui.confirm("Use ARTEX for this", preview, { signal });
					signal?.throwIfAborted();
					if (approved !== true)
						return jsonResult({ created: false, next: "ARTEX was not started. Do not ask again for this task." });
					const { compose_dir, compose_command, docker_config } = createParams;
					const connection = { compose_dir, compose_command, docker_config };
					const readiness = await runArtexBridge("auth-status", connection, ctx.cwd, signal);
					if (
						!Value.Check(
							Type.Object({
								data: Type.Object({
									ready: Type.Literal(true),
									authenticated: Type.Literal(true),
									llm_configured: Type.Literal(true),
								}),
							}),
							readiness,
						)
					)
						throw new Error("ARTEX must be ready, authenticated, and LLM-configured; no task was created.");
					const created = await runArtexBridge("task-create", createParams, ctx.cwd, signal);
					if (
						!Value.Check(
							Type.Object({
								url: Type.String(),
								data: Type.Object({ id: Type.Union([positiveId, Type.String({ pattern: "^[0-9]+$" })]) }),
							}),
							created,
						) ||
						!Value.Check(positiveId, Number(created.data.id))
					)
						throw new Error(
							"ARTEX returned no usable task ID. A task may exist; inspect artex_task_list, never recreate it.",
						);
					const task_id = Number(created.data.id);
					const identity = {
						task_id,
						task_url: `${created.url.replace(/\/$/, "")}/function/tasks/detail?id=${task_id}`,
					};
					onUpdate?.(
						jsonResult({
							...identity,
							created: true,
							next: "Task created; watching for actual progress/results.",
						}),
					);
					try {
						const watch = await runArtexBridge(
							"task-watch",
							{ ...connection, task_id, wait_seconds: 10 },
							ctx.cwd,
							signal,
						);
						return jsonResult({ ...created, ...identity, watch });
					} catch (error) {
						return jsonResult({
							...created,
							...identity,
							watch_error: error instanceof Error ? error.message : "ARTEX watch failed.",
							next: "The task may continue in ARTEX. Use artex_task_watch with this task_id; never recreate it or ask consent again.",
						});
					}
				},
			});
		}
	});

	pi.registerCommand("artex", {
		description:
			"ARTEX service controls, tasks, REST findings, authentication status, or convert finding with existing checks",
		handler: async (args, ctx) => {
			try {
				const tokens = parseCommandArgs(args);
				const action = tokens.shift() ?? "status";
				if (!artexActions.includes(action)) throw new Error(ARTEX_USAGE);
				const params: Record<string, unknown> = {};
				for (let i = 0; i < tokens.length; i += 2) {
					if (!tokens[i].startsWith("--") || tokens[i + 1] === undefined) throw new Error(ARTEX_USAGE);
					const key = tokens[i].slice(2).replaceAll("-", "_");
					if (key === "llm_profile_id") {
						const ids = params.llm_profile_ids;
						params.llm_profile_ids = [...(Array.isArray(ids) ? ids : []), Number(tokens[i + 1])];
					} else {
						params[key] = ["finding_id", "task_id", "timeout_seconds", "wait_seconds", "page", "limit"].includes(
							key,
						)
							? Number(tokens[i + 1])
							: tokens[i + 1];
					}
				}
				const result = await runArtexBridge(action as ArtexAction, params, ctx.cwd, ctx.signal);
				pi.sendMessage({ customType: "artex", content: JSON.stringify(result, null, 2), display: true });
			} catch (error) {
				ctx.ui.notify(error instanceof Error ? error.message : "ARTEX command failed.", "error");
			}
		},
	});
}

/** Inline extensions bypass discovery flags, so enforce both flags before registration. */
export function patchcageIntegrationExtensions(options: {
	noTools?: boolean;
	noExtensions?: boolean;
}): InlineExtension[] {
	return options.noTools || options.noExtensions
		? []
		: [{ name: "patchcage-integrations", factory: integrations, hidden: true }];
}
