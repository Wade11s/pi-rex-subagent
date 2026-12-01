import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { accountingOwnerPath, writeRecord, type RunRecord } from "../src/record.ts";
import { runDir } from "../src/run-dir.ts";
import { registerInspectionTools } from "../src/inspection-tools.ts";
import { shellQuote } from "../src/shell.ts";
import { tempEnv, writeExecutable } from "./helpers.ts";

const here = dirname(fileURLToPath(import.meta.url));
const cliPath = join(here, "..", "src", "cli.ts");

type ToolResult = {
	content: { type: "text"; text: string }[];
	details: any;
	isError?: boolean;
	usage?: unknown;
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
	cleanup: () => void;
}

function setup(): Fixture {
	const temp = tempEnv();
	const previous = new Map<string, string | undefined>();
	for (const key of ["PATH", "HOME", "PI_CODING_AGENT_DIR", "FAKE_REX_STATE"]) previous.set(key, process.env[key]);
	const statePath = join(temp.dir, "rex-state.json");
	writeExecutable(
		join(temp.dir, "bin", "rex"),
		`#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(join(here, "fixtures", "fake-rex.mjs"))} "$@"\n`,
	);
	temp.env.FAKE_REX_STATE = statePath;
	temp.env.PI_SESSION_ID = "parent-1";
	for (const key of ["PATH", "HOME", "PI_CODING_AGENT_DIR", "FAKE_REX_STATE"]) process.env[key] = temp.env[key];
	writeFileSync(
		statePath,
		`${JSON.stringify({
			sessions: ["alpha", "beta"].map((handle) => ({
				session_id: `session:${handle}`,
				label: `rex-${handle}`,
				windows: [{ window_id: `window:${handle}`, label: handle, block_ids: [`block:${handle}`] }],
			})),
			clients: [{ client_id: "client:app", info: { kind: "app", label: "Fake Rex" } }],
			blocks: {},
			pid: {},
		})}\n`,
	);
	return {
		...temp,
		cleanup() {
			temp.cleanup();
			for (const [key, value] of previous) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
		},
	};
}

function record(handle: string, parentSessionId: string): RunRecord {
	return {
		version: 1,
		handle,
		name: handle,
		group: "inspection",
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
		error: "child reported an error",
		stopError: "close was not confirmed",
		createdAt: "2026-01-01T00:00:00.000Z",
		updatedAt: "2026-01-01T00:00:00.000Z",
	};
}

function writeRun(
	env: NodeJS.ProcessEnv,
	handle: string,
	parentSessionId: string,
	options: { turn?: number; messages?: { role: "user" | "assistant"; text: string }[] } = {},
): void {
	writeRecord(record(handle, parentSessionId), env);
	const run = runDir(handle, env);
	run.writeStatus({ state: "idle", turn: options.turn ?? 2 });
	if (options.messages) {
		mkdirSync(run.sessionsDir(), { recursive: true });
		const lines = options.messages.map((message) =>
			JSON.stringify({ type: "message", message: { role: message.role, content: message.text } }),
		);
		writeFileSync(join(run.sessionsDir(), "2026-01-01_session.jsonl"), `${lines.join("\n")}\n`);
	}
}

function harness(env: NodeJS.ProcessEnv, parentSessionId = "parent-1"): (name: string, params: Record<string, unknown>) => Promise<ToolResult> {
	const tools = new Map<string, Tool>();
	const pi = {
		registerTool(tool: Tool) {
			tools.set(tool.name, tool);
		},
	} as unknown as ExtensionAPI;
	registerInspectionTools(pi, { env });
	const ctx = { sessionManager: { getSessionId: () => parentSessionId } } as unknown as ExtensionContext;
	return (name, params) => {
		const tool = tools.get(name);
		assert.ok(tool, `missing tool ${name}`);
		return tool.execute("call-1", params, undefined, undefined, ctx);
	};
}

interface CliResult {
	code: number;
	stdout: string;
	stderr: string;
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

function handlesOf(result: ToolResult): string[] {
	return result.details.map((run: { handle: string }) => run.handle).sort();
}

test("rex_list defaults to the current parent and all: true lists every parent", async () => {
	const fixture = setup();
	try {
		writeRun(fixture.env, "alpha", "parent-1");
		writeRun(fixture.env, "beta", "parent-2");
		const execute = harness(fixture.env);

		const current = await execute("rex_list", {});
		assert.equal(current.isError, undefined);
		assert.deepEqual(handlesOf(current), ["alpha"]);

		const all = await execute("rex_list", { all: true });
		assert.equal(all.isError, undefined);
		assert.deepEqual(handlesOf(all), ["alpha", "beta"]);

		const currentCli = await cli(fixture.env, ["list", "--json"]);
		assert.equal(currentCli.code, 0, currentCli.stderr);
		assert.deepEqual(current.details, JSON.parse(currentCli.stdout));

		const allCli = await cli(fixture.env, ["list", "--all", "--json"]);
		assert.equal(allCli.code, 0, allCli.stderr);
		assert.deepEqual(all.details, JSON.parse(allCli.stdout));
	} finally {
		fixture.cleanup();
	}
});

test("rex_status returns the canonical detail and matches CLI JSON", async () => {
	const fixture = setup();
	try {
		writeRun(fixture.env, "alpha", "parent-1", { turn: 3 });
		const execute = harness(fixture.env);

		const result = await execute("rex_status", { handle: "alpha" });
		assert.equal(result.isError, undefined);
		const detail = result.details;
		assert.equal(detail.handle, "alpha");
		assert.equal(detail.state, "exited");
		assert.equal(detail.agentState, "idle");
		assert.equal(detail.processState, "exited");
		assert.equal(detail.processExitCode, 0);
		assert.equal(detail.turn, 3);
		assert.equal(detail.error, "child reported an error");
		assert.equal(detail.stopError, "close was not confirmed");
		assert.match(result.content[0].text, /"processExitCode": 0/);

		const status = await cli(fixture.env, ["status", "alpha", "--json"]);
		assert.equal(status.code, 0, status.stderr);
		assert.deepEqual(detail, JSON.parse(status.stdout));

		const missing = await execute("rex_status", { handle: "missing" });
		assert.equal(missing.isError, true);
		assert.match(missing.content[0].text, /no rex subagent with handle missing/);
	} finally {
		fixture.cleanup();
	}
});

test("rex_logs reads a full transcript and a tail that match CLI JSON", async () => {
	const fixture = setup();
	try {
		const messages = Array.from({ length: 20 }, (_, index) => [
			{ role: "user" as const, text: `task ${index + 1}` },
			{ role: "assistant" as const, text: `answer ${index + 1}` },
		]).flat();
		writeRun(fixture.env, "alpha", "parent-1", { messages });
		const execute = harness(fixture.env);

		const full = await execute("rex_logs", { handle: "alpha" });
		assert.equal(full.isError, undefined);
		assert.match(full.content[0].text, /=== prompt 1 ===\ntask 1/);
		assert.match(full.content[0].text, /=== answer 20 ===\nanswer 20/);
		assert.equal(full.details.handle, "alpha");
		assert.equal(full.details.messages.length, 40);
		assert.equal(full.details.tail, undefined);
		assert.equal(full.details.text, full.content[0].text);

		const fullCli = await cli(fixture.env, ["logs", "alpha", "--json"]);
		assert.equal(fullCli.code, 0, fullCli.stderr);
		assert.deepEqual(full.details, JSON.parse(fullCli.stdout));
		const fullText = await cli(fixture.env, ["logs", "alpha"]);
		assert.equal(fullText.stdout, full.content[0].text);

		const tail = await execute("rex_logs", { handle: "alpha", tail: 4 });
		assert.equal(tail.isError, undefined);
		assert.equal(tail.details.tail, 4);
		assert.equal(tail.details.text, "\n=== answer 20 ===\nanswer 20\n");
		assert.deepEqual(tail.details.messages, [{ role: "assistant", turn: 20, text: "answer 20" }]);
		assert.doesNotMatch(tail.content[0].text, /answer 18/);

		const tailCli = await cli(fixture.env, ["logs", "alpha", "--tail", "4", "--json"]);
		assert.equal(tailCli.code, 0, tailCli.stderr);
		assert.deepEqual(tail.details, JSON.parse(tailCli.stdout));
		const tailPlain = await cli(fixture.env, ["logs", "alpha", "--tail", "4"]);
		assert.equal(tailPlain.stdout, tail.content[0].text);

		// The legacy window counts the trailing newline segment, so tail 1 is empty
		// and tail 2 keeps the last visible line and its message.
		const empty = await execute("rex_logs", { handle: "alpha", tail: 1 });
		assert.equal(empty.isError, undefined);
		assert.equal(empty.details.text, "");
		assert.deepEqual(empty.details.messages, []);
		const edge = await execute("rex_logs", { handle: "alpha", tail: 2 });
		assert.equal(edge.isError, undefined);
		assert.equal(edge.details.text, "answer 20\n");
		assert.deepEqual(edge.details.messages, [{ role: "assistant", turn: 20, text: "answer 20" }]);

		for (const tailValue of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
			const invalid = await execute("rex_logs", { handle: "alpha", tail: tailValue });
			assert.equal(invalid.isError, true, `tail ${tailValue} must be rejected`);
			assert.match(invalid.content[0].text, /positive integer/);
		}
	} finally {
		fixture.cleanup();
	}
});

test("a tail keeps a straddling message whole when it contributes visible text", async () => {
	const fixture = setup();
	try {
		writeRun(fixture.env, "alpha", "parent-1", {
			messages: [
				{ role: "user", text: "task" },
				{ role: "assistant", text: "line one\nline two\nline three" },
			],
		});
		const execute = harness(fixture.env);
		const tail = await execute("rex_logs", { handle: "alpha", tail: 3 });
		assert.equal(tail.isError, undefined);
		assert.equal(tail.details.text, "line two\nline three\n");
		assert.deepEqual(tail.details.messages, [
			{ role: "assistant", turn: 1, text: "line one\nline two\nline three" },
		]);

		const tailCli = await cli(fixture.env, ["logs", "alpha", "--tail", "3", "--json"]);
		assert.equal(tailCli.code, 0, tailCli.stderr);
		assert.deepEqual(tail.details, JSON.parse(tailCli.stdout));
	} finally {
		fixture.cleanup();
	}
});

test("inspection tools do not observe usage or mutate run records", async () => {
	const fixture = setup();
	try {
		writeRun(fixture.env, "alpha", "parent-1", {
			messages: [
				{ role: "user", text: "task" },
				{ role: "assistant", text: "answer" },
			],
		});
		const run = runDir("alpha", fixture.env);
		const recordBefore = readFileSync(run.recordPath(), "utf8");
		const statusBefore = readFileSync(run.statusPath(), "utf8");
		const execute = harness(fixture.env);

		for (const [name, params] of [
			["rex_list", {}],
			["rex_status", { handle: "alpha" }],
			["rex_logs", { handle: "alpha" }],
		] as const) {
			const result = await execute(name, params);
			assert.equal(result.isError, undefined);
			assert.equal(result.usage, undefined, `${name} must not report Usage`);
		}

		assert.equal(readFileSync(run.recordPath(), "utf8"), recordBefore);
		assert.equal(readFileSync(run.statusPath(), "utf8"), statusBefore);
		assert.equal(existsSync(accountingOwnerPath("alpha", fixture.env)), false, "inspection must not claim accounting ownership");
	} finally {
		fixture.cleanup();
	}
});
