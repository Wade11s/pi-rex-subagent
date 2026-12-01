import { closeSync, existsSync, openSync, readFileSync, readdirSync, readSync, statSync } from "node:fs";
import { join } from "node:path";

export interface LogMessage {
	role: "user" | "assistant";
	text: string;
}

/** One message with the prompt number the rendered transcript prints for it. */
export interface TranscriptMessage extends LogMessage {
	/**
	 * Prompt number within the messages read for this transcript; 0 before the
	 * first user message in the read chunk. When a tail read drops earlier bytes,
	 * numbering restarts at that chunk rather than the full session.
	 */
	turn: number;
}

/** The structured transcript and the rendered text `logs` prints. */
export interface Transcript {
	messages: TranscriptMessage[];
	text: string;
}

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		if (typeof block === "object" && block !== null) {
			const record = block as Record<string, unknown>;
			if (record.type === "text" && typeof record.text === "string") parts.push(record.text);
		}
	}
	return parts.join("\n");
}

/**
 * When a tail is requested, never read more than this many bytes from the end
 * of the session file; long sessions must not make `logs --tail` slow.
 */
export const TAIL_READ_BYTES = 1_000_000;

/** Read the visible user/assistant turns from a Pi session JSONL file. */
export function readSessionMessages(path: string, options: { tailBytes?: number } = {}): LogMessage[] {
	const messages: LogMessage[] = [];
	let raw: string;
	try {
		if (options.tailBytes !== undefined) {
			const size = statSync(path).size;
			const start = Math.max(0, size - options.tailBytes);
			const fd = openSync(path, "r");
			try {
				const buffer = Buffer.alloc(size - start);
				readSync(fd, buffer, 0, buffer.length, start);
				raw = buffer.toString("utf8");
			} finally {
				closeSync(fd);
			}
			// The chunk may start mid-line; drop the partial line unless we read all.
			if (start > 0) {
				const newline = raw.indexOf("\n");
				raw = newline >= 0 ? raw.slice(newline + 1) : "";
			}
		} else {
			raw = readFileSync(path, "utf8");
		}
	} catch {
		return messages;
	}
	for (const line of raw.split("\n")) {
		if (!line.trim()) continue;
		let entry: unknown;
		try {
			entry = JSON.parse(line);
		} catch {
			continue;
		}
		if (typeof entry !== "object" || entry === null) continue;
		const record = entry as Record<string, unknown>;
		if (record.type !== "message") continue;
		const message = record.message;
		if (typeof message !== "object" || message === null) continue;
		const fields = message as Record<string, unknown>;
		const role = fields.role;
		if (role !== "user" && role !== "assistant") continue;
		const text = textOf(fields.content).trim();
		if (text.length === 0) continue;
		messages.push({ role, text });
	}
	return messages;
}

export function newestSessionFile(sessionsDir: string): string | undefined {
	if (!existsSync(sessionsDir)) return undefined;
	let best: { path: string; mtime: number } | undefined;
	for (const name of readdirSync(sessionsDir)) {
		if (!name.endsWith(".jsonl")) continue;
		const path = join(sessionsDir, name);
		try {
			const mtime = statSync(path).mtimeMs;
			if (!best || mtime > best.mtime) best = { path, mtime };
		} catch {
			// A file removed mid-scan is simply skipped.
		}
	}
	return best?.path;
}

function renderBlock(message: TranscriptMessage): string {
	return message.role === "user" ? `=== prompt ${message.turn} ===\n${message.text}` : `=== answer ${message.turn} ===\n${message.text}`;
}

function renderTranscript(messages: readonly TranscriptMessage[]): string {
	const blocks = messages.map(renderBlock);
	return blocks.length === 0 ? "" : `${blocks.join("\n\n")}\n`;
}

/** Number the messages the way the rendered transcript does, prompts counting up. */
function numberMessages(messages: readonly LogMessage[]): TranscriptMessage[] {
	let turn = 0;
	return messages.map((message) => {
		if (message.role === "user") turn += 1;
		return { ...message, turn };
	});
}

/** The positive integer line limit a caller asked for, if any. */
export function tailLineCount(value: number | undefined): number | undefined {
	return value !== undefined && Number.isInteger(value) && value > 0 ? value : undefined;
}

/** Lines one rendered block occupies, trailing newline excluded. */
function blockLines(message: TranscriptMessage): number {
	return message.text.split("\n").length + 1;
}

/**
 * The structured messages and rendered text for one window. The legacy tail
 * counts newline-separated segments of the rendered text, including the final
 * empty segment, so `tail: N` keeps N-1 visible lines: `tail: 1` keeps nothing
 * and `tail: 2` keeps the last line. A message that begins before the window is
 * kept whole only when it contributes visible text to that window.
 */
function transcriptOf(messages: readonly TranscriptMessage[], tailLines: number | undefined): Transcript {
	const rendered = renderTranscript(messages);
	if (tailLines === undefined) return { messages: [...messages], text: rendered };
	if (rendered.length === 0) return { messages: [], text: "" };
	const lines = rendered.split("\n");
	const windowStart = Math.max(0, lines.length - tailLines);
	const kept: TranscriptMessage[] = [];
	let start = 0;
	for (const message of messages) {
		const end = start + blockLines(message) - 1;
		if (end >= windowStart) kept.push(message);
		start = end + 2;
	}
	return { messages: kept, text: lines.slice(windowStart).join("\n") };
}

/**
 * Read the child session as a transcript. The child is a normal TUI Pi, so its
 * session file is the record of what happened; nothing needs to be captured
 * from the terminal. With `tailLines`, only the end of a long session is read,
 * and the structured messages cover the same legacy window as the text: a
 * message that begins before the window is kept whole when it contributes
 * visible text to that window.
 */
export function readTranscriptFromSession(sessionsDir: string, options: { tailLines?: number } = {}): Transcript {
	const file = newestSessionFile(sessionsDir);
	if (!file) return { messages: [], text: "" };
	const tailLines = tailLineCount(options.tailLines);
	const messages = numberMessages(readSessionMessages(file, tailLines === undefined ? {} : { tailBytes: TAIL_READ_BYTES }));
	return transcriptOf(messages, tailLines);
}
