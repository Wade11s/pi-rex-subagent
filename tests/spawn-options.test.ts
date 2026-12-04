import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { runDir } from "../src/run-dir.ts";
import { listRecords } from "../src/record.ts";
import { shellQuote } from "../src/shell.ts";
import { required, tempEnv, writeExecutable } from "./helpers.ts";

const here = dirname(fileURLToPath(import.meta.url));
const cliPath = join(here, "..", "src", "cli.ts");

interface CliResult {
	code: number;
	stdout: string;
	stderr: string;
}

interface ToolResult {
	content: { type: string; text: string }[];
	details: any;
	usage?: unknown;
	isError?: boolean;
}

interface ToolResponse {
	result: ToolResult;
	parameters: { properties?: Record<string, unknown> };
}

interface Fixture {
	env: NodeJS.ProcessEnv;
	dir: string;
	cleanup: () => void;
}

/** A fake Rex server plus a fake child Pi, reached through PATH like the CLI tests. */
function setup(): Fixture {
	const temp = tempEnv();
	writeExecutable(
		join(temp.dir, "bin", "rex"),
		`#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(join(here, "fixtures", "fake-rex.mjs"))} "$@"\n`,
	);
	writeExecutable(
		join(temp.dir, "bin", "pi"),
		`#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(join(here, "fixtures", "fake-pi-tui.mjs"))} "$@"\n`,
	);
	temp.env.FAKE_REX_STATE = join(temp.dir, "rex-state.json");
	return temp;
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

/**
 * One real `rex_spawn` call in a parent process whose environment is the
 * fixture's, so the tool resolves the fake Rex CLI and child Pi from PATH.
 */
function spawnViaTool(
	fixture: Fixture,
	params: Record<string, unknown>,
	parentSessionId = "parent-session",
	processCwd?: string,
): Promise<ToolResponse> {
	const paramsPath = join(fixture.dir, "spawn-params.json");
	writeFileSync(paramsPath, JSON.stringify(params));
	return new Promise((resolve, reject) => {
		const child = spawn(process.execPath, [join(here, "fixtures", "spawn-parent.mjs"), paramsPath, parentSessionId, fixture.dir], {
			env: fixture.env,
			...(processCwd === undefined ? {} : { cwd: processCwd }),
			stdio: ["ignore", "pipe", "pipe"],
		});
		let stdout = "";
		let stderr = "";
		child.stdout.setEncoding("utf8");
		child.stderr.setEncoding("utf8");
		child.stdout.on("data", (chunk) => (stdout += chunk));
		child.stderr.on("data", (chunk) => (stderr += chunk));
		child.once("error", reject);
		child.once("close", (code) => {
			if (code !== 0) return reject(new Error(`spawn helper exited ${code}: ${stderr}`));
			try {
				resolve(JSON.parse(stdout) as ToolResponse);
			} catch (error) {
				reject(new Error(`invalid spawn helper output: ${stdout}\n${stderr}`, { cause: error }));
			}
		});
	});
}

function spawnedHandle(result: ToolResult): string {
	const match = /Spawned Rex subagent ([^.\s]+)\./.exec(result.content[0]?.text ?? "");
	return required(match?.[1], "the handle named by the spawn result");
}

/** The child Pi arguments after the identity block, which every run shares. */
function childFlags(args: string[]): string[] {
	return args.slice(args.indexOf("--use-theme") + 2);
}

/** Stop management, used only to let a fixture's child Pi exit. */
async function stopRuns(env: NodeJS.ProcessEnv, handles: string[]): Promise<void> {
	for (const handle of handles) await cli(env, ["stop", handle, "--remove", "--json"]);
}

test("rex_spawn passes file attachments, extra env and isolation switches to the child", async () => {
	const fixture = setup();
	const handles: string[] = [];
	try {
		const brief = join(fixture.dir, "brief.md");
		writeFileSync(brief, "brief body\n");
		const { result } = await spawnViaTool(fixture, {
			prompt: "review the brief",
			name: "spawn-options",
			files: [brief],
			extraEnv: { REVIEW_TOKEN: "s3cret" },
			noExtensions: true,
			noSkills: true,
			noContextFiles: true,
			noMcp: true,
		});
		assert.equal(result.isError, undefined, result.content[0]?.text);
		const handle = spawnedHandle(result);
		handles.push(handle);

		// The spawn baseline is still one zero cursor owned by the parent session.
		assert.equal(result.details.kind, "spawn");
		assert.equal(result.details.parentSessionId, "parent-session");
		assert.equal(result.details.runs[0].handle, handle);
		assert.equal(result.details.runs[0].sequence, 0);
		assert.equal(result.details.runs[0].final, false);
		assert.equal(result.usage, undefined);

		const run = runDir(handle, fixture.env);
		const record = required(run.record(), "the run record");
		assert.equal(record.cwd, fixture.dir);
		assert.equal(record.prompt, `review the brief\n\n--- ${brief} ---\nbrief body\n`);
		assert.deepEqual(childFlags(record.launchArgs), [
			"--no-extensions",
			"--no-skills",
			"--no-context-files",
			"--no-mcp",
		]);
		assert.match(readFileSync(join(run.dir, "child.sh"), "utf8"), /^export REVIEW_TOKEN='s3cret'$/m);
	} finally {
		await stopRuns(fixture.env, handles);
		fixture.cleanup();
	}
});

test("shared spawn options produce the same child arguments and record fields through the CLI and the tool", async () => {
	const fixture = setup();
	const handles: string[] = [];
	try {
		const brief = join(fixture.dir, "parity.md");
		writeFileSync(brief, "parity body\n");
		const cliSpawn = await cli(fixture.env, [
			"spawn",
			"--name",
			"parity",
			"--cwd",
			fixture.dir,
			"--prompt",
			"parity work",
			"--file",
			brief,
			"--env",
			"PARITY_TOKEN=cli",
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
			"--json",
		]);
		assert.equal(cliSpawn.code, 0, cliSpawn.stderr);
		const fromCli = JSON.parse(cliSpawn.stdout);
		handles.push(fromCli.handle);

		const { result } = await spawnViaTool(fixture, {
			prompt: "parity work",
			name: "parity",
			files: [brief],
			extraEnv: { PARITY_TOKEN: "cli" },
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
		assert.equal(result.isError, undefined, result.content[0]?.text);
		const fromTool = spawnedHandle(result);
		handles.push(fromTool);

		const cliRecord = required(runDir(fromCli.handle, fixture.env).record(), "the CLI run record");
		const toolRecord = required(runDir(fromTool, fixture.env).record(), "the tool run record");
		assert.deepEqual(childFlags(toolRecord.launchArgs), childFlags(cliRecord.launchArgs));
		for (const run of [cliRecord, toolRecord]) {
			assert.equal(run.launchArgs[run.launchArgs.indexOf("--use-theme") + 1], "light");
		}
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
		for (const run of [runDir(fromCli.handle, fixture.env), runDir(fromTool, fixture.env)]) {
			const script = readFileSync(join(run.dir, "child.sh"), "utf8");
			assert.match(script, /^export PARITY_TOKEN='cli'$/m, "the extra env var reaches each child");
		}
	} finally {
		await stopRuns(fixture.env, handles);
		fixture.cleanup();
	}
});

test("rex_spawn takes one primary prompt and cannot choose the parent session or Pi executable", async () => {
	const fixture = setup();
	const handles: string[] = [];
	try {
		const { result, parameters } = await spawnViaTool(fixture, {
			prompt: "only one",
			parentSessionId: "spoofed-parent",
			piBinary: "/nonexistent/spoofed-pi",
		});
		assert.equal(result.isError, undefined, result.content[0]?.text);
		const handle = spawnedHandle(result);
		handles.push(handle);
		const run = runDir(handle, fixture.env);
		const record = required(run.record(), "the run record");
		assert.equal(record.prompt, "only one", "one prompt is one queued message");
		assert.equal(record.parentSessionId, "parent-session", "ownership comes from the live extension context");
		const script = readFileSync(join(run.dir, "child.sh"), "utf8");
		assert.ok(!script.includes("spoofed-pi"), "the tool cannot select an arbitrary Pi executable");
		assert.ok(script.includes(`exec '${join(fixture.dir, "bin", "pi")}'`), "the child Pi is the one on PATH");

		const parameterSchemas = required(parameters.properties, "the rex_spawn schema properties") as Record<
			string,
			{ description?: string }
		>;
		const properties = Object.keys(parameterSchemas);
		for (const absent of ["parentSessionId", "piBinary", "prompts"]) {
			assert.ok(!properties.includes(absent), `${absent} must stay outside the tool contract`);
		}
		for (const present of ["prompt", "files", "extraEnv", "noExtensions", "noSkills", "noContextFiles", "noMcp"]) {
			assert.ok(properties.includes(present), `${present} must be offered to the tool caller`);
			assert.equal(typeof parameterSchemas[present]?.description, "string", `${present} must describe itself to the caller`);
		}
		assert.equal(parameterSchemas.prompt?.description, "Message to queue");
		assert.match(parameterSchemas.extraEnv?.description ?? "", /Extra env var for the child/);
		assert.match(parameterSchemas.files?.description ?? "", /Append a file to the message/);
	} finally {
		await stopRuns(fixture.env, handles);
		fixture.cleanup();
	}
});

test("the CLI keeps repeatable prompts that the tool contract does not take", async () => {
	const fixture = setup();
	const handles: string[] = [];
	try {
		const spawned = await cli(fixture.env, ["spawn", "--cwd", fixture.dir, "--prompt", "first", "--prompt", "second", "--json"]);
		assert.equal(spawned.code, 0, spawned.stderr);
		const handle = JSON.parse(spawned.stdout).handle;
		handles.push(handle);
		assert.equal(required(runDir(handle, fixture.env).record(), "the run record").prompt, "first\n\nsecond");
	} finally {
		await stopRuns(fixture.env, handles);
		fixture.cleanup();
	}
});

test("rex_spawn rejects a non-string primary prompt in the tool mapping", async () => {
	const fixture = setup();
	try {
		const { result } = await spawnViaTool(fixture, { prompt: ["first", "second"] });
		assert.equal(result.isError, true);
		assert.match(result.content[0]?.text ?? "", /one primary prompt/);
		assert.deepEqual(listRecords(fixture.env), []);
	} finally {
		fixture.cleanup();
	}
});

test("invalid extraEnv keys are rejected by both surfaces before a run record exists", async () => {
	const fixture = setup();
	try {
		const key = "FOO; echo INJECTED";
		const fromCli = await cli(fixture.env, ["spawn", "--cwd", fixture.dir, "--prompt", "x", "--env", `${key}=1`, "--json"]);
		assert.equal(fromCli.code, 2, fromCli.stderr);
		assert.match(fromCli.stderr, /invalid environment variable name/);
		assert.deepEqual(listRecords(fixture.env), []);

		const { result } = await spawnViaTool(fixture, { prompt: "x", extraEnv: { [key]: "1" } });
		assert.equal(result.isError, true);
		assert.match(result.content[0]?.text ?? "", /invalid environment variable name/);
		assert.deepEqual(listRecords(fixture.env), []);

		// The launcher unsets the Program Resume token after the extraEnv exports,
		// so accepting it would silently ignore the caller and weaken the guarantee
		// that Rex can never resume a child Pi.
		const protectedKey = "OSC7577_TOKEN";
		const cliProtected = await cli(fixture.env, [
			"spawn",
			"--cwd",
			fixture.dir,
			"--prompt",
			"x",
			"--env",
			`${protectedKey}=1`,
			"--json",
		]);
		assert.equal(cliProtected.code, 2, cliProtected.stderr);
		assert.match(cliProtected.stderr, /OSC7577_TOKEN/);
		assert.deepEqual(listRecords(fixture.env), []);

		const protectedTool = await spawnViaTool(fixture, { prompt: "x", extraEnv: { [protectedKey]: "1" } });
		assert.equal(protectedTool.result.isError, true);
		assert.match(protectedTool.result.content[0]?.text ?? "", /OSC7577_TOKEN/);
		assert.deepEqual(listRecords(fixture.env), []);
	} finally {
		fixture.cleanup();
	}
});

test("tool files resolve against the parent cwd, not the process cwd", async () => {
	const fixture = setup();
	const elsewhere = tempEnv();
	const handles: string[] = [];
	try {
		const parentBrief = join(fixture.dir, "brief.md");
		writeFileSync(parentBrief, "parent cwd body\n");
		writeFileSync(join(elsewhere.dir, "brief.md"), "process cwd body\n");
		const { result } = await spawnViaTool(fixture, { prompt: "read the brief", name: "cwd-files", files: ["brief.md"] }, "parent-session", elsewhere.dir);
		assert.equal(result.isError, undefined, result.content[0]?.text);
		const handle = spawnedHandle(result);
		handles.push(handle);
		const record = required(runDir(handle, fixture.env).record(), "the run record");
		assert.equal(record.prompt, `read the brief\n\n--- ${parentBrief} ---\nparent cwd body\n`);
		assert.ok(!record.prompt.includes("process cwd body"), "the process cwd file is not attached");
	} finally {
		await stopRuns(fixture.env, handles);
		elsewhere.cleanup();
		fixture.cleanup();
	}
});

test("rex_spawn still refuses nested spawning before any run record exists", async () => {
	const fixture = setup();
	try {
		const nested = { ...fixture, env: { ...fixture.env, PI_REX_SUBAGENT_HANDLE: "outer-handle" } };
		const { result } = await spawnViaTool(nested, { prompt: "nested work" });
		assert.equal(result.isError, true);
		assert.match(result.content[0]?.text ?? "", /nested rex subagents are disabled/);
		assert.deepEqual(listRecords(fixture.env), []);
	} finally {
		fixture.cleanup();
	}
});
