import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Usage } from "@earendil-works/pi-ai";
import { registerAccountingTools } from "../src/accounting-tools.ts";
import { inboxIndexes, inboxPath } from "../src/inbox.ts";
import { registerInspectionTools } from "../src/inspection-tools.ts";
import { listRecords, writeRecord, type RunRecord } from "../src/record.ts";
import { runDir } from "../src/run-dir.ts";
import { registerSendTool } from "../src/send-tool.ts";
import { shellQuote } from "../src/shell.ts";
import { required, restartFakeRex, tempEnv, writeExecutable } from "./helpers.ts";

/**
 * The public contract shared by the `rex-subagent` CLI and the registered Pi
 * tools. Every test here drives both surfaces against the same fake Rex server
 * and the same fake child Pi, then compares what an external caller can see:
 * tool results, CLI JSON and exit codes, and the durable run directory. No
 * private mapper is called and no accounting cursor is inspected through an
 * internal API.
 */

const here = dirname(fileURLToPath(import.meta.url));
const cliPath = join(here, "..", "src", "cli.ts");

type ToolResult = {
	content: { type: "text"; text: string }[];
	details: any;
	usage?: Usage;
	isError?: boolean;
};

type Tool = {
	name: string;
	execute: (
		id: string,
		params: Record<string, unknown>,
		signal?: AbortSignal,
		update?: unknown,
		ctx?: ExtensionContext,
	) => Promise<ToolResult>;
};

interface Fixture {
	env: NodeJS.ProcessEnv;
	dir: string;
	statePath: string;
	cleanup: () => void;
}

interface CliResult {
	code: number;
	stdout: string;
	stderr: string;
}

/** A fake Rex server plus a fake child Pi, reached through PATH like a real parent. */
function setup(parentSessionId = "parent-1", options: { endpoint?: string } = {}): Fixture {
	const temp = tempEnv();
	const statePath = join(temp.dir, "rex-state.json");
	writeExecutable(
		join(temp.dir, "bin", "rex"),
		`#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(join(here, "fixtures", "fake-rex.mjs"))} "$@"\n`,
	);
	writeExecutable(
		join(temp.dir, "bin", "pi"),
		`#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(join(here, "fixtures", "fake-pi-tui.mjs"))} "$@"\n`,
	);
	temp.env.FAKE_REX_STATE = statePath;
	// A test that needs its own server identity gives its fixture its own endpoint,
	// so ADR-0010's validation cache never answers for another fixture's server.
	temp.env.FAKE_REX_ENDPOINT = options.endpoint ?? "unix:///tmp/fake-rex.sock";
	temp.env.PI_SESSION_ID = parentSessionId;

	// The real lifecycle spawns `rex` with the process environment, so the tool
	// harness and the CLI subprocess must see the same fixture through both.
	const keys = [
		"PATH",
		"HOME",
		"PI_CODING_AGENT_DIR",
		"FAKE_REX_STATE",
		"FAKE_REX_ENDPOINT",
		"PI_SESSION_ID",
		"PI_REX_SUBAGENT_HANDLE",
	] as const;
	const previous = new Map<string, string | undefined>();
	for (const key of keys) {
		previous.set(key, process.env[key]);
		process.env[key] = temp.env[key];
	}
	return {
		env: temp.env,
		dir: temp.dir,
		statePath,
		cleanup() {
			temp.cleanup();
			for (const [key, value] of previous) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
		},
	};
}

function cli(env: NodeJS.ProcessEnv, args: string[], timeoutMs = 30_000): Promise<CliResult> {
	return new Promise((resolve) => {
		const child = spawn(process.execPath, [cliPath, ...args], { env: { ...env, NO_COLOR: "1" }, stdio: ["ignore", "pipe", "pipe"] });
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (chunk) => {
			stdout += chunk;
		});
		child.stderr.on("data", (chunk) => {
			stderr += chunk;
		});
		const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
		child.on("close", (code) => {
			clearTimeout(timer);
			resolve({ code: code ?? -1, stdout, stderr });
		});
	});
}

interface ToolHarness {
	start: () => Promise<void>;
	execute: (name: string, params: Record<string, unknown>) => Promise<ToolResult>;
}

/** The real parent tools, talking to the fixture's fake Rex and fake child Pi. */
function tools(
	env: NodeJS.ProcessEnv,
	cwd: string,
	parentSessionId = "parent-1",
	options: { finalizationTimeoutMs?: number } = {},
): ToolHarness {
	const handlers = new Map<string, (event: unknown, ctx: ExtensionContext) => unknown>();
	const registered = new Map<string, Tool>();
	const pi = {
		on(name: string, handler: (event: unknown, ctx: ExtensionContext) => unknown) {
			handlers.set(name, handler);
		},
		registerTool(tool: Tool) {
			registered.set(tool.name, tool);
		},
	} as unknown as ExtensionAPI;
	const branch: unknown[] = [];
	registerAccountingTools(pi, {
		env,
		...(options.finalizationTimeoutMs !== undefined ? { finalizationTimeoutMs: options.finalizationTimeoutMs } : {}),
	});
	registerInspectionTools(pi, { env });
	registerSendTool(pi, { env });
	const ctx = {
		cwd,
		sessionManager: {
			getSessionId: () => parentSessionId,
			getBranch: () => branch,
		},
	} as unknown as ExtensionContext;
	return {
		async start() {
			await handlers.get("session_start")?.({}, ctx);
		},
		execute(name, params) {
			const tool = registered.get(name);
			assert.ok(tool, `missing tool ${name}`);
			return tool.execute("call-1", params, undefined, undefined, ctx);
		},
	};
}

function spawnArgs(fixture: Fixture, name: string, prompt: string, extra: string[] = []): string[] {
	return ["spawn", "--name", name, "--cwd", fixture.dir, "--prompt", prompt, ...extra, "--json"];
}

function spawnedHandle(result: ToolResult): string {
	const match = /Spawned Rex subagent ([^.\s]+)\./.exec(result.content[0]?.text ?? "");
	return required(match?.[1], "the handle named by the spawn result");
}

/** The child Pi arguments after the identity block, which every run shares. */
function childFlags(args: string[]): string[] {
	return args.slice(args.indexOf("--use-theme") + 2);
}

async function waitForStatus(env: NodeJS.ProcessEnv, handle: string, wanted: string, timeoutMs = 10_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (runDir(handle, env).status()?.state === wanted) return;
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
	throw new Error(`timed out waiting for ${handle} to become ${wanted}`);
}

function inboxPayload(env: NodeJS.ProcessEnv, handle: string, message: number): { message: string; delivery: string } {
	return JSON.parse(readFileSync(inboxPath(runDir(handle, env).dir, message), "utf8"));
}

function foreignRecord(handle: string, parentSessionId: string): RunRecord {
	return {
		version: 1,
		handle,
		name: handle,
		group: "cross-surface",
		cwd: "/tmp/project",
		prompt: "work",
		launchArgs: [],
		parentSessionId,
		rex: {
			endpoint: "unix:///tmp/fake-rex.sock",
			hostId: "host-fake",
			sessionId: `session:${handle}`,
			windowId: `window:${handle}`,
			blockId: `block:${handle}`,
		},
		state: "running",
		createdAt: "2026-01-01T00:00:00.000Z",
		updatedAt: "2026-01-01T00:00:00.000Z",
	};
}

test("shared spawn options produce the same launch through the CLI and rex_spawn", async () => {
	const fixture = setup();
	const parent = tools(fixture.env, fixture.dir);
	try {
		await parent.start();
		const brief = join(fixture.dir, "parity.md");
		writeFileSync(brief, "parity body\n");
		const shared = [
			"--file",
			brief,
			"--env",
			"PARITY_TOKEN=shared",
			"--provider",
			"xai",
			"--model",
			"xai/grok-4.7",
			"--thinking",
			"high",
			"--theme",
			"light",
			"--tools",
			"read,grep",
			"--exclude-tools",
			"bash",
			"--no-extensions",
			"--no-skills",
			"--no-context-files",
			"--no-mcp",
			"--group",
			"spawn-parity",
		];

		const fromCli = await cli(fixture.env, spawnArgs(fixture, "parity", "parity work", shared));
		assert.equal(fromCli.code, 0, fromCli.stderr);
		const cliOutcome = JSON.parse(fromCli.stdout);

		const fromTool = await parent.execute("rex_spawn", {
			prompt: "parity work",
			name: "parity",
			files: [brief],
			extraEnv: { PARITY_TOKEN: "shared" },
			provider: "xai",
			model: "xai/grok-4.7",
			thinking: "high",
			theme: "light",
			tools: "read,grep",
			excludeTools: "bash",
			noExtensions: true,
			noSkills: true,
			noContextFiles: true,
			noMcp: true,
			group: "spawn-parity",
		});
		assert.equal(fromTool.isError, undefined, fromTool.content[0]?.text);
		const toolHandle = spawnedHandle(fromTool);
		assert.match(fromTool.content[0]?.text ?? "", new RegExp(`Spawned Rex subagent ${toolHandle}\\.`));
		assert.equal(fromTool.details.kind, "spawn");
		assert.equal(fromTool.details.runs[0]?.handle, toolHandle);

		const cliRun = runDir(cliOutcome.handle, fixture.env);
		const toolRun = runDir(toolHandle, fixture.env);
		const cliRecord = required(cliRun.record(), "the CLI run record");
		const toolRecord = required(toolRun.record(), "the tool run record");

		// The canonical spawn lifecycle is additive to the tool's accounting details.
		assert.deepEqual(Object.keys(fromTool.details.spawn).sort(), Object.keys(cliOutcome).sort());
		assert.equal(fromTool.details.spawn.handle, toolHandle);
		assert.equal(fromTool.details.spawn.name, "parity");
		assert.equal(fromTool.details.spawn.sessionId, toolRecord.rex.sessionId);
		assert.equal(fromTool.details.spawn.windowId, toolRecord.rex.windowId);
		assert.equal(fromTool.details.spawn.blockId, toolRecord.rex.blockId);

		assert.deepEqual(childFlags(toolRecord.launchArgs), childFlags(cliRecord.launchArgs));
		assert.deepEqual(childFlags(cliRecord.launchArgs), [
			"--provider",
			"xai",
			"--model",
			"xai/grok-4.7",
			"--thinking",
			"high",
			"--tools",
			"read,grep",
			"--exclude-tools",
			"bash",
			"--no-extensions",
			"--no-skills",
			"--no-context-files",
			"--no-mcp",
		]);
		for (const field of ["name", "title", "group", "cwd", "prompt", "provider", "model", "thinking"] as const) {
			assert.deepEqual(toolRecord[field], cliRecord[field], `${field} must match across surfaces`);
		}
		assert.equal(cliOutcome.sessionId, cliRecord.rex.sessionId);
		assert.equal(cliOutcome.windowId, cliRecord.rex.windowId);
		assert.equal(cliOutcome.blockId, cliRecord.rex.blockId);
		assert.equal(cliRecord.rex.sessionId, toolRecord.rex.sessionId, "one shared group is one Rex session on both surfaces");

		for (const run of [cliRun, toolRun]) {
			assert.match(readFileSync(join(run.dir, "child.sh"), "utf8"), /^export PARITY_TOKEN='shared'$/m);
		}
	} finally {
		fixture.cleanup();
	}
});

test("list, status and transcript tool details match the canonical CLI JSON for the same run", async () => {
	const fixture = setup();
	const parent = tools(fixture.env, fixture.dir);
	try {
		await parent.start();
		const spawned = await parent.execute("rex_spawn", { prompt: "first task", name: "inspection-parity" });
		const handle = spawnedHandle(spawned);
		await waitForStatus(fixture.env, handle, "idle");

		const listed = await parent.execute("rex_list", {});
		assert.equal(listed.isError, undefined);
		const listedCli = await cli(fixture.env, ["list", "--json"]);
		assert.equal(listedCli.code, 0, listedCli.stderr);
		assert.deepEqual(listed.details, JSON.parse(listedCli.stdout));

		const status = await parent.execute("rex_status", { handle });
		assert.equal(status.isError, undefined);
		const statusCli = await cli(fixture.env, ["status", handle, "--json"]);
		assert.equal(statusCli.code, 0, statusCli.stderr);
		assert.deepEqual(status.details, JSON.parse(statusCli.stdout));
		assert.equal(status.details.state, "idle");
		assert.equal(status.details.turn, 1);

		const full = await parent.execute("rex_logs", { handle });
		assert.equal(full.isError, undefined);
		const fullCli = await cli(fixture.env, ["logs", handle, "--json"]);
		assert.equal(fullCli.code, 0, fullCli.stderr);
		assert.deepEqual(full.details, JSON.parse(fullCli.stdout));
		const plainLogs = await cli(fixture.env, ["logs", handle]);
		assert.equal(full.content[0]?.text, plainLogs.stdout);

		const tail = await parent.execute("rex_logs", { handle, tail: 2 });
		assert.equal(tail.isError, undefined);
		const tailCli = await cli(fixture.env, ["logs", handle, "--tail", "2", "--json"]);
		assert.equal(tailCli.code, 0, tailCli.stderr);
		assert.deepEqual(tail.details, JSON.parse(tailCli.stdout));
		assert.equal(tail.details.tail, 2);
		assert.deepEqual(tail.details.messages, [{ role: "assistant", turn: 1, text: "fake answer" }]);

		// The legacy window counts the trailing newline segment: tail 1 is empty, and
		// tail 2 keeps the last visible line with its message.
		const edge = await parent.execute("rex_logs", { handle, tail: 1 });
		assert.equal(edge.isError, undefined);
		assert.equal(edge.details.text, "");
		assert.deepEqual(edge.details.messages, []);
		const edgeCli = await cli(fixture.env, ["logs", handle, "--tail", "1", "--json"]);
		assert.equal(edgeCli.code, 0, edgeCli.stderr);
		assert.deepEqual(edge.details, JSON.parse(edgeCli.stdout));
		const smallest = await parent.execute("rex_logs", { handle, tail: 2 });
		assert.equal(smallest.isError, undefined);
		assert.equal(smallest.details.text, "fake answer\n");
		assert.deepEqual(smallest.details.messages, [{ role: "assistant", turn: 1, text: "fake answer" }]);
	} finally {
		fixture.cleanup();
	}
});

test("a restarted server reads as gone through both surfaces and refuses messages", async () => {
	// A unique endpoint keeps an earlier fixture's cached validation out of this one.
	const fixture = setup("parent-1", { endpoint: `unix:///tmp/fake-rex-restart-${process.pid}.sock` });
	const parent = tools(fixture.env, fixture.dir);
	try {
		await parent.start();
		const spawned = await parent.execute("rex_spawn", { prompt: "work", name: "restart" });
		const handle = spawnedHandle(spawned);
		await waitForStatus(fixture.env, handle, "idle");

		await restartFakeRex(fixture.env);

		// Inspection publishes the same gone view and restart detail as CLI JSON.
		const status = await parent.execute("rex_status", { handle });
		assert.equal(status.isError, undefined, status.content[0]?.text);
		assert.equal(status.details.state, "gone");
		assert.equal(status.details.processState, "gone");
		assert.equal(status.details.processExitCode, null);
		assert.match(status.details.detail, /restarted/);
		const cliStatus = await cli(fixture.env, ["status", handle, "--json"]);
		assert.equal(cliStatus.code, 0, cliStatus.stderr);
		assert.deepEqual(status.details, JSON.parse(cliStatus.stdout));

		const list = await parent.execute("rex_list", { all: true });
		assert.equal(list.isError, undefined);
		const cliList = await cli(fixture.env, ["list", "--all", "--json"]);
		assert.equal(cliList.code, 0, cliList.stderr);
		assert.deepEqual(list.details, JSON.parse(cliList.stdout));
		for (const entry of list.details) assert.equal(entry.state, "gone");

		// The tool wait resolves the terminal gone outcome; the CLI wait exits 1.
		const waited = await parent.execute("rex_wait", { handles: [handle], timeoutMs: 20_000 });
		assert.equal(waited.isError, undefined, waited.content[0]?.text);
		const [outcome] = JSON.parse(waited.content[0]?.text ?? "").outcomes;
		assert.equal(outcome.outcome, "gone");
		assert.equal(outcome.state, "gone");
		assert.equal(outcome.processExitCode, null);
		assert.match(outcome.detail, /restarted/, "rex_wait alone explains the gone run");
		const cliWait = await cli(fixture.env, ["wait", handle, "--for", "20s", "--json"]);
		assert.equal(cliWait.code, 1, `${cliWait.stdout}\n${cliWait.stderr}`);
		assert.deepEqual(outcome, JSON.parse(cliWait.stdout)[0]);

		// Neither surface may queue into the restored tab's inbox.
		const inboxBefore = inboxIndexes(runDir(handle, fixture.env).dir);
		const sent = await parent.execute("rex_send", { handle, message: "into the void" });
		assert.equal(sent.isError, true);
		assert.match(sent.content[0]?.text ?? "", /is gone/);
		assert.deepEqual(inboxIndexes(runDir(handle, fixture.env).dir), inboxBefore);
	} finally {
		fixture.cleanup();
	}
});

test("rex_stop collects a restarted child's last snapshot as unconfirmed and removes it", async () => {
	// A unique endpoint keeps an earlier fixture's cached validation out of this one.
	const fixture = setup("parent-1", { endpoint: `unix:///tmp/fake-rex-restart-stop-${process.pid}.sock` });
	const parent = tools(fixture.env, fixture.dir, "parent-1", { finalizationTimeoutMs: 100 });
	try {
		await parent.start();
		const spawned = await parent.execute("rex_spawn", {
			prompt: "work",
			name: "restart-stop",
			extraEnv: { FAKE_PI_STOP: "ignore" },
		});
		const handle = spawnedHandle(spawned);
		await waitForStatus(fixture.env, handle, "idle");
		const run = runDir(handle, fixture.env);
		const durable = JSON.parse(readFileSync(run.snapshotPath(), "utf8"));
		assert.equal(durable.final, false, "the child has not published a final snapshot");

		// Warm the read-path validation cache with the old instance before restart.
		const before = await parent.execute("rex_status", { handle });
		assert.equal(before.details.processState, "running");

		await restartFakeRex(fixture.env);

		const stopped = await parent.execute("rex_stop", { handle, remove: true });
		assert.equal(stopped.isError, undefined, stopped.content[0]?.text);
		assert.equal(stopped.details.runs[0].final, false);
		assert.equal(stopped.details.runs[0].finalization, "unconfirmed");
		assert.deepEqual(stopped.usage, durable.usage, "the durable non-final snapshot is collected without an invented delta");
		assert.equal(existsSync(run.dir), false, "records are removed after the terminal observation");
	} finally {
		fixture.cleanup();
	}
});

test("rex_stop leaves a malformed restarted snapshot untouched", async () => {
	const fixture = setup("parent-1", { endpoint: `unix:///tmp/fake-rex-restart-malformed-${process.pid}.sock` });
	const parent = tools(fixture.env, fixture.dir, "parent-1", { finalizationTimeoutMs: 100 });
	try {
		await parent.start();
		const spawned = await parent.execute("rex_spawn", {
			prompt: "work",
			name: "restart-malformed",
			extraEnv: { FAKE_PI_STOP: "ignore" },
		});
		const handle = spawnedHandle(spawned);
		await waitForStatus(fixture.env, handle, "idle");
		await restartFakeRex(fixture.env);

		const run = runDir(handle, fixture.env);
		const original = readFileSync(run.snapshotPath(), "utf8");
		writeFileSync(run.snapshotPath(), "not-json\n");
		const malformed = await parent.execute("rex_stop", { handle, remove: true });
		assert.equal(malformed.isError, true);
		assert.equal(readFileSync(run.snapshotPath(), "utf8"), "not-json\n", "a malformed snapshot is never discarded");
		assert.equal(existsSync(run.dir), true);

		// The same terminal path still finishes once the durable snapshot is valid.
		writeFileSync(run.snapshotPath(), original);
		const retried = await parent.execute("rex_stop", { handle, remove: true });
		assert.equal(retried.isError, undefined, retried.content[0]?.text);
		assert.equal(retried.details.runs[0].final, false);
		assert.equal(retried.details.runs[0].finalization, "unconfirmed");
		assert.equal(existsSync(run.dir), false);
	} finally {
		fixture.cleanup();
	}
});

test("send delivery modes produce the same inbox semantics through rex_send and the CLI", async () => {
	const fixture = setup();
	const parent = tools(fixture.env, fixture.dir);
	try {
		await parent.start();
		const toolSpawn = await parent.execute("rex_spawn", { prompt: "first task", name: "send-tool" });
		const toolHandle = spawnedHandle(toolSpawn);
		const cliSpawn = await cli(fixture.env, spawnArgs(fixture, "send-cli", "first task"));
		assert.equal(cliSpawn.code, 0, cliSpawn.stderr);
		const cliHandle = JSON.parse(cliSpawn.stdout).handle as string;
		await waitForStatus(fixture.env, toolHandle, "idle");
		await waitForStatus(fixture.env, cliHandle, "idle");

		// An idle run starts a new turn: auto and explicit steer agree.
		const toolIdle = await parent.execute("rex_send", { handle: toolHandle, message: "idle auto" });
		assert.equal(toolIdle.isError, undefined, toolIdle.content[0]?.text);
		const cliIdle = await cli(fixture.env, ["send", cliHandle, "idle auto", "--json"]);
		assert.equal(cliIdle.code, 0, cliIdle.stderr);
		const toolIdleResult = JSON.parse(toolIdle.content[0]?.text ?? "");
		const cliIdleResult = JSON.parse(cliIdle.stdout);
		assert.deepEqual(toolIdleResult, cliIdleResult);
		assert.deepEqual(inboxPayload(fixture.env, toolHandle, toolIdleResult.message), inboxPayload(fixture.env, cliHandle, cliIdleResult.message));
		assert.deepEqual(inboxPayload(fixture.env, toolHandle, toolIdleResult.message), { message: "idle auto", delivery: "auto" });

		// A busy run separates steer, follow-up and interrupt exactly the same way.
		const busyToolSpawn = await parent.execute("rex_spawn", {
			prompt: "busy task",
			name: "send-busy-tool",
			extraEnv: { FAKE_PI_DELAY_MS: "30000" },
		});
		const busyTool = spawnedHandle(busyToolSpawn);
		const busyCliSpawn = await cli(fixture.env, spawnArgs(fixture, "send-busy-cli", "busy task", ["--env", "FAKE_PI_DELAY_MS=30000"]));
		assert.equal(busyCliSpawn.code, 0, busyCliSpawn.stderr);
		const busyCli = JSON.parse(busyCliSpawn.stdout).handle as string;
		await waitForStatus(fixture.env, busyTool, "busy");
		await waitForStatus(fixture.env, busyCli, "busy");

		const cases: { text: string; tool: Record<string, unknown>; cli: string[]; expected: string }[] = [
			{ text: "busy auto", tool: { delivery: "auto" }, cli: ["--json"], expected: "auto" },
			{ text: "busy steer", tool: { delivery: "steer" }, cli: ["--steer", "--json"], expected: "steer" },
			{ text: "busy queue", tool: { delivery: "queue" }, cli: ["--queue", "--json"], expected: "followUp" },
			{ text: "busy follow-up", tool: { delivery: "queue" }, cli: ["--follow-up", "--json"], expected: "followUp" },
			{ text: "busy interrupt", tool: { delivery: "interrupt" }, cli: ["--interrupt", "--json"], expected: "interrupt" },
		];
		for (const entry of cases) {
			const toolSent = await parent.execute("rex_send", { handle: busyTool, message: entry.text, ...entry.tool });
			assert.equal(toolSent.isError, undefined, toolSent.content[0]?.text);
			const cliSent = await cli(fixture.env, ["send", busyCli, entry.text, ...entry.cli]);
			assert.equal(cliSent.code, 0, cliSent.stderr);
			const toolResult = JSON.parse(toolSent.content[0]?.text ?? "");
			const cliResult = JSON.parse(cliSent.stdout);
			assert.deepEqual(toolResult, cliResult, entry.text);
			assert.equal(cliResult.delivery, entry.expected);
			assert.equal(cliResult.queuedBehindRunningTurn, entry.expected === "auto" || entry.expected === "followUp");
			assert.deepEqual(inboxPayload(fixture.env, busyTool, toolResult.message), { message: entry.text, delivery: entry.expected });
			assert.deepEqual(inboxPayload(fixture.env, busyTool, toolResult.message), inboxPayload(fixture.env, busyCli, cliResult.message));
		}
	} finally {
		fixture.cleanup();
	}
});

test("wait returns the same lifecycle outcome through both surfaces, and only the tool reports observed Usage", async () => {
	const fixture = setup();
	const parent = tools(fixture.env, fixture.dir);
	try {
		await parent.start();
		const spawned = await parent.execute("rex_spawn", { prompt: "answer this", name: "wait-idle" });
		const handle = spawnedHandle(spawned);
		await waitForStatus(fixture.env, handle, "idle");

		const toolWait = await parent.execute("rex_wait", { handles: [handle], timeoutMs: 20_000 });
		assert.equal(toolWait.isError, undefined, toolWait.content[0]?.text);
		const payload = JSON.parse(toolWait.content[0]?.text ?? "");
		const [toolOutcome] = payload.outcomes;
		assert.equal(toolOutcome.outcome, "idle");

		const cliWait = await cli(fixture.env, ["wait", handle, "--for", "20s", "--json"]);
		assert.equal(cliWait.code, 0, `${cliWait.stdout}\n${cliWait.stderr}`);
		const [cliOutcome] = JSON.parse(cliWait.stdout);
		assert.deepEqual(toolOutcome, cliOutcome);

		// Only the parent tool observes usage: the CLI stays lifecycle-only.
		assert.equal(toolWait.usage?.totalTokens, 15);
		assert.equal(toolWait.details.kind, "observation");
		assert.equal(toolWait.details.runs[0].final, false);
		assert.ok(!Object.hasOwn(cliOutcome, "usage"));
		assert.ok(!Object.hasOwn(cliOutcome, "details"));

		// A deadline is a timeout on both surfaces; the tool still observes.
		const busySpawn = await parent.execute("rex_spawn", {
			prompt: "slow work",
			name: "wait-busy",
			extraEnv: { FAKE_PI_DELAY_MS: "30000" },
		});
		const busy = spawnedHandle(busySpawn);
		await waitForStatus(fixture.env, busy, "busy");
		const toolTimeout = await parent.execute("rex_wait", { handles: [busy], timeoutMs: 400 });
		assert.equal(toolTimeout.isError, undefined, toolTimeout.content[0]?.text);
		const [toolTimedOut] = JSON.parse(toolTimeout.content[0]?.text ?? "").outcomes;
		assert.equal(toolTimedOut.outcome, "timeout");
		const cliTimeout = await cli(fixture.env, ["wait", busy, "--for", "0.4s", "--json"]);
		assert.equal(cliTimeout.code, 1, `${cliTimeout.stdout}\n${cliTimeout.stderr}`);
		const [cliTimedOut] = JSON.parse(cliTimeout.stdout);
		assert.deepEqual(toolTimedOut, cliTimedOut);
		assert.equal(toolTimeout.usage?.totalTokens, 6, "the starting snapshot is observed after a timeout");
		assert.ok(!Object.hasOwn(cliTimedOut, "usage"));

		// A process that ends before its first turn is the same failure outcome.
		const quitterSpawn = await parent.execute("rex_spawn", {
			prompt: "quit now",
			name: "wait-quitter",
			extraEnv: { FAKE_PI_MODE: "exit0" },
		});
		const quitter = spawnedHandle(quitterSpawn);
		const toolQuit = await parent.execute("rex_wait", { handles: [quitter], timeoutMs: 20_000 });
		assert.equal(toolQuit.isError, undefined, toolQuit.content[0]?.text);
		const quitPayload = JSON.parse(toolQuit.content[0]?.text ?? "");
		const [toolExited] = quitPayload.outcomes;
		assert.equal(toolExited.outcome, "exited");
		assert.equal(toolExited.processExitCode, 0);
		assert.equal(toolExited.turn, 0);
		const cliQuit = await cli(fixture.env, ["wait", quitter, "--for", "20s", "--json"]);
		assert.equal(cliQuit.code, 1, `${cliQuit.stdout}\n${cliQuit.stderr}`);
		const [cliExited] = JSON.parse(cliQuit.stdout);
		assert.deepEqual(toolExited, cliExited);
		// Zero-observed-Usage bookkeeping is a tool diagnostic, not a usage claim.
		assert.equal(toolQuit.usage, undefined);
		assert.equal(quitPayload.diagnostics[0].handle, quitter);
		assert.equal(quitPayload.diagnostics[0].snapshot, "missing");
		assert.equal(quitPayload.diagnostics[0].finalization, "unconfirmed");
		assert.ok(!JSON.stringify(cliExited).includes("diagnostics"));
	} finally {
		fixture.cleanup();
	}
});

test("accounting-aware rex_stop finalizes and observes before removal, while CLI stop stays a management operation", async () => {
	const fixture = setup();
	const parent = tools(fixture.env, fixture.dir);
	try {
		await parent.start();
		const toolSpawn = await parent.execute("rex_spawn", { prompt: "stop me", name: "stop-tool" });
		const toolHandle = spawnedHandle(toolSpawn);
		const cliSpawn = await cli(fixture.env, spawnArgs(fixture, "stop-cli", "stop me"));
		assert.equal(cliSpawn.code, 0, cliSpawn.stderr);
		const cliHandle = JSON.parse(cliSpawn.stdout).handle as string;
		await waitForStatus(fixture.env, toolHandle, "idle");
		await waitForStatus(fixture.env, cliHandle, "idle");

		const stopped = await parent.execute("rex_stop", { handle: toolHandle, remove: true });
		assert.equal(stopped.isError, undefined, stopped.content[0]?.text);
		const outcome = JSON.parse(stopped.content[0]?.text ?? "");
		// The legacy model-facing shape is preserved: `stopped` is the lifecycle result.
		assert.deepEqual(outcome.stopped, { handle: toolHandle, stopped: true, removed: true });
		assert.equal(outcome.removed, true);
		// The canonical stop outcome is exposed additively, matching the CLI shape.
		assert.deepEqual(outcome.outcome, { handle: toolHandle, stopped: true, removed: true });
		// Final usage was collected before the records were removed.
		assert.equal(stopped.usage?.totalTokens, 15);
		assert.equal(stopped.usage?.input, 10);
		assert.equal(stopped.usage?.cost.total, 3.3);
		assert.equal(stopped.usage?.cost.totalFromProvider, true);
		assert.equal(stopped.details.kind, "observation");
		assert.equal(stopped.details.runs[0].handle, toolHandle);
		assert.equal(stopped.details.runs[0].final, true);
		assert.equal(existsSync(runDir(toolHandle, fixture.env).dir), false, "accounting-aware removal deletes the records");

		const cliStopped = await cli(fixture.env, ["stop", cliHandle, "--remove", "--json"]);
		assert.equal(cliStopped.code, 0, cliStopped.stderr);
		const [cliOutcome] = JSON.parse(cliStopped.stdout);
		assert.deepEqual(Object.keys(cliOutcome).sort(), ["handle", "removed", "stopped"]);
		assert.equal(cliOutcome.handle, cliHandle);
		assert.equal(cliOutcome.stopped, true);
		assert.equal(cliOutcome.removed, true);
		assert.equal(existsSync(runDir(cliHandle, fixture.env).dir), false);
	} finally {
		fixture.cleanup();
	}
});

test("rex_stop refuses removal without a final snapshot while CLI stop still removes the same management-only run", async () => {
	const fixture = setup();
	const parent = tools(fixture.env, fixture.dir, "parent-1", { finalizationTimeoutMs: 200 });
	try {
		await parent.start();
		const toolSpawn = await parent.execute("rex_spawn", {
			prompt: "unpublishable usage",
			name: "no-snapshot-tool",
			extraEnv: { FAKE_PI_USAGE: "none" },
		});
		const toolHandle = spawnedHandle(toolSpawn);
		const cliSpawn = await cli(fixture.env, spawnArgs(fixture, "no-snapshot-cli", "unpublishable usage", ["--env", "FAKE_PI_USAGE=none"]));
		assert.equal(cliSpawn.code, 0, cliSpawn.stderr);
		const cliHandle = JSON.parse(cliSpawn.stdout).handle as string;
		await waitForStatus(fixture.env, toolHandle, "idle");
		await waitForStatus(fixture.env, cliHandle, "idle");

		const refused = await parent.execute("rex_stop", { handle: toolHandle, remove: true });
		assert.equal(refused.isError, true);
		assert.match(refused.content[0]?.text ?? "", /final usage snapshot/);
		const toolRun = runDir(toolHandle, fixture.env);
		assert.equal(existsSync(toolRun.dir), true, "accounting-aware stop keeps the records");
		assert.equal(existsSync(toolRun.snapshotPath()), false);
		assert.equal(required(toolRun.record(), "the retained run record").usageFinalizationRequired, true);

		const cliStopped = await cli(fixture.env, ["stop", cliHandle, "--remove", "--json"]);
		assert.equal(cliStopped.code, 0, `${cliStopped.stdout}\n${cliStopped.stderr}`);
		const [cliOutcome] = JSON.parse(cliStopped.stdout);
		assert.equal(cliOutcome.removed, true, "CLI stop is management-only and needs no final snapshot");
		assert.equal(existsSync(runDir(cliHandle, fixture.env).dir), false);
	} finally {
		fixture.cleanup();
	}
});

test("tool error results and CLI exit codes follow their host conventions for the same failure", async () => {
	const fixture = setup();
	const parent = tools(fixture.env, fixture.dir);
	try {
		await parent.start();

		const toolMissing = await parent.execute("rex_status", { handle: "missing" });
		assert.equal(toolMissing.isError, true);
		assert.match(toolMissing.content[0]?.text ?? "", /no rex subagent with handle missing/);
		const cliMissing = await cli(fixture.env, ["status", "missing"]);
		assert.equal(cliMissing.code, 1);
		assert.match(cliMissing.stderr, /no rex subagent with handle missing/);

		const toolWaitMissing = await parent.execute("rex_wait", { handles: ["missing"], timeoutMs: 100 });
		assert.equal(toolWaitMissing.isError, true);
		assert.match(toolWaitMissing.content[0]?.text ?? "", /no Rex subagent with handle missing/);
		const cliWaitMissing = await cli(fixture.env, ["wait", "missing", "--json"]);
		assert.equal(cliWaitMissing.code, 1, "an unmanageable handle is a failed wait outcome");

		const usage = await cli(fixture.env, ["nonsense"]);
		assert.equal(usage.code, 2);
		assert.match(usage.stderr, /unknown command/);

		// Nesting is refused before any record exists, on both surfaces.
		const nestedEnv = { ...fixture.env, PI_REX_SUBAGENT_HANDLE: "outer-handle" };
		const nested = tools(nestedEnv, fixture.dir);
		await nested.start();
		const toolNested = await nested.execute("rex_spawn", { prompt: "nested work" });
		assert.equal(toolNested.isError, true);
		assert.match(toolNested.content[0]?.text ?? "", /nested rex subagents are disabled/);
		const cliNested = await cli(nestedEnv, ["spawn", "--name", "nested", "--cwd", fixture.dir, "--prompt", "nested work", "--json"]);
		assert.equal(cliNested.code, 2);
		assert.match(cliNested.stderr, /nested rex subagents are disabled/);
		assert.deepEqual(listRecords(fixture.env), [], "a refused nested spawn leaves no run record");

		// allowNested is a shared spawn option, not a tool-only bypass.
		const allowed = await nested.execute("rex_spawn", { prompt: "intended recursion", name: "allowed", allowNested: true });
		assert.equal(allowed.isError, undefined, allowed.content[0]?.text);
	} finally {
		fixture.cleanup();
	}
});

test("CLI-created runs need adoption before observation, and other-parent runs stay refused", async () => {
	const fixture = setup();
	const parent = tools(fixture.env, fixture.dir);
	try {
		await parent.start();
		const cliSpawn = await cli(fixture.env, spawnArgs(fixture, "cli-created", "first task"));
		assert.equal(cliSpawn.code, 0, cliSpawn.stderr);
		const cliHandle = JSON.parse(cliSpawn.stdout).handle as string;
		await waitForStatus(fixture.env, cliHandle, "idle");

		const unadopted = await parent.execute("rex_observe", { handles: [cliHandle] });
		assert.equal(unadopted.isError, true);
		assert.match(unadopted.content[0]?.text ?? "", /no spawn or adoption baseline/);
		const unavailable = await parent.execute("rex_wait", { handles: [cliHandle], timeoutMs: 1000 });
		assert.equal(unavailable.isError, true);
		assert.match(unavailable.content[0]?.text ?? "", /baseline/);

		const adopted = await parent.execute("rex_adopt", { handle: cliHandle });
		assert.equal(adopted.isError, undefined, adopted.content[0]?.text);
		assert.equal(adopted.details.kind, "adoption");
		assert.equal(adopted.details.runs[0].handle, cliHandle);
		assert.ok(adopted.details.runs[0].sequence >= 1);
		assert.equal(adopted.usage, undefined, "adoption charges none of the pre-adoption work");

		const observed = await parent.execute("rex_observe", { handles: [cliHandle] });
		assert.equal(observed.isError, undefined, observed.content[0]?.text);
		assert.equal(observed.details.kind, "observation");
		assert.equal(observed.usage, undefined, "an unchanged snapshot charges nothing");

		// Sending needs ownership, not a baseline: a same-parent CLI run is usable.
		const sent = await parent.execute("rex_send", { handle: cliHandle, message: "follow up" });
		assert.equal(sent.isError, undefined, sent.content[0]?.text);

		writeRecord(foreignRecord("foreign-run", "other-parent"), fixture.env);
		const foreignSend = await parent.execute("rex_send", { handle: "foreign-run", message: "hello" });
		assert.equal(foreignSend.isError, true);
		assert.match(foreignSend.content[0]?.text ?? "", /not owned by this parent session/);
		const foreignWait = await parent.execute("rex_wait", { handles: ["foreign-run"], timeoutMs: 100 });
		assert.equal(foreignWait.isError, true);
		assert.match(foreignWait.content[0]?.text ?? "", /belongs to a different parent session/);
		const foreignAdopt = await parent.execute("rex_adopt", { handle: "foreign-run" });
		assert.equal(foreignAdopt.isError, true);
		assert.match(foreignAdopt.content[0]?.text ?? "", /belongs to a different parent session/);
	} finally {
		fixture.cleanup();
	}
});
