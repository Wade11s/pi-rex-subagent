import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { CommandRunner, CommandRunOptions, CommandRunResult } from "../src/rex.ts";

/** Narrow an optional artefact a test asserts on; absence fails loudly. */
export function required<T>(value: T | undefined, what: string): T {
	assert.ok(value !== undefined, `${what} must exist`);
	return value;
}

export interface FakeCall {
	command: string;
	args: string[];
	options?: CommandRunOptions;
}

export interface RecordingRunner extends CommandRunner {
	calls: FakeCall[];
}

export function result(partial: Partial<CommandRunResult> & Pick<CommandRunResult, "code">): CommandRunResult {
	return { stdout: "", stderr: "", timedOut: false, ...partial };
}

export function json(value: unknown, code = 0): CommandRunResult {
	return result({ code, stdout: `${JSON.stringify(value)}\n` });
}

export function fakeRunner(
	handler: (command: string, args: string[], options?: CommandRunOptions) => CommandRunResult | Promise<CommandRunResult>,
): RecordingRunner {
	const calls: FakeCall[] = [];
	return {
		calls,
		async run(command, args, options) {
			calls.push({ command, args: [...args], options });
			return handler(command, args, options);
		},
	};
}

/** Drop Rex global flags so a handler sees only the command itself. */
export function rexCommand(args: string[]): string[] {
	let index = 0;
	while (index < args.length) {
		const arg = args[index];
		if (arg === "-S" || arg === "--timeout") {
			index += 2;
			continue;
		}
		if (arg === "--autostart=false" || arg === "--autostart") {
			index += 1;
			continue;
		}
		break;
	}
	return args.slice(index);
}

export interface TempEnv {
	env: NodeJS.ProcessEnv;
	dir: string;
	cleanup: () => void;
}

/** Isolated agent directory so tests never touch the real run records. */
export function tempEnv(extra: NodeJS.ProcessEnv = {}): TempEnv {
	const dir = mkdtempSync(join(tmpdir(), "rex-subagent-test-"));
	const bin = join(dir, "bin");
	mkdirSync(bin, { recursive: true });
	return {
		dir,
		env: {
			PATH: `${bin}:${process.env.PATH ?? ""}`,
			HOME: dir,
			PI_CODING_AGENT_DIR: join(dir, "agent"),
			...extra,
		},
		cleanup: () => rmSync(dir, { recursive: true, force: true }),
	};
}

export function writeExecutable(path: string, content: string): string {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, content, { mode: 0o755 });
	chmodSync(path, 0o755);
	return path;
}

/** A hung fixture must fail the suite instead of hanging it. */
const FAKE_REX_RESTART_TIMEOUT_MS = 15_000;

/**
 * Simulate a Rex server restart through the fake server's own switch: it keeps
 * every session, window and block and reports a new instance id, as Rex 1.0 does.
 *
 * Bounded and never silent: a fixture that hangs or exits non-zero fails with
 * what it printed, so a broken restart cannot hang the whole suite.
 */
export async function restartFakeRex(env: NodeJS.ProcessEnv): Promise<void> {
	const fixture = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "fake-rex.mjs");
	await new Promise<void>((resolve, reject) => {
		const child = spawn(process.execPath, [fixture, "restart"], {
			env: { ...process.env, ...env },
			stdio: ["ignore", "pipe", "pipe"],
		});
		let stdout = "";
		let stderr = "";
		let settled = false;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const output = (): string => stderr.trim() || stdout.trim() || "no output";
		const finish = (error?: Error): void => {
			if (settled) return;
			settled = true;
			if (timer) clearTimeout(timer);
			if (error) reject(error);
			else resolve();
		};
		timer = setTimeout(() => {
			child.kill("SIGKILL");
			finish(new Error(`fake Rex restart timed out after ${FAKE_REX_RESTART_TIMEOUT_MS} ms: ${output()}`));
		}, FAKE_REX_RESTART_TIMEOUT_MS);
		child.stdout?.on("data", (chunk: Buffer | string) => {
			stdout += chunk.toString();
		});
		child.stderr?.on("data", (chunk: Buffer | string) => {
			stderr += chunk.toString();
		});
		child.on("error", (error: Error) => finish(new Error(`fake Rex restart failed to start: ${error.message}`)));
		child.on("close", (code) => {
			if (code === 0) finish();
			else finish(new Error(`fake Rex restart exited ${code}: ${output()}`));
		});
	});
}
