import type { AgentTool } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage, fauxToolCall, getCurrentSystemPrompt } from "@earendil-works/pi-ai";
import { getApiProvider, registerApiProvider } from "@earendil-works/pi-ai/compat";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import { createHarness, type Harness } from "./harness.ts";

describe("AgentSession exact prompt replacement", () => {
	let harness: Harness | undefined;
	afterEach(() => harness?.cleanup());

	it("uses the exact override on the next request, tool continuation, later requests and reload, then restores base", async () => {
		const tool: AgentTool = {
			name: "toggle",
			label: "Toggle",
			description: "Disable tools during a synthetic request",
			parameters: Type.Object({}),
			execute: async () => {
				harness?.session.setActiveToolsByName([]);
				return { content: [{ type: "text", text: "disabled" }], details: {} };
			},
		};
		harness = await createHarness({ tools: [tool] });
		const session = harness.session;
		const fauxApi = getApiProvider(harness.faux.api);
		if (!fauxApi) throw new Error("Faux provider is not registered");
		const base = session.systemPrompt;
		const override = "  Exact synthetic profile.\r\nKeep whitespace.\n\n";
		session.setSystemPromptOverride(override);
		const received: string[] = [];
		harness.setResponses([
			(context) => {
				received.push(getCurrentSystemPrompt(context.messages));
				return fauxAssistantMessage(fauxToolCall("toggle", {}), { stopReason: "toolUse" });
			},
			(context) => {
				received.push(getCurrentSystemPrompt(context.messages));
				return fauxAssistantMessage("done");
			},
			(context) => {
				received.push(getCurrentSystemPrompt(context.messages));
				return fauxAssistantMessage("later");
			},
			(context) => {
				received.push(getCurrentSystemPrompt(context.messages));
				return fauxAssistantMessage("after reload");
			},
			(context) => {
				received.push(getCurrentSystemPrompt(context.messages));
				return fauxAssistantMessage("normal");
			},
		]);
		await session.prompt("first request after selection");
		expect(received).toEqual([override, override]);
		await session.prompt("later request");
		expect(received).toEqual([override, override, override]);
		await session.reload();
		// Reload clears API registrations; reinstall only the local faux provider.
		registerApiProvider(fauxApi);
		expect(session.systemPrompt).toBe(override);
		await session.prompt("request after reload");
		expect(received).toEqual([override, override, override, override]);
		expect(session.systemPromptOverride).toBe(override);
		session.setActiveToolsByName(["toggle"]);
		session.setSystemPromptOverride(undefined);
		expect(session.systemPromptOverride).toBeUndefined();
		expect(session.systemPrompt).toBe(base);
		await session.prompt("normal request after off");
		expect(received[4]).toBe(base);
	});

	it("keeps replacement exact despite per-turn extension modifications and clears cleanly", async () => {
		harness = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.on("before_agent_start", (event) => ({ systemPrompt: `${event.systemPrompt}\nextension text` }));
				},
			],
		});
		const session = harness.session;
		const base = session.systemPrompt;
		const override = "Exact synthetic replacement";
		const received: string[] = [];
		harness.setResponses(
			Array.from({ length: 3 }, () => (context) => {
				received.push(getCurrentSystemPrompt(context.messages));
				return fauxAssistantMessage("ok");
			}),
		);
		session.setSystemPromptOverride(override);
		await session.prompt("one");
		await session.prompt("two");
		expect(received).toEqual([override, override]);
		expect(() => session.setSystemPromptOverride(" \n")).toThrow(/blank/);
		expect(session.systemPromptOverride).toBe(override);
		session.setSystemPromptOverride(undefined);
		await session.prompt("off");
		expect(received[2]).toBe(`${base}\nextension text`);
	});
});
