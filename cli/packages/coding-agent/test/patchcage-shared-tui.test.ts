import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { VirtualTerminal } from "../../tui/test/virtual-terminal.ts";
import { ENV_AGENT_DIR } from "../src/config.ts";
import { createSharedTerminalView, type SharedTerminalView } from "../src/core/patchcage-shared-tui.ts";

const views: SharedTerminalView[] = [];
const directories: string[] = [];

function fixture() {
	const terminal = new VirtualTerminal(100, 28);
	const view = createSharedTerminalView({ terminal });
	views.push(view);
	return { terminal, view };
}

afterEach(async () => {
	for (const view of views.splice(0)) view.close();
	for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true });
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
});

describe("shared Host TUI", () => {
	it("renders without a model and submits multiline text through the existing editor", async () => {
		const { terminal, view } = fixture();
		const lines: string[] = [];
		view.onLine((line) => lines.push(line));
		await terminal.waitForRender();
		expect(terminal.getViewport().join("\n")).toContain("not selected; use /model");
		terminal.sendInput("hello");
		terminal.sendInput("\x1b[13;2u");
		terminal.sendInput("world");
		terminal.sendInput("\r");
		expect(lines).toEqual(["hello\nworld"]);
		view.write("you: hello\nworld\nassistant: ");
		view.write("ready\n");
		view.status("connection", "connected");
		await terminal.waitForRender();
		const screen = terminal.getViewport().join("\n");
		expect(screen).toContain("PatchCage");
		expect(screen).toContain("assistant: ready");
		expect(screen).toContain("connection: connected");
	});

	it("uses keyboard selection and restores the editor draft after cancel or abort", async () => {
		const { terminal, view } = fixture();
		const lines: string[] = [];
		view.onLine((line) => lines.push(line));
		terminal.sendInput("draft");
		const choices = [
			{ value: "one", label: "First model" },
			{ value: "two", label: "Second model" },
		];
		const selected = view.choose("Choose model", choices);
		terminal.sendInput("\x1b[B");
		terminal.sendInput("\r");
		expect(await selected).toBe("two");
		const cancelled = view.choose("Choose session", choices);
		terminal.sendInput("\x1b");
		expect(await cancelled).toBeUndefined();
		const abort = new AbortController();
		const aborted = view.choose("Choose session", choices, abort.signal);
		abort.abort();
		expect(await aborted).toBeUndefined();
		terminal.sendInput("\r");
		expect(lines).toEqual(["draft"]);
		await expect(view.choose("Already aborted", choices, abort.signal)).resolves.toBeUndefined();
	});

	it("strips terminal controls from status, prompt, and picker labels", async () => {
		const { terminal, view } = fixture();
		const write = vi.spyOn(terminal, "write");
		view.status("model", "safe\x1b]52;c;SECRET\x07\nmodel");
		view.prompt("answer\x1b[2J> ");
		const pending = view.choose("Pick\x1b[2J model", [
			{ value: "exact", label: "safe\x1b]52;c;SECRET\x07", description: "line\nnext\x07" },
		]);
		await terminal.waitForRender();
		expect(write.mock.calls.map(([text]) => text).join("")).not.toContain("SECRET");
		expect(terminal.getViewport().join("\n")).toContain("line next");
		terminal.sendInput("\r");
		expect(await pending).toBe("exact");
	});

	it("clears the prior chat and keeps narrow terminal output within its viewport", async () => {
		const { terminal, view } = fixture();
		view.write(Array.from({ length: 60 }, (_, index) => `old chat ${index}\n`).join(""));
		await terminal.waitForRender();
		expect(terminal.getScrollBuffer().join("\n")).toContain("old chat 59");
		view.clear();
		view.write("new chat\n");
		await terminal.waitForRender();
		expect(terminal.getScrollBuffer().join("\n")).not.toContain("old chat");
		view.status("session", "a long session name / Unicode 東京");
		terminal.resize(32, 24);
		await terminal.waitForRender();
		const screen = terminal.getViewport().join("\n");
		expect(screen).toContain("new chat");
		expect(screen).not.toContain("old chat");
		expect(terminal.getViewport().every((line) => line.length <= 32)).toBe(true);
	});

	it("honors configured app keybindings and sends native client commands", async () => {
		const directory = await mkdtemp(join(tmpdir(), "patchcage-tui-keys-"));
		directories.push(directory);
		await writeFile(
			join(directory, "keybindings.json"),
			JSON.stringify({ "app.model.select": ["ctrl+y"], "app.session.resume": ["ctrl+u"] }),
		);
		vi.stubEnv(ENV_AGENT_DIR, directory);
		const { terminal, view } = fixture();
		const lines: string[] = [];
		view.onLine((line) => lines.push(line));
		terminal.sendInput("\x19");
		terminal.sendInput("\x15");
		terminal.sendInput("\x1b");
		expect(lines).toEqual(["/model", "/sessions", "/cancel"]);
	});

	it("settles an open picker and restores the terminal exactly once on close", async () => {
		const { terminal, view } = fixture();
		const stop = vi.spyOn(terminal, "stop");
		const cursor = vi.spyOn(terminal, "showCursor");
		const closed = vi.fn();
		view.onClose(closed);
		const pending = view.choose("Pick", [{ value: "one", label: "One" }]);
		view.close();
		view.close();
		await expect(pending).resolves.toBeUndefined();
		expect(stop).toHaveBeenCalledTimes(1);
		expect(cursor).toHaveBeenCalledTimes(1);
		expect(closed).toHaveBeenCalledTimes(1);
	});

	it("restores the terminal when startup or an input listener throws", () => {
		const failed = new VirtualTerminal();
		vi.spyOn(failed, "start").mockImplementation(() => {
			throw new Error("terminal startup failed");
		});
		const cleanup = vi.spyOn(failed, "stop");
		expect(() => createSharedTerminalView({ terminal: failed })).toThrow("terminal startup failed");
		expect(cleanup).toHaveBeenCalledTimes(1);
		const { terminal, view } = fixture();
		const stop = vi.spyOn(terminal, "stop");
		view.onLine(() => {
			throw new Error("input failed");
		});
		terminal.sendInput("text");
		expect(() => terminal.sendInput("\r")).toThrow("input failed");
		expect(stop).toHaveBeenCalledTimes(1);
	});
});
