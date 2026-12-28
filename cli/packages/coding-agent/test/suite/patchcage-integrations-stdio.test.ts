import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { afterEach, expect, it, vi } from "vitest";
import { patchcageIntegrationExtensions } from "../../src/core/patchcage-integrations.ts";
import { createHarness, getMessageText, type Harness } from "./harness.ts";

let harness: Harness | undefined;
afterEach(async () => {
	if (harness) {
		await harness.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
		harness.cleanup();
		harness = undefined;
	}
	vi.unstubAllEnvs();
});

it("uses the installed MCP client over real stdio, aggregates schemas, forwards arguments, and terminates the child", async () => {
	harness = await createHarness({ extensionFactories: patchcageIntegrationExtensions({}) });
	const server = join(harness.tempDir, "synthetic-rea.mjs");
	// This harmless MCP fixture has no provider, binary-analysis, or Docker dependencies.
	writeFileSync(
		server,
		`#!${process.execPath}
import { createInterface } from "node:readline";
createInterface({ input: process.stdin }).on("line", (line) => {
  const request = JSON.parse(line);
  if (request.id === undefined) return;
  let result;
  if (request.method === "initialize") {
    result = { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "synthetic-rea", version: "1" } };
  } else if (request.method === "tools/list") {
    const name = request.params?.cursor ? "native_second_page" : "native_first_page";
    result = { tools: [{ name, description: "Fixture method", inputSchema: { type: "object", properties: { target: { type: "string" } }, required: ["target"] } }] };
    if (!request.params?.cursor) result.nextCursor = "second";
  } else if (request.method === "tools/call") {
    result = { content: [{ type: "text", text: JSON.stringify({ called: request.params, cliArgs: process.argv.slice(2), inheritedProviderKey: Boolean(process.env.OPENAI_API_KEY), inheritedArtexCredentials: Boolean(process.env.ARTEX_API_TOKEN || process.env.ARTEX_ADMIN_PASSWORD), pid: process.pid }) }] };
  } else {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: request.id, error: { code: -32601, message: "Unknown fixture method" } }) + "\\n");
    return;
  }
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: request.id, result }) + "\\n");
});
`,
	);
	chmodSync(server, 0o700);
	vi.stubEnv("PATCHCAGE_REA_COMMAND", server);
	vi.stubEnv("OPENAI_API_KEY", "synthetic-provider-key");
	vi.stubEnv("ARTEX_API_TOKEN", "synthetic-artex-token");
	vi.stubEnv("ARTEX_ADMIN_PASSWORD", "synthetic-artex-password");
	await harness.session.bindExtensions({});
	let childPid: number | undefined;
	harness.setResponses([
		fauxAssistantMessage(fauxToolCall("rea_list_tools", {}), { stopReason: "toolUse" }),
		(context) => {
			const catalog = context.messages.filter((message) => message.role === "toolResult").at(-1);
			const discovered = JSON.parse(getMessageText(catalog)) as {
				tools: Array<{ name: string; inputSchema: unknown }>;
			};
			expect(discovered.tools.map((tool) => tool.name)).toEqual(["native_first_page", "native_second_page"]);
			expect(discovered.tools[1].inputSchema).toMatchObject({ required: ["target"] });
			return fauxAssistantMessage(
				fauxToolCall("rea_call_tool", {
					name: "native_second_page",
					arguments: { target: "binary with spaces" },
				}),
				{ stopReason: "toolUse" },
			);
		},
		(context) => {
			const output = context.messages.filter((message) => message.role === "toolResult").at(-1);
			const native = JSON.parse(getMessageText(output)) as { content: Array<{ text: string }> };
			const received = JSON.parse(native.content[0].text) as {
				called: unknown;
				cliArgs: string[];
				inheritedProviderKey: boolean;
				inheritedArtexCredentials: boolean;
				pid: number;
			};
			expect(received.called).toEqual({ name: "native_second_page", arguments: { target: "binary with spaces" } });
			expect(received.cliArgs).toEqual(["mcp"]);
			expect(received.inheritedProviderKey).toBe(false);
			expect(received.inheritedArtexCredentials).toBe(false);
			childPid = received.pid;
			return fauxAssistantMessage("done");
		},
	]);
	await harness.session.prompt("Use the synthetic REA fixture");
	expect(harness.eventsOfType("tool_execution_end").map((event) => event.isError)).toEqual([false, false]);
	expect(childPid).toBeTypeOf("number");
	await harness.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
	await vi.waitFor(() => expect(() => process.kill(childPid!, 0)).toThrow(), { timeout: 2000 });
});
