import assert from "node:assert/strict";
import test from "node:test";
import * as rex from "../src/rex.ts";
import {
	RexError,
	addWindow,
	closeWindow,
	createSession,
	defaultRunner,
	discoverRex,
	killSession,
	listApps,
	listSessions,
	listWindows,
	probeBlock,
	rexArgs,
	selectSession,
	validateRex,
} from "../src/rex.ts";
import { fakeRunner, json, rexCommand, result } from "./helpers.ts";

const location = { endpoint: "unix:///tmp/rex.sock", hostId: "host-1" };

function whoami(overrides: Record<string, unknown> = {}) {
	return json({
		endpoint: "unix:///tmp/rex.sock",
		host_id: "host-1",
		account: "me",
		rex_version: "1.2.3",
		api_revision: 31,
		...overrides,
	});
}

test("rexArgs pins the server and forbids autostart", () => {
	assert.deepEqual(rexArgs(location, ["ls", "--json"]), [
		"-S",
		"unix:///tmp/rex.sock",
		"--autostart=false",
		"--timeout",
		"5s",
		"ls",
		"--json",
	]);
});

test("discoverRex reads the local endpoint", async () => {
	const runner = fakeRunner(() => whoami());
	const found = await discoverRex(runner, {});
	assert.equal(found.endpoint, "unix:///tmp/rex.sock");
	assert.equal(found.hostId, "host-1");
	assert.equal(found.version, "1.2.3");
	assert.equal(found.apiRevision, 31);
	assert.deepEqual(runner.calls[0].args, ["whoami", "--json"]);
});

test("discoverRex reads the server instance id", async () => {
	const runner = fakeRunner(() => whoami({ instance_id: "instance:1" }));
	const found = await discoverRex(runner, {});
	assert.equal(found.instanceId, "instance:1");
});

test("discoverRex accepts a server that reports no instance id", async () => {
	const runner = fakeRunner(() => whoami());
	const found = await discoverRex(runner, {});
	assert.equal(found.instanceId, undefined);
});

test("discoverRex refuses a non-local endpoint", async () => {
	const runner = fakeRunner(() => whoami({ endpoint: "tcp://10.0.0.5:7777" }));
	await assert.rejects(() => discoverRex(runner, {}), (error: unknown) => {
		assert.ok(error instanceof RexError);
		assert.equal(error.kind, "invalid");
		assert.match(error.message, /non-local/);
		return true;
	});
});

test("discoverRex reports a missing server as unavailable", async () => {
	const runner = fakeRunner(() => result({ code: 1, stderr: "connection refused" }));
	await assert.rejects(() => discoverRex(runner, {}), (error: unknown) => {
		assert.ok(error instanceof RexError);
		assert.equal(error.kind, "unavailable");
		return true;
	});
});

test("validateRex rejects a replaced server", async () => {
	const runner = fakeRunner(() => whoami({ host_id: "host-2" }));
	await assert.rejects(() => validateRex(location, runner), (error: unknown) => {
		assert.ok(error instanceof RexError);
		assert.equal(error.kind, "stale");
		return true;
	});
});

test("validateRex reports a restarted server distinctly from a replaced one", async () => {
	const pinned = { ...location, instanceId: "instance:1" };
	const restarted = fakeRunner(() => whoami({ instance_id: "instance:2" }));
	await assert.rejects(() => validateRex(pinned, restarted), (error: unknown) => {
		assert.ok(error instanceof RexError);
		assert.equal(error.kind, "restarted");
		assert.match(error.message, /restarted/);
		return true;
	});
	// A changed server is still stale, even when its instance also differs.
	const replaced = fakeRunner(() => whoami({ host_id: "host-2", instance_id: "instance:2" }));
	await assert.rejects(() => validateRex(pinned, replaced), (error: unknown) => {
		assert.ok(error instanceof RexError);
		assert.equal(error.kind, "stale");
		return true;
	});
});

test("validateRex tolerates a restart only for the mutating stop path", async () => {
	const pinned = { ...location, instanceId: "instance:1" };
	const restarted = fakeRunner(() => whoami({ instance_id: "instance:2" }));
	assert.deepEqual(await validateRex(pinned, restarted, { tolerateRestart: true }), pinned);
	// Tolerating the instance change never tolerates a changed server.
	const replaced = fakeRunner(() => whoami({ host_id: "host-2", instance_id: "instance:2" }));
	await assert.rejects(() => validateRex(pinned, replaced, { tolerateRestart: true }), (error: unknown) => {
		assert.ok(error instanceof RexError);
		assert.equal(error.kind, "stale");
		return true;
	});
});

test("validateRex keeps an unpinned run working against a new instance", async () => {
	// An older record, or a server that never reported an instance: no pin, no restart.
	const runner = fakeRunner(() => whoami({ instance_id: "instance:2" }));
	assert.deepEqual(await validateRex(location, runner), location);
});

test("validateRex accepts a server that stopped reporting an instance id", async () => {
	const pinned = { ...location, instanceId: "instance:1" };
	const runner = fakeRunner(() => whoami());
	assert.deepEqual(await validateRex(pinned, runner), pinned);
});

test("createSession starts the supervisor without a shell", async () => {
	const runner = fakeRunner(() =>
		json({ session_id: "session:1", initial_windows: [{ window_id: "window:1", block_ids: ["block:1"] }] }),
	);
	const launched = await createSession(
		location,
		{ label: "rex-subagents", windowLabel: "alpha", cwd: "/tmp/project", argv: ["/bin/sh", "/tmp/supervisor.sh"] },
		runner,
	);
	assert.deepEqual(launched, { sessionId: "session:1", windowId: "window:1", blockId: "block:1" });
	const command = rexCommand(runner.calls[0].args);
	assert.deepEqual(command, [
		"new",
		"rex-subagents",
		"--window",
		"alpha",
		"-c",
		"/tmp/project",
		"--shell=none",
		"--keep-open",
		"--json",
		"--",
		"/bin/sh",
		"/tmp/supervisor.sh",
	]);
});

test("addWindow keeps focus and targets the batch session", async () => {
	const runner = fakeRunner(() => json({ window_id: "window:2", block_ids: ["block:2"] }));
	await addWindow(location, "session:1", { windowLabel: "beta", cwd: "/tmp/project", argv: ["/bin/sh", "/tmp/s.sh"] }, runner);
	const command = rexCommand(runner.calls[0].args);
	assert.deepEqual(command.slice(0, 5), ["window", "new", "-s", "session:1", "beta"]);
	assert.ok(command.includes("--focus=false"));
});

test("createSession rejects a reply without resources", async () => {
	const runner = fakeRunner(() => json({ session_id: "session:1", initial_windows: [] }));
	await assert.rejects(() => createSession(location, { label: "l", windowLabel: "w", cwd: "/tmp", argv: ["x"] }, runner));
});

test("probeBlock distinguishes running, exited and missing", async () => {
	const running = fakeRunner(() => json({ last_exit: null, child: { pid: 42 } }));
	assert.deepEqual(await probeBlock(location, "session:1", "block:1", running), { state: "running" });

	const exited = fakeRunner(() => json({ last_exit: { exit_code: 7 }, home: "/Users/x" }));
	assert.deepEqual(await probeBlock(location, "session:1", "block:1", exited), { state: "exited", exitCode: 7 });

	const missing = fakeRunner(() => result({ code: 1, stderr: 'block target "block:1" not found' }));
	assert.equal((await probeBlock(location, "session:1", "block:1", missing)).state, "missing");

	const broken = fakeRunner(() => result({ code: 1, stderr: "Rex server is not running" }));
	assert.equal((await probeBlock(location, "session:1", "block:1", broken)).state, "unknown");
});

test("probeBlock decides by Rex exit code before the error text", async () => {
	// Exit 3 is Rex's stable "target not found": the message is not the contract.
	const notFound = fakeRunner(() => result({ code: 3, stderr: "Error: block target vanished" }));
	assert.deepEqual(await probeBlock(location, "session:1", "block:1", notFound), { state: "missing" });

	// Exit 4 means no server answered; that is not evidence the child exited.
	const unavailable = fakeRunner(() => result({ code: 4, stderr: "Error: connecting to Rex server … timed out" }));
	const probe = await probeBlock(location, "session:1", "block:1", unavailable);
	assert.equal(probe.state, "unknown");
	assert.match(probe.detail ?? "", /timed out/);

	// CLIs that predate the codes keep working through the text fallback.
	const textOnly = fakeRunner(() => result({ code: 1, stderr: 'block target "block:1" no such' }));
	assert.equal((await probeBlock(location, "session:1", "block:1", textOnly)).state, "missing");
});

test("closeWindow and killSession treat exit code 3 as already done", async () => {
	// A target that is not found is the outcome a close wants: Rex proves it gone.
	const closing = fakeRunner(() => result({ code: 3, stderr: "Error: window target vanished" }));
	await closeWindow(location, "session:1", "window:1", closing);

	const killing = fakeRunner(() => result({ code: 3, stderr: "Error: session target vanished" }));
	await killSession(location, "session:1", killing);

	// Older CLIs are still recognised by their text.
	const textOnly = fakeRunner(() => result({ code: 1, stderr: 'window target "window:1" not found' }));
	await closeWindow(location, "session:1", "window:1", textOnly);
});

test("a Rex process that never started is undetermined, never target-not-found", async () => {
	// A spawn failure is code -1, and its message can read "no such file or
	// directory": the text fallback must never turn that into a lifecycle fact.
	const neverStarted = () =>
		result({
			code: -1,
			stderr: "Error: spawn rex ENOENT\nENOENT: no such file or directory, posix_spawn 'rex'",
		});

	// The probe cannot claim the block is gone.
	const probe = await probeBlock(location, "session:1", "block:1", fakeRunner(neverStarted));
	assert.equal(probe.state, "unknown");
	assert.match(probe.detail ?? "", /no such file or directory/);

	// A close that never ran must never be reported as a success.
	await assert.rejects(
		() => closeWindow(location, "session:1", "window:1", fakeRunner(neverStarted)),
		(error: unknown) => error instanceof RexError && error.code === -1,
	);
	await assert.rejects(
		() => killSession(location, "session:1", fakeRunner(neverStarted)),
		(error: unknown) => error instanceof RexError && error.code === -1,
	);
});

test("closeWindow and killSession report exit code 4 as unavailable", async () => {
	const timedOut = () => result({ code: 4, stderr: "Error: connecting to Rex server … timed out" });
	await assert.rejects(
		() => closeWindow(location, "session:1", "window:1", fakeRunner(timedOut)),
		(error: unknown) => error instanceof RexError && error.kind === "unavailable",
	);
	await assert.rejects(
		() => killSession(location, "session:1", fakeRunner(timedOut)),
		(error: unknown) => error instanceof RexError && error.kind === "unavailable",
	);
});

test("JSON calls report exit code 4 as unavailable and never read exit 3 as an answer", async () => {
	const unavailable = fakeRunner(() => result({ code: 4, stderr: "Error: connecting to Rex server … timed out" }));
	for (const call of [
		() => listSessions(location, unavailable),
		() => listWindows(location, "session:1", unavailable),
		() => listApps(location, unavailable),
	]) {
		await assert.rejects(
			call,
			(error: unknown) => error instanceof RexError && error.kind === "unavailable",
		);
	}

	// A missing target is not an empty list either: it must not read as "no windows".
	const notFound = fakeRunner(() => result({ code: 3, stderr: "Error: session target vanished" }));
	await assert.rejects(
		() => listWindows(location, "session:1", notFound),
		(error: unknown) => error instanceof RexError && error.kind !== "unavailable",
	);
});

test("the adapter exposes no block-inspection query for the parent window", () => {
	// Only `/back` needed to know which window a block lived in; nothing reads
	// the parent tab any more, so the query is gone rather than unused.
	assert.equal("inspectBlock" in rex, false);
});

test("listWindows reads block ids out of layers", async () => {
	const runner = fakeRunner(() =>
		json({
			windows: [
				{ window_id: "window:1", label: "a", layers: [{ blocks: [{ block_id: "block:1" }, { block_id: "block:2" }] }] },
				{ window_id: "window:2", label: "b" },
			],
		}),
	);
	assert.deepEqual(await listWindows(location, "session:1", runner), [
		{ windowId: "window:1", label: "a", blockIds: ["block:1", "block:2"] },
		{ windowId: "window:2", label: "b", blockIds: [] },
	]);
});

test("listSessions and listApps tolerate extra fields", async () => {
	const sessions = fakeRunner(() => json({ sessions: [{ session_id: "session:1", label: "one", nope: true }] }));
	assert.deepEqual(await listSessions(location, sessions), [{ sessionId: "session:1", label: "one" }]);

	const apps = fakeRunner(() =>
		json({
			clients: [
				{ client_id: "client:1", info: { kind: "app", label: "MacBook" } },
				{ client_id: "client:2", principal: { kind: "peer" } },
			],
		}),
	);
	assert.deepEqual(await listApps(location, apps), [{ clientId: "client:1", label: "MacBook" }]);
});

test("listApps skips a client whose connection is lost", async () => {
	const runner = fakeRunner(() =>
		json({
			clients: [
				{ client_id: "client:live", connection_state: "connected", info: { kind: "app", label: "Live" } },
				{ client_id: "client:dead", connection_state: "lost", info: { kind: "app", label: "Dead" } },
			],
		}),
	);
	assert.deepEqual(await listApps(location, runner), [{ clientId: "client:live", label: "Live" }]);
});

test("listSessions reads a null list as empty and refuses a malformed one", async () => {
	// A nil slice serialised as null is an empty server; a missing or malformed
	// list, or an entry this program cannot address, is not an answer and must
	// not read as "no such session".
	assert.deepEqual(await listSessions(location, fakeRunner(() => json({ sessions: null }))), []);
	for (const reply of [{}, { sessions: "none" }, { sessions: { session_id: "session:1" } }, { sessions: [{ nope: true }] }]) {
		await assert.rejects(
			() => listSessions(location, fakeRunner(() => json(reply))),
			(error: unknown) => error instanceof RexError && error.kind === "invalid",
			JSON.stringify(reply),
		);
	}
	await assert.rejects(
		() => listSessions(location, fakeRunner(() => json({}))),
		(error: unknown) => error instanceof RexError && /did not report a sessions array/.test(error.message),
	);
	await assert.rejects(
		() => listSessions(location, fakeRunner(() => json({ sessions: [{ nope: true }] }))),
		(error: unknown) => error instanceof RexError && /without a session_id/.test(error.message),
	);
});

test("selectSession passes full ids and never guesses a client", async () => {
	const runner = fakeRunner(() => result({ code: 0 }));
	await selectSession(location, "session:1", "window:1", runner, "client:9");
	const withClient = rexCommand(runner.calls[0].args);
	assert.deepEqual(withClient, ["-C", "client:9", "do", "session.select", "session_id=session:1", "window_id=window:1"]);

	await selectSession(location, "session:1", undefined, runner);
	const withoutClient = rexCommand(runner.calls[1].args);
	assert.deepEqual(withoutClient, ["do", "session.select", "session_id=session:1"]);
});

test("selectSession reports refusal", async () => {
	const runner = fakeRunner(() => result({ code: 1, stderr: "Rex.app is not accepting actions" }));
	await assert.rejects(() => selectSession(location, "session:1", undefined, runner), /not accepting actions/);
});

test("defaultRunner caps captured output instead of exhausting memory", { timeout: 30_000 }, async () => {
	// Emit far more than the cap; the runner must not accumulate it all.
	const flood = "process.stdout.write('x'.repeat(1024 * 1024));".repeat(6);
	const run = await defaultRunner.run(process.execPath, ["-e", flood], { timeoutMs: 20_000 });
	assert.equal(run.code, 0);
	assert.ok(run.stdout.length <= 2_000_000 + 40, `stdout was ${run.stdout.length} bytes`);
	assert.match(run.stdout, /\[output truncated\]$/);
});

test("defaultRunner keeps small outputs verbatim", async () => {
	const run = await defaultRunner.run(process.execPath, ["-e", "process.stdout.write('tiny')"], { timeoutMs: 10_000 });
	assert.equal(run.code, 0);
	assert.equal(run.stdout, "tiny");
});

test("defaultRunner aborts a running command", async () => {
	const controller = new AbortController();
	const started = Date.now();
	const running = defaultRunner.run(process.execPath, ["-e", "setTimeout(() => {}, 1000)"], {
		timeoutMs: 5000,
		signal: controller.signal,
	});
	setTimeout(() => controller.abort(), 50);
	const run = await running;
	assert.ok(Date.now() - started < 500, "abort must terminate the child before its own deadline");
	assert.equal(run.code, -1);
	assert.equal(run.timedOut, false);
});
