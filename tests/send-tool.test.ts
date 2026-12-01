import assert from "node:assert/strict";
import test from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { registerSendTool } from "../src/send-tool.ts";
import type { Delivery } from "../src/inbox.ts";
import type { SendResult } from "../src/lifecycle.ts";
import type { RunRecord } from "../src/record.ts";

interface Tool {
	name: string;
	execute: (id: string, params: Record<string, unknown>, signal?: AbortSignal, update?: unknown, ctx?: ExtensionContext) => Promise<{
		content: { type: string; text: string }[];
		details: unknown;
		isError?: boolean;
	}>;
}

function record(parentSessionId = "parent-1"): RunRecord {
	return {
		version: 1,
		handle: "abc123",
		name: "task",
		group: "subagents",
		cwd: "/tmp/project",
		prompt: "work",
		launchArgs: [],
		parentSessionId,
		rex: {
			endpoint: "unix:///tmp/rex.sock",
			hostId: "host-1",
			sessionId: "session:1",
			windowId: "window:1",
			blockId: "block:1",
		},
		state: "running",
		createdAt: "2026-01-01T00:00:00.000Z",
		updatedAt: "2026-01-01T00:00:00.000Z",
	};
}

function harness(
	send: (handle: string, message: string, options: { delivery?: Delivery }) => Promise<SendResult>,
	current = record(),
): { tool: Tool; ctx: ExtensionContext } {
	let tool!: Tool;
	const pi = {
		registerTool(value: Tool) {
			tool = value;
		},
	} as unknown as ExtensionAPI;
	registerSendTool(pi, {
		read: () => current,
		send,
	});
	const ctx = { sessionManager: { getSessionId: () => "parent-1" } } as unknown as ExtensionContext;
	return { tool, ctx };
}

test("rex_send exposes interrupt and queue delivery and maps queue to followUp", async () => {
	const calls: { handle: string; message: string; delivery?: string }[] = [];
	const { tool, ctx } = harness(async (handle, message, options) => {
		calls.push({ handle, message, delivery: options.delivery });
		return { message: 1, delivery: options.delivery ?? "auto", queuedBehindRunningTurn: false, unconfirmed: false };
	});
	assert.equal(tool.name, "rex_send");
	await tool.execute("1", { handle: "abc123", message: "replace", delivery: "interrupt" }, undefined, undefined, ctx);
	await tool.execute("2", { handle: "abc123", message: "later", delivery: "queue" }, undefined, undefined, ctx);
	await tool.execute("3", { handle: "abc123", message: "default" }, undefined, undefined, ctx);
	assert.deepEqual(calls, [
		{ handle: "abc123", message: "replace", delivery: "interrupt" },
		{ handle: "abc123", message: "later", delivery: "followUp" },
		{ handle: "abc123", message: "default", delivery: "auto" },
	]);
});

test("rex_send points an unowned CLI run at rex_adopt", async () => {
	let called = false;
	const { tool, ctx } = harness(async () => {
		called = true;
		return { message: 1, delivery: "auto", queuedBehindRunningTurn: false, unconfirmed: false };
	}, { ...record(), parentSessionId: undefined });
	const result = await tool.execute("1", { handle: "abc123", message: "hello" }, undefined, undefined, ctx);
	assert.equal(result.isError, true);
	assert.match(result.content[0].text, /rex_adopt/);
	assert.equal(called, false);
});

test("rex_send refuses a run owned by another parent", async () => {
	let called = false;
	const { tool, ctx } = harness(async () => {
		called = true;
		return { message: 1, delivery: "auto", queuedBehindRunningTurn: false, unconfirmed: false };
	}, record("parent-2"));
	const result = await tool.execute("1", { handle: "abc123", message: "hello" }, undefined, undefined, ctx);
	assert.equal(result.isError, true);
	assert.match(result.content[0].text, /not owned/);
	assert.equal(called, false);
});
