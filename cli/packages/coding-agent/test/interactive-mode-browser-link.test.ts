import { readFile, rm, stat } from "node:fs/promises";
import { Container } from "@earendil-works/pi-tui";
import { afterEach, describe, expect, it, vi } from "vitest";
import { acquireSharedHost } from "../src/core/patchcage-shared-host.ts";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";
import { getMarkdownTheme, initTheme } from "../src/modes/interactive/theme/theme.ts";

vi.mock("../src/core/patchcage-shared-host.ts", () => ({ acquireSharedHost: vi.fn() }));
afterEach(() => vi.restoreAllMocks());

describe("legacy /web", () => {
	it("renders a private sign-in shortcut and keeps the reusable host token out of the chat", async () => {
		initTheme("dark");
		const token = "synthetic-web-command-token";
		vi.mocked(acquireSharedHost).mockResolvedValue({
			version: 1,
			pid: process.pid,
			url: "http://127.0.0.1:9876",
			browserUrl: `http://127.0.0.1:9876/?token=${token}`,
			artexUrl: "http://127.0.0.1:8787",
		});
		const context = {
			chatContainer: new Container(),
			ui: { requestRender: vi.fn() },
			getMarkdownThemeWithSettings: getMarkdownTheme,
		};
		const methods = InteractiveMode.prototype as unknown as { handleWebCommand(): Promise<void> };
		let shortcut: string | undefined;
		try {
			await methods.handleWebCommand.call(context);
			const output = context.chatContainer.children.flatMap((child) => child.render(2000)).join("\n");
			shortcut = output.match(/file:\/\/\/[^\s\u001b]+\/open\.html/)?.[0];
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
