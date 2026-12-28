import { stripVTControlCharacters } from "node:util";
import {
	Container,
	Editor,
	getKeybindings,
	Markdown,
	ProcessTerminal,
	SelectList,
	Spacer,
	setKeybindings,
	type Terminal,
	Text,
	TuiMainScreen,
} from "@earendil-works/pi-tui";
import chalk from "chalk";
import { getAgentDir } from "../config.ts";
import { getMarkdownTheme, initTheme } from "../modes/interactive/theme/theme.ts";
import { KeybindingsManager } from "./keybindings.ts";

/**
 * One transcript row the shared Host client hands to the view.
 *
 * The Host already owns the text; the view owns nothing but presentation, so
 * the client streams deltas and never pre-formats markdown.
 */
export type SharedRow =
	| { kind: "user"; text: string }
	| { kind: "assistant"; text: string }
	| { kind: "assistant-end" }
	| { kind: "tool"; name: string; detail?: string }
	| { kind: "tool-result"; text: string }
	| { kind: "notice"; text: string; level?: "info" | "error" };

export interface SharedTerminalView {
	write(text: string): void;
	item(row: SharedRow): void;
	prompt(label: string): void;
	onLine(listener: (text: string) => void): void;
	onClose(listener: () => void): void;
	close(): void;
	clear(): void;
	status(key: string, value: string): void;
	choose(
		title: string,
		choices: readonly { value: string; label: string; description?: string }[],
		signal?: AbortSignal,
	): Promise<string | undefined>;
}

/** ponytail: fixed tool-output cap keeps one huge result from burying the transcript. */
const TOOL_OUTPUT_LINES = 12;
const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

function label(value: string): string {
	return stripVTControlCharacters(value)
		.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, " ")
		.replace(/\s+/g, " ")
		.trim();
}

function block(value: string): string {
	return stripVTControlCharacters(value).replace(
		/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g,
		" ",
	);
}

function capTools(text: string): string {
	const lines = text.replace(/\s+$/u, "").split("\n");
	if (lines.length <= TOOL_OUTPUT_LINES) return lines.join("\n");
	return `${lines.slice(0, TOOL_OUTPUT_LINES).join("\n")}\n${chalk.dim(`… ${lines.length - TOOL_OUTPUT_LINES} more lines`)}`;
}

/** Render the shared Host client; agent execution and history stay on the Host. */
export function createSharedTerminalView(options: { terminal?: Terminal } = {}): SharedTerminalView {
	const terminal = options.terminal ?? new ProcessTerminal();
	const previousKeybindings = getKeybindings();
	const keybindings = KeybindingsManager.create();
	setKeybindings(keybindings);
	const tui = new TuiMainScreen(terminal, true, getAgentDir());
	const transcript = new Container();
	const input = new Container();
	const prompt = new Text("Message", 0, 0);
	const footer = new Text("", 0, 0);
	// The Markdown renderer reads a global theme; the Pi entry point initializes one, this path must too.
	initTheme();
	const markdownTheme = getMarkdownTheme();
	const selectTheme = {
		selectedPrefix: (text: string) => chalk.cyan(text),
		selectedText: (text: string) => chalk.bold(text),
		description: (text: string) => chalk.dim(text),
		scrollInfo: (text: string) => chalk.dim(text),
		noMatch: (text: string) => chalk.dim(text),
	};
	const editor = new Editor(tui, { borderColor: (text) => chalk.dim(text), selectList: selectTheme });
	const statuses = new Map([
		["connection", "connecting"],
		["session", "not attached"],
		["model", "not selected; use /model"],
		["prompt", "default"],
		["jobs", "0"],
	]);
	const lines = new Set<(text: string) => void>();
	const closes = new Set<() => void>();
	let closed = false;
	let cancelChoice: (() => void) | undefined;
	let currentLine: Text | undefined;
	let currentText = "";
	/** Open assistant block, so streamed deltas re-render one markdown component. */
	let streaming: Markdown | undefined;
	let streamingText = "";
	let working = false;
	let spin = 0;
	let ticker: NodeJS.Timeout | undefined;
	const restoreEditor = () => {
		input.clear();
		input.addChild(prompt);
		input.addChild(editor);
		tui.setFocus(editor);
	};
	const stopTicker = () => {
		if (ticker === undefined) return;
		clearInterval(ticker);
		ticker = undefined;
	};
	/** Client-supplied status text may already carry its own label; never print it twice. */
	const unlabel = (key: string, value: string): string => {
		const prefix = `${key}:`;
		return value.toLowerCase().startsWith(prefix.toLowerCase()) ? value.slice(prefix.length).trim() : value;
	};
	const updateFooter = () => {
		const state = [...statuses]
			.map(([key, value]) => `${chalk.dim(`${key}:`)} ${chalk.bold(unlabel(key, value))}`)
			.join(chalk.dim(" · "));
		footer.setText(
			`${working ? `${chalk.cyan(SPINNER[spin]!)} ` : ""}${state}\n${chalk.dim(
				`${keybindings.getKeys("tui.input.submit").join("/")} send · /model · /sessions · /sandbox · /artex · /help`,
			)}`,
		);
	};
	const setWorking = (next: boolean) => {
		if (working === next) return;
		working = next;
		stopTicker();
		if (!next) {
			updateFooter();
			if (!closed) tui.requestRender();
			return;
		}
		ticker = setInterval(() => {
			spin = (spin + 1) % SPINNER.length;
			updateFooter();
			if (!closed) tui.requestRender();
		}, 120);
		ticker.unref?.();
	};
	const closeStream = () => {
		if (streaming === undefined) return;
		transcript.addChild(new Spacer(1));
		streaming = undefined;
		streamingText = "";
	};
	const emitLine = (text: string) => {
		try {
			for (const listener of lines) listener(text);
		} catch (error) {
			view.close();
			throw error;
		}
	};
	const view: SharedTerminalView = {
		write(text) {
			if (closed || !text) return;
			const parts = text.split("\n");
			for (let index = 0; index < parts.length; index++) {
				const part = parts[index]!;
				if (part) {
					if (!currentLine) {
						currentLine = new Text("", 0, 0);
						transcript.addChild(currentLine);
					}
					currentText += part;
					currentLine.setText(currentText);
				}
				if (index < parts.length - 1) {
					if (!currentLine) transcript.addChild(new Spacer(1));
					currentLine = undefined;
					currentText = "";
				}
			}
			tui.requestRender();
		},
		item(row) {
			if (closed) return;
			// A structured row starts a new block, so any pending plain line ends.
			currentLine = undefined;
			currentText = "";
			switch (row.kind) {
				case "user": {
					closeStream();
					transcript.addChild(new Text(`${chalk.bold.cyan("you")}\n${block(row.text)}`, 0, 0));
					transcript.addChild(new Spacer(1));
					break;
				}
				case "assistant": {
					if (streaming === undefined) {
						streamingText = row.text;
						streaming = new Markdown(streamingText, 0, 0, markdownTheme);
						transcript.addChild(streaming);
					} else {
						streamingText += row.text;
						streaming.setText(streamingText);
					}
					setWorking(true);
					break;
				}
				case "assistant-end": {
					closeStream();
					setWorking(false);
					break;
				}
				case "tool": {
					closeStream();
					transcript.addChild(
						new Text(
							`${chalk.cyan("→")} ${chalk.bold(label(row.name))}${
								row.detail === undefined || row.detail === "" ? "" : chalk.dim(` ${label(row.detail)}`)
							}`,
							0,
							0,
						),
					);
					break;
				}
				case "tool-result": {
					closeStream();
					transcript.addChild(new Text(chalk.dim(capTools(block(row.text))), 1, 0));
					transcript.addChild(new Spacer(1));
					break;
				}
				case "notice": {
					closeStream();
					const text = label(row.text);
					transcript.addChild(new Text(row.level === "error" ? chalk.red(text) : chalk.dim(text), 0, 1));
					if (row.level === "error") setWorking(false);
					break;
				}
			}
			tui.requestRender();
		},
		prompt(value) {
			if (closed) return;
			prompt.setText(label(value) || "Message");
			tui.requestRender();
		},
		onLine(listener) {
			lines.add(listener);
		},
		onClose(listener) {
			closes.add(listener);
		},
		close() {
			if (closed) return;
			closed = true;
			stopTicker();
			cancelChoice?.();
			try {
				tui.stop();
			} finally {
				setKeybindings(previousKeybindings);
			}
			for (const listener of closes) listener();
			lines.clear();
			closes.clear();
		},
		clear() {
			if (closed) return;
			transcript.clear();
			streaming = undefined;
			streamingText = "";
			currentLine = undefined;
			currentText = "";
			setWorking(false);
			tui.requestRender(true);
		},
		status(key, value) {
			if (closed) return;
			statuses.set(label(key), label(value));
			updateFooter();
			tui.requestRender();
		},
		choose(title, choices, signal) {
			cancelChoice?.();
			if (closed || signal?.aborted || choices.length === 0) return Promise.resolve(undefined);
			return new Promise((resolve) => {
				let settled = false;
				const finish = (value?: string) => {
					if (settled) return;
					settled = true;
					signal?.removeEventListener("abort", cancel);
					cancelChoice = undefined;
					restoreEditor();
					if (!closed) tui.requestRender();
					resolve(value);
				};
				const cancel = () => finish();
				const selector = new SelectList(
					choices.map((choice) => ({
						value: choice.value,
						label: label(choice.label),
						description: choice.description === undefined ? undefined : label(choice.description),
					})),
					Math.max(1, Math.min(10, terminal.rows - 8)),
					selectTheme,
				);
				selector.onSelect = (choice) => finish(choice.value);
				selector.onCancel = cancel;
				cancelChoice = cancel;
				signal?.addEventListener("abort", cancel, { once: true });
				input.clear();
				input.addChild(new Text(chalk.bold(label(title)), 0, 0));
				input.addChild(selector);
				tui.setFocus(selector);
				tui.requestRender();
			});
		},
	};
	editor.onSubmit = (text) => {
		if (!text || closed) return;
		editor.addToHistory(text);
		emitLine(text);
	};
	tui.addInputListener((data) => {
		if (closed || cancelChoice) return undefined;
		if (keybindings.matches(data, "app.exit") && !editor.getText()) view.close();
		else if (keybindings.matches(data, "app.clear")) {
			if (editor.getText()) editor.setText("");
			else view.close();
		} else if (keybindings.matches(data, "app.interrupt")) emitLine("/cancel");
		else if (keybindings.matches(data, "app.model.select")) emitLine("/model");
		else if (keybindings.matches(data, "app.session.resume")) emitLine("/sessions");
		else return undefined;
		tui.requestRender();
		return { consume: true };
	});
	tui.addChild(new Text(chalk.bold.cyan("PatchCage") + chalk.dim(" · shared Harness session"), 0, 0));
	tui.addChild(transcript);
	tui.addChild(input);
	tui.addChild(footer);
	restoreEditor();
	updateFooter();
	try {
		tui.start();
	} catch (error) {
		view.close();
		throw error;
	}
	return view;
}
