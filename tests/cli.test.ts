import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readlinkSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import test from "node:test";
import { shellQuote } from "../src/shell.ts";
import { inboxIndexes, inboxPath } from "../src/inbox.ts";
import { runDir } from "../src/run-dir.ts";
import { required, restartFakeRex, tempEnv, writeExecutable } from "./helpers.ts";

const here = dirname(fileURLToPath(import.meta.url));
const cliPath = join(here, "..", "src", "cli.ts");

interface CliResult {
	code: number;
	stdout: string;
	stderr: string;
}

interface Env {
	env: NodeJS.ProcessEnv;
	dir: string;
	statePath: string;
	piLog: string;
	cleanup: () => void;
}

function setup(): Env {
	const temp = tempEnv();
	const statePath = join(temp.dir, "rex-state.json");
	const piLog = join(temp.dir, "pi.log");
	writeExecutable(
		join(temp.dir, "bin", "rex"),
		`#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(join(here, "fixtures", "fake-rex.mjs"))} "$@"\n`,
	);
	writeExecutable(
		join(temp.dir, "bin", "pi"),
		`#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(join(here, "fixtures", "fake-pi-tui.mjs"))} "$@"\n`,
	);
	temp.env.FAKE_REX_STATE = statePath;
	return { ...temp, statePath, piLog };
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

/** Rewrite the fake server's state, as a Rex-side change would. */
function editState(fixture: Env, change: (state: Record<string, any>) => void): void {
	const state = JSON.parse(readFileSync(fixture.statePath, "utf8"));
	change(state);
	writeFileSync(fixture.statePath, `${JSON.stringify(state, null, 2)}\n`);
}

/** Kill any child the fake server started but can no longer close. */
function killStatePids(fixture: Env): void {
	if (!existsSync(fixture.statePath)) return;
	const state = JSON.parse(readFileSync(fixture.statePath, "utf8"));
	for (const pid of Object.values(state.pid ?? {}) as number[]) {
		try {
			process.kill(pid, "SIGTERM");
		} catch {
			// Already gone.
		}
	}
}

function spawnArgs(fixture: Env, name: string, prompt: string, extra: string[] = []): string[] {
	return [
		"spawn",
		"--name",
		name,
		"--cwd",
		fixture.dir,
		"--prompt",
		prompt,
		"--env",
		`FAKE_PI_LOG=${fixture.piLog}`,
		...extra,
		"--json",
	];
}

test("cli end to end: spawn, wait, logs, send, stop over a fake Rex server", async () => {
	const fixture = setup();
	try {
		const spawnedResult = await cli(fixture.env, spawnArgs(fixture, "alpha", "first task", ["--model", "xai/grok-4.7", "--thinking", "high"]));
		assert.equal(spawnedResult.code, 0, spawnedResult.stderr);
		const spawned = JSON.parse(spawnedResult.stdout);
		assert.match(spawned.handle, /^[0-9a-f]{6}$/);
		assert.match(spawned.sessionId, /^session:/);

		const wait = await cli(fixture.env, ["wait", spawned.handle, "--for", "20s", "--json"]);
		assert.equal(wait.code, 0, `${wait.stdout}\n${wait.stderr}`);
		const [waited] = JSON.parse(wait.stdout);
		assert.equal(waited.outcome, "idle");
		assert.equal(waited.turn, 1);
		assert.equal(waited.agentState, "idle");
		assert.equal(waited.processExitCode, null, "the process is alive while idle");

		const metadata = required(runDir(spawned.handle, fixture.env).record(), "the run record");
		assert.equal(metadata.launchArgs.filter((arg: string) => arg === "--use-theme").length, 1);
		assert.equal(metadata.launchArgs[metadata.launchArgs.indexOf("--use-theme") + 1], "dark");

		// The child runs as a TUI with the child extension, not in print or RPC mode.
		assert.match(readFileSync(fixture.piLog, "utf8"), /START\|alpha — grok-4\.7:high/);
		// The launcher must not touch Pi's OSC 7501 reporting.
		const childScript = readFileSync(join(runDir(spawned.handle, fixture.env).dir, "child.sh"), "utf8");
		assert.ok(!childScript.includes("PI_PROGRAM_STATUS"), "the protocol must stay on");
		assert.ok(!childScript.includes("REX_SUBAGENT_REX"), "the launcher hands the child no Rex binary path");
		assert.match(childScript, /unset REX_SESSION REX_BLOCK REX_CLIENT/);
		// The child must not be able to report a Program Resume command, so Rex
		// never restores it as a Pi; `exec` keeps the exit-code semantics.
		assert.match(childScript, /^unset .*\bOSC7577_TOKEN\b/m);
		assert.match(childScript, /^exec /m);

		const logs = await cli(fixture.env, ["logs", spawned.handle]);
		assert.match(logs.stdout, /=== prompt 1 ===\nfirst task/);
		assert.match(logs.stdout, /=== answer 1 ===\nfake answer/);

		const status = await cli(fixture.env, ["status", spawned.handle, "--json"]);
		assert.equal(status.code, 0, status.stderr);
		const parsedStatus = JSON.parse(status.stdout);
		assert.equal(parsedStatus.state, "idle");
		assert.equal(parsedStatus.name, "alpha");

		const sent = await cli(fixture.env, ["send", spawned.handle, "second task", "--json"]);
		assert.equal(sent.code, 0, sent.stderr);
		assert.deepEqual(JSON.parse(sent.stdout), { message: 2, delivery: "auto", queuedBehindRunningTurn: false, unconfirmed: false });
		const inbox = inboxPath(runDir(spawned.handle, fixture.env).dir, 2);
		assert.deepEqual(JSON.parse(readFileSync(inbox, "utf8")), { message: "second task", delivery: "auto" });

		const steered = await cli(fixture.env, ["send", spawned.handle, "--steer", "change course", "--json"]);
		assert.deepEqual(JSON.parse(steered.stdout), { message: 3, delivery: "steer", queuedBehindRunningTurn: false, unconfirmed: false });

		const queued = await cli(fixture.env, ["send", spawned.handle, "--queue", "after this turn", "--json"]);
		assert.deepEqual(JSON.parse(queued.stdout), { message: 4, delivery: "followUp", queuedBehindRunningTurn: false, unconfirmed: false });
		const interrupted = await cli(fixture.env, ["send", spawned.handle, "--interrupt", "replace this task", "--json"]);
		assert.deepEqual(JSON.parse(interrupted.stdout), { message: 5, delivery: "interrupt", queuedBehindRunningTurn: false, unconfirmed: false });
		assert.deepEqual(JSON.parse(readFileSync(inboxPath(runDir(spawned.handle, fixture.env).dir, 5), "utf8")), {
			message: "replace this task",
			delivery: "interrupt",
		});
		const textSent = await cli(fixture.env, ["send", spawned.handle, "--interrupt", "replace again"]);
		assert.equal(textSent.code, 0, textSent.stderr);
		assert.match(textSent.stdout, /message 6 queued \(delivery: interrupt\)/);

		const listed = await cli(fixture.env, ["list", "--all", "--json"]);
		assert.equal(JSON.parse(listed.stdout).length, 1);

		const stopped = await cli(fixture.env, ["stop", spawned.handle, "--remove", "--json"]);
		assert.equal(stopped.code, 0, stopped.stderr);
		assert.equal(JSON.parse(stopped.stdout)[0].removed, true);
		const after = await cli(fixture.env, ["list", "--all", "--json"]);
		assert.deepEqual(JSON.parse(after.stdout), []);
	} finally {
		fixture.cleanup();
	}
});

test("cli reports a restarted server as gone, refuses messages, and manages the restored tab", async () => {
	const fixture = setup();
	try {
		const spawned = JSON.parse((await cli(fixture.env, spawnArgs(fixture, "alpha", "first task"))).stdout);
		assert.equal((await cli(fixture.env, ["wait", spawned.handle, "--for", "20s", "--json"])).code, 0);

		await restartFakeRex(fixture.env);

		const status = await cli(fixture.env, ["status", spawned.handle, "--json"]);
		assert.equal(status.code, 0, status.stderr);
		const parsed = JSON.parse(status.stdout);
		assert.equal(parsed.state, "gone");
		assert.equal(parsed.processState, "gone");
		assert.equal(parsed.processExitCode, null, "a restart has no real exit code");
		assert.equal(parsed.agentState, "idle", "the stale local turn status is still reported");
		assert.match(parsed.detail, /restarted/);

		const listed = JSON.parse((await cli(fixture.env, ["list", "--all", "--json"])).stdout);
		assert.equal(listed.length, 1);
		assert.equal(listed[0].state, "gone");
		assert.equal(listed[0].processState, "gone");
		assert.equal(listed[0].processExitCode, null);

		// The documented `gone` outcome: wait does not poll and the CLI fails.
		const wait = await cli(fixture.env, ["wait", spawned.handle, "--for", "20s", "--json"]);
		assert.equal(wait.code, 1, `${wait.stdout}\n${wait.stderr}`);
		const [waited] = JSON.parse(wait.stdout);
		assert.equal(waited.outcome, "gone");
		assert.equal(waited.state, "gone");
		assert.equal(waited.processExitCode, null);
		assert.match(waited.detail, /restarted/, "wait alone explains the gone run");

		const inboxBefore = inboxIndexes(runDir(spawned.handle, fixture.env).dir);
		const sent = await cli(fixture.env, ["send", spawned.handle, "into the void", "--json"]);
		assert.equal(sent.code, 1, "a restarted run must never accept a message");
		assert.match(sent.stderr, /is gone/);
		assert.deepEqual(inboxIndexes(runDir(spawned.handle, fixture.env).dir), inboxBefore);

		// open reports the restart instead of presenting the restored shell tab.
		const opened = await cli(fixture.env, ["open", spawned.handle, "--json"]);
		assert.equal(opened.code, 1);
		assert.match(opened.stderr, /restarted/);

		// prune keeps the record because the restored window still exists.
		const pruned = await cli(fixture.env, ["prune", "--json"]);
		assert.equal(pruned.code, 0, pruned.stderr);
		assert.deepEqual(JSON.parse(pruned.stdout), { removed: [], kept: 1 });
		assert.equal(existsSync(runDir(spawned.handle, fixture.env).dir), true);

		// stop closes the restored tab and confirms the stop before removal.
		const stopped = await cli(fixture.env, ["stop", spawned.handle, "--remove", "--json"]);
		assert.equal(stopped.code, 0, stopped.stderr);
		const [stopResult] = JSON.parse(stopped.stdout);
		assert.equal(stopResult.stopped, true);
		assert.equal(stopResult.removed, true);
		assert.equal(existsSync(runDir(spawned.handle, fixture.env).dir), false);
	} finally {
		// Removing the run directories makes the fake children exit on their own.
		fixture.cleanup();
	}
});

test("the fake Rex restart helper reports why a restart failed", async () => {
	// The fixture refuses to run without its state file. The helper must surface
	// that instead of only an exit code, and it must never hang a suite.
	await assert.rejects(
		() => restartFakeRex({ FAKE_REX_STATE: "" }),
		(error: unknown) => error instanceof Error && /FAKE_REX_STATE is not set/.test(error.message),
	);
});

test("cli logs --json returns a structured transcript and keeps the text output", async () => {
	const fixture = setup();
	try {
		const spawned = JSON.parse((await cli(fixture.env, spawnArgs(fixture, "alpha", "first task"))).stdout);
		assert.equal((await cli(fixture.env, ["wait", spawned.handle, "--for", "20s", "--json"])).code, 0);

		const plain = await cli(fixture.env, ["logs", spawned.handle]);
		assert.equal(plain.stdout, "=== prompt 1 ===\nfirst task\n\n=== answer 1 ===\nfake answer\n");

		const structured = await cli(fixture.env, ["logs", spawned.handle, "--json"]);
		assert.equal(structured.code, 0, structured.stderr);
		assert.deepEqual(JSON.parse(structured.stdout), {
			handle: spawned.handle,
			messages: [
				{ role: "user", turn: 1, text: "first task" },
				{ role: "assistant", turn: 1, text: "fake answer" },
			],
			text: "=== prompt 1 ===\nfirst task\n\n=== answer 1 ===\nfake answer\n",
		});

		const tail = await cli(fixture.env, ["logs", spawned.handle, "--tail", "2", "--json"]);
		assert.equal(tail.code, 0, tail.stderr);
		const plainTail = await cli(fixture.env, ["logs", spawned.handle, "--tail", "2"]);
		const tailed = JSON.parse(tail.stdout);
		assert.equal(tailed.handle, spawned.handle);
		assert.equal(tailed.tail, 2);
		assert.equal(tailed.text, plainTail.stdout, "the structured text matches plain logs --tail");
		assert.deepEqual(tailed.messages, [{ role: "assistant", turn: 1, text: "fake answer" }]);

		// The legacy window includes the trailing newline segment: tail 1 prints
		// nothing and tail 3 keeps the answer header plus its line.
		const empty = await cli(fixture.env, ["logs", spawned.handle, "--tail", "1"]);
		assert.equal(empty.code, 0, empty.stderr);
		assert.equal(empty.stdout, "");
		const emptyJson = JSON.parse((await cli(fixture.env, ["logs", spawned.handle, "--tail", "1", "--json"])).stdout);
		assert.equal(emptyJson.text, "");
		assert.deepEqual(emptyJson.messages, []);
		const header = await cli(fixture.env, ["logs", spawned.handle, "--tail", "3"]);
		assert.equal(header.stdout, "=== answer 1 ===\nfake answer\n");

		await cli(fixture.env, ["stop", spawned.handle, "--remove", "--json"]);
	} finally {
		fixture.cleanup();
	}
});

const SUMMARY_KEYS = [
	"handle",
	"name",
	"group",
	"state",
	"agentState",
	"processState",
	"processExitCode",
	"turn",
	"provider",
	"model",
	"thinking",
	"cwd",
	"sessionId",
	"windowId",
	"blockId",
];

/** Accounting payloads belong to Pi tool results; CLI JSON must never carry them. */
const ACCOUNTING_KEYS = ["usage", "details", "cursors", "runs", "kind", "parentSessionId"];

test("cli logs rejects a --tail that is not a positive integer as usage", async () => {
	const fixture = setup();
	try {
		for (const value of ["0", "-5", "1.5", "abc", "Infinity"]) {
			const result = await cli(fixture.env, ["logs", "missing", `--tail=${value}`]);
			assert.equal(result.code, 2, `--tail ${value} must be a usage error`);
			assert.match(result.stderr, /--tail expects a positive integer/);
		}
	} finally {
		fixture.cleanup();
	}
});

test("cli json exposes the canonical lifecycle shapes without accounting fields", async () => {
	const fixture = setup();
	try {
		const spawn = JSON.parse((await cli(fixture.env, spawnArgs(fixture, "alpha", "first task"))).stdout);
		assert.deepEqual(Object.keys(spawn).sort(), ["blockId", "handle", "name", "reusedBatch", "sessionId", "windowId"]);

		const waited = JSON.parse((await cli(fixture.env, ["wait", spawn.handle, "--for", "20s", "--json"])).stdout);
		assert.equal(waited.length, 1);
		assert.deepEqual(Object.keys(waited[0]).sort(), ["agentState", "handle", "outcome", "processExitCode", "state", "turn"]);

		const listed = JSON.parse((await cli(fixture.env, ["list", "--all", "--json"])).stdout);
		assert.equal(listed.length, 1);
		for (const key of Object.keys(listed[0])) assert.ok(SUMMARY_KEYS.includes(key), `unexpected list field ${key}`);
		for (const key of ["handle", "name", "group", "state", "processState", "processExitCode", "turn", "cwd", "sessionId", "windowId", "blockId"]) {
			assert.ok(Object.hasOwn(listed[0], key), `list entry is missing ${key}`);
		}

		const status = JSON.parse((await cli(fixture.env, ["status", spawn.handle, "--json"])).stdout);
		for (const key of Object.keys(status)) {
			assert.ok([...SUMMARY_KEYS, "detail", "error", "stopError"].includes(key), `unexpected status field ${key}`);
		}
		for (const key of Object.keys(listed[0])) {
			assert.deepEqual(status[key], listed[0][key], `status.${key} matches the list entry`);
		}
		assert.equal(status.state, "idle");

		const send = JSON.parse((await cli(fixture.env, ["send", spawn.handle, "more", "--json"])).stdout);
		assert.deepEqual(Object.keys(send).sort(), ["delivery", "message", "queuedBehindRunningTurn", "unconfirmed"]);

		const stop = JSON.parse((await cli(fixture.env, ["stop", spawn.handle, "--remove", "--json"])).stdout);
		assert.deepEqual(Object.keys(stop[0]).sort(), ["handle", "removed", "stopped"]);

		for (const [name, value] of Object.entries({ spawn, wait: waited[0], list: listed[0], status, send, stop: stop[0] })) {
			for (const key of ACCOUNTING_KEYS) assert.ok(!Object.hasOwn(value ?? {}, key), `${name} must not expose ${key}`);
			assert.ok(!JSON.stringify(value).includes('"usage"'), `${name} must not report usage`);
		}
	} finally {
		fixture.cleanup();
	}
});

test("cli passes an explicit child theme through to Pi", async () => {
	const fixture = setup();
	try {
		const spawnedResult = await cli(fixture.env, spawnArgs(fixture, "alpha", "first task", ["--theme", "system"]));
		assert.equal(spawnedResult.code, 0, spawnedResult.stderr);
		const spawned = JSON.parse(spawnedResult.stdout);
		const metadata = required(runDir(spawned.handle, fixture.env).record(), "the run record");
		assert.equal(metadata.launchArgs.filter((arg: string) => arg === "--use-theme").length, 1);
		assert.equal(metadata.launchArgs[metadata.launchArgs.indexOf("--use-theme") + 1], "system");

		const stopped = await cli(fixture.env, ["stop", spawned.handle, "--remove", "--json"]);
		assert.equal(stopped.code, 0, stopped.stderr);
	} finally {
		fixture.cleanup();
	}
});

test("cli batches parallel agents into one Rex session with model titles", async () => {
	const fixture = setup();
	try {
		const first = await cli(fixture.env, spawnArgs(fixture, "alpha", "one", ["--model", "xai/grok-4.7"]));
		const second = await cli(fixture.env, spawnArgs(fixture, "beta", "two", ["--model", "kimi-coding/k3", "--thinking", "max"]));
		assert.equal(first.code, 0, first.stderr);
		assert.equal(second.code, 0, second.stderr);
		const a = JSON.parse(first.stdout);
		const b = JSON.parse(second.stdout);
		assert.equal(a.sessionId, b.sessionId, "same group must share one session");
		assert.notEqual(a.windowId, b.windowId);
		assert.equal(b.reusedBatch, true);

		const state = JSON.parse(readFileSync(fixture.statePath, "utf8"));
		assert.equal(state.sessions.length, 1);
		assert.equal(state.sessions[0].windows.length, 2);
		assert.deepEqual(
			state.sessions[0].windows.map((window: { label: string }) => window.label),
			["alpha — grok-4.7", "beta — k3:max"],
		);

		const wait = await cli(fixture.env, ["wait", a.handle, b.handle, "--for", "20s", "--json"]);
		assert.equal(wait.code, 0, wait.stdout);
		for (const result of JSON.parse(wait.stdout)) assert.equal(result.outcome, "idle");

		await cli(fixture.env, ["stop", a.handle, b.handle, "--remove", "--json"]);
	} finally {
		fixture.cleanup();
	}
});

test("cli wait --any returns only a settled run while its sibling stays busy", async () => {
	const fixture = setup();
	try {
		const first = JSON.parse((await cli(fixture.env, spawnArgs(fixture, "alpha", "one"))).stdout);
		const second = JSON.parse(
			(await cli(fixture.env, spawnArgs(fixture, "beta", "two", ["--env", "FAKE_PI_DELAY_MS=5000"]))).stdout,
		);
		runDir(first.handle, fixture.env).writeStatus({ state: "idle", turn: 1 });
		runDir(second.handle, fixture.env).writeStatus({ state: "busy", turn: 1 });
		const waited = await cli(fixture.env, ["wait", first.handle, second.handle, "--any", "--for", "2s", "--json"]);
		assert.equal(waited.code, 0, `${waited.stdout}\n${waited.stderr}`);
		const results = JSON.parse(waited.stdout);
		assert.deepEqual(results.map((entry: { handle: string }) => entry.handle), [first.handle]);
		assert.equal(results[0].outcome, "idle");
		await cli(fixture.env, ["stop", first.handle, second.handle, "--remove", "--json"]);
	} finally {
		fixture.cleanup();
	}
});

test("cli reports usage and server failures distinctly", async () => {
	const fixture = setup();
	try {
		const usage = await cli(fixture.env, ["nonsense"]);
		assert.equal(usage.code, 2);
		assert.match(usage.stderr, /unknown command/);

		const missingPrompt = await cli(fixture.env, ["spawn", "--name", "x"]);
		assert.equal(missingPrompt.code, 2);
		assert.match(missingPrompt.stderr, /at least one --prompt or --file/);

		const doctor = await cli(fixture.env, ["doctor", "--json"]);
		assert.equal(doctor.code, 0, doctor.stderr);

		const brokenEnv = { ...fixture.env, PATH: "/nonexistent" };
		const noRex = await cli(brokenEnv, ["doctor", "--json"]);
		assert.equal(noRex.code, 3);
		assert.match(noRex.stderr, /rex/i);
	} finally {
		fixture.cleanup();
	}
});

test("cli doctor reports the fake server", async () => {
	const fixture = setup();
	try {
		const report = await cli(fixture.env, ["doctor", "--json"]);
		assert.equal(report.code, 0, report.stderr);
		const parsed = JSON.parse(report.stdout);
		assert.equal(parsed.endpoint, "unix:///tmp/fake-rex.sock");
		assert.equal(parsed.hostId, "host-fake");
		assert.deepEqual(parsed.apps, ["Fake Rex"]);
		assert.equal(parsed.rexVersion, "1.0.1");
		assert.equal(parsed.apiRevision, 31);
		assert.equal(parsed.version, "1.0.1", "the legacy alias stays in the JSON field set");
		assert.equal(parsed.setup.status, "missing");
		assert.equal(existsSync(join(fixture.dir, "agent", "bin", "rex-subagent")), false, "doctor must not modify the installation");

		const text = await cli(fixture.env, ["doctor"]);
		assert.equal(text.code, 0, text.stderr);
		assert.match(text.stdout, /rex\s+1\.0\.1/);
		assert.match(text.stdout, /API revision 31/);
		assert.match(text.stdout, /endpoint  unix:\/\/\/tmp\/fake-rex\.sock/);
		assert.equal(text.stdout.match(/1\.0\.1/g)?.length, 1, "the Rex version is reported once, not twice");
		assert.doesNotMatch(text.stdout, /^version\s/m, "no second version line");
	} finally {
		fixture.cleanup();
	}
});

test("cli reports a run whose window Rex no longer has as gone through exit code 3", async () => {
	const fixture = setup();
	try {
		const spawned = JSON.parse((await cli(fixture.env, spawnArgs(fixture, "alpha", "one"))).stdout);
		editState(fixture, (state) => {
			state.sessions[0].windows = [];
		});
		// Exit code 3 alone carries the outcome: these words never say "not found".
		const env = { ...fixture.env, FAKE_REX_REWORDED_ERRORS: "1" };
		const status = await cli(env, ["status", spawned.handle, "--json"]);
		assert.equal(status.code, 0, status.stderr);
		const parsed = JSON.parse(status.stdout);
		assert.equal(parsed.state, "gone");
		assert.equal(parsed.processState, "gone");

		const stopped = await cli(env, ["stop", spawned.handle, "--json"]);
		assert.equal(stopped.code, 0, stopped.stderr);
		assert.equal(JSON.parse(stopped.stdout)[0].stopped, true, "a target Rex already forgot is an idempotent success");
	} finally {
		killStatePids(fixture);
		fixture.cleanup();
	}
});

test("cli maps a Rex server that stopped answering to exit 3", async () => {
	const fixture = setup();
	try {
		// whoami answers, so discovery succeeds; the JSON calls find no server.
		const report = await cli({ ...fixture.env, FAKE_REX_DOWN: "1" }, ["doctor", "--json"]);
		assert.equal(report.code, 3, report.stderr);
		assert.match(report.stderr, /no Rex server is running/);
	} finally {
		fixture.cleanup();
	}
});

test("cli open reports an unreachable pinned server as exit 3, not a management failure", async () => {
	const fixture = setup();
	try {
		const spawned = JSON.parse((await cli(fixture.env, spawnArgs(fixture, "alpha", "one"))).stdout);
		// The validation stage of a lifecycle command reaches Rex before any app or
		// session call does; the same root cause must speak the same exit code.
		const opened = await cli({ ...fixture.env, FAKE_REX_WHOAMI_DOWN: "1" }, ["open", spawned.handle, "--json"]);
		assert.equal(opened.code, 3, opened.stderr);
		assert.match(opened.stderr, /no Rex server is running/);
		await cli(fixture.env, ["stop", spawned.handle, "--remove", "--json"]);
	} finally {
		killStatePids(fixture);
		fixture.cleanup();
	}
});

test("cli open never picks a Rex app whose connection is lost", async () => {
	const fixture = setup();
	try {
		const spawned = JSON.parse((await cli(fixture.env, spawnArgs(fixture, "alpha", "one"))).stdout);
		editState(fixture, (state) => {
			state.clients = [{ client_id: "client:app", connection_state: "lost", info: { kind: "app", label: "Fake Rex" } }];
		});
		const opened = await cli(fixture.env, ["open", spawned.handle, "--json"]);
		assert.equal(opened.code, 1, opened.stderr);
		assert.match(opened.stderr, /no Rex app is connected/);
		await cli(fixture.env, ["stop", spawned.handle, "--remove", "--json"]);
	} finally {
		fixture.cleanup();
	}
});

test("cli version and help succeed", async () => {
	const fixture = setup();
	try {
		const version = await cli(fixture.env, ["version"]);
		assert.equal(version.code, 0);
		assert.match(version.stdout, /rex-subagent \d/);
		const help = await cli(fixture.env, ["help"]);
		assert.equal(help.code, 0);
		assert.match(help.stdout, /spawn\s+Launch one agent window/);
	} finally {
		fixture.cleanup();
	}
});

test("cli setup creates the managed link and is idempotent", async () => {
	const fixture = setup();
	try {
		const env = { ...fixture.env, PATH: `${join(fixture.dir, "agent", "bin")}:${fixture.env.PATH}` };
		const first = await cli(env, ["setup", "--json"]);
		assert.equal(first.code, 0, first.stderr);
		const created = JSON.parse(first.stdout);
		assert.equal(created.status, "created");
		assert.equal(created.ok, true);
		assert.equal(created.pathConfigured, true);
		const link = join(fixture.dir, "agent", "bin", "rex-subagent");
		assert.equal(readlinkSync(link), join(here, "..", "src", "cli.ts"));

		const second = await cli(env, ["setup", "--json"]);
		assert.equal(second.code, 0, second.stderr);
		assert.equal(JSON.parse(second.stdout).status, "ready");
	} finally {
		fixture.cleanup();
	}
});

test("cli setup refuses to overwrite foreign files and symlinks", async () => {
	const fixture = setup();
	try {
		const env = { ...fixture.env, PATH: `${join(fixture.dir, "agent", "bin")}:${fixture.env.PATH}` };
		const link = join(fixture.dir, "agent", "bin", "rex-subagent");
		writeExecutable(link, "#!/bin/sh\necho user-owned\n");
		const regular = await cli(env, ["setup", "--json"]);
		assert.equal(regular.code, 1);
		assert.equal(JSON.parse(regular.stdout).status, "conflict");
		assert.match(readFileSync(link, "utf8"), /user-owned/);

		const foreign = join(fixture.dir, "foreign");
		writeExecutable(foreign, "#!/bin/sh\n");
		unlinkSync(link);
		symlinkSync(foreign, link);
		const symlinked = await cli(env, ["setup", "--json"]);
		assert.equal(symlinked.code, 1);
		assert.equal(JSON.parse(symlinked.stdout).status, "conflict");
		assert.equal(readlinkSync(link), foreign);
	} finally {
		fixture.cleanup();
	}
});

test("cli setup repairs a link from an older package checkout", async () => {
	const fixture = setup();
	try {
		const env = { ...fixture.env, PATH: `${join(fixture.dir, "agent", "bin")}:${fixture.env.PATH}` };
		const oldPackage = join(fixture.dir, "old-package");
		const oldCli = join(oldPackage, "src", "cli.ts");
		writeExecutable(oldCli, "#!/usr/bin/env node\n");
		writeFileSync(join(oldPackage, "package.json"), JSON.stringify({ name: "pi-rex-subagent", bin: { "rex-subagent": "./src/cli.ts" } }));
		const link = join(fixture.dir, "agent", "bin", "rex-subagent");
		mkdirSync(dirname(link), { recursive: true });
		symlinkSync(oldCli, link);

		const result = await cli(env, ["setup", "--json"]);
		assert.equal(result.code, 0, result.stderr);
		assert.equal(JSON.parse(result.stdout).status, "repaired");
		assert.equal(readlinkSync(link), join(here, "..", "src", "cli.ts"));
	} finally {
		fixture.cleanup();
	}
});

test("cli setup reports a missing PATH entry after creating the link", async () => {
	const fixture = setup();
	try {
		const result = await cli(fixture.env, ["setup", "--json"]);
		assert.equal(result.code, 1, result.stderr);
		const report = JSON.parse(result.stdout);
		assert.equal(report.status, "created");
		assert.equal(report.ok, false);
		assert.equal(report.pathConfigured, false);
		assert.equal(readlinkSync(report.linkPath), join(here, "..", "src", "cli.ts"));
	} finally {
		fixture.cleanup();
	}
});

test("cli stop leaves an unconfirmed stop visible and retryable", async () => {
	const fixture = setup();
	try {
		const spawned = JSON.parse((await cli(fixture.env, spawnArgs(fixture, "alpha", "x", ["--env", "FAKE_PI_STOP=ignore"]))).stdout);
		// Reachable server, but every management command fails.
		const failing = { ...fixture.env, FAKE_REX_FAIL: "1" };
		const stopped = await cli(failing, ["stop", spawned.handle, "--remove", "--json"]);
		assert.equal(stopped.code, 1, stopped.stdout);
		const [result] = JSON.parse(stopped.stdout);
		assert.equal(result.stopped, false);
		assert.equal(result.removed, false, "--remove must not delete the record on an unconfirmed stop");
		assert.match(result.detail ?? "", /server is down/);
		const run = runDir(spawned.handle, fixture.env);
		assert.equal(existsSync(run.dir), true);
		const metadata = required(run.record(), "the run record");
		assert.equal(metadata.state, "running", "the record stays retryable");
		assert.match(metadata.stopError ?? "", /server is down/);
		// A later send still works and the stop can be retried once Rex recovers.
		const resent = await cli(fixture.env, ["send", spawned.handle, "still there?", "--json"]);
		assert.equal(resent.code, 0, resent.stderr);
		const retried = await cli(fixture.env, ["stop", spawned.handle, "--remove", "--json"]);
		assert.equal(retried.code, 0, retried.stdout);
		assert.equal(existsSync(run.dir), false);
	} finally {
		fixture.cleanup();
	}
});

test("cli send rejects conflicting delivery flags before touching a run", async () => {
	const fixture = setup();
	try {
		const sent = await cli(fixture.env, ["send", "missing", "--steer", "--interrupt", "hello"]);
		assert.equal(sent.code, 2);
		assert.match(sent.stderr, /only one of/);
	} finally {
		fixture.cleanup();
	}
});

test("cli send refuses a dead run instead of queueing into the void", async () => {
	const fixture = setup();
	try {
		const spawned = JSON.parse((await cli(fixture.env, spawnArgs(fixture, "alpha", "x"))).stdout);
		// Stop cleanly first, then try to send.
		await cli(fixture.env, ["stop", spawned.handle, "--json"]);
		const sent = await cli(fixture.env, ["send", spawned.handle, "hello?", "--json"]);
		assert.equal(sent.code, 1);
		assert.match(sent.stderr, /is stopped/);
	} finally {
		fixture.cleanup();
	}
});

test("cli wait treats a zero exit before the first turn as failure", async () => {
	const fixture = setup();
	try {
		// The child Pi exits 0 immediately without writing status: without the
		// turn>0 guard this used to count as a clean finish.
		const spawned = JSON.parse(
			(await cli(fixture.env, spawnArgs(fixture, "quitter", "x", ["--env", "FAKE_PI_MODE=exit0"]))).stdout,
		);
		const wait = await cli(fixture.env, ["wait", spawned.handle, "--for", "20s", "--json"]);
		assert.equal(wait.code, 1, `${wait.stdout}\n${wait.stderr}`);
		const [result] = JSON.parse(wait.stdout);
		assert.equal(result.outcome, "exited");
		assert.equal(result.processExitCode, 0);
		assert.equal(result.turn, 0);
		assert.equal(result.agentState, undefined);
		const status = await cli(fixture.env, ["status", spawned.handle, "--json"]);
		assert.equal(JSON.parse(status.stdout).state, "exited");
	} finally {
		fixture.cleanup();
	}
});
