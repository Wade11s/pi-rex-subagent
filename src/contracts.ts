/**
 * The canonical serializable results shared by the Pi tool surface and the
 * `rex-subagent` CLI. Each shape is a plain JSON value: the pure adapters below
 * are the only place a surface decides what it publishes, so CLI JSON and tool
 * details cannot drift into two different vocabularies.
 *
 * Accounting is deliberately absent here. Usage deltas, cursors and Pi's
 * standard `usage` are tool-only extensions of the parent tool result; the CLI
 * reports lifecycle only.
 */
import type { Delivery } from "./inbox.ts";
import type { SpawnResult as LaunchedRun } from "./launch.ts";
import type { RunView, SendResult, StopResult, WaitOutcome, WaitResult } from "./lifecycle.ts";
import type { DisplayState, ProcessState, SupervisorState } from "./record.ts";
import type { Transcript } from "./session-log.ts";

/** One run's canonical lifecycle fields, as list and status report them. */
export interface RunSummary {
	handle: string;
	name: string;
	group: string;
	/** Merged display state (agent turn + OS process); see ARCHITECTURE.md. */
	state: DisplayState;
	agentState?: SupervisorState;
	processState: ProcessState;
	processExitCode: number | null;
	turn: number;
	provider?: string;
	model?: string;
	thinking?: string;
	cwd: string;
	sessionId: string;
	windowId: string;
	blockId: string;
}

/** A run summary plus the diagnostics only `status` reads. */
export interface RunDetail extends RunSummary {
	error?: string;
	/** The last stop attempt was not confirmed; the stop can be retried. */
	stopError?: string;
	detail?: string;
}

/** A launched run's identity and Rex placement. */
export interface SpawnOutcome {
	handle: string;
	name: string;
	sessionId: string;
	windowId: string;
	blockId: string;
	reusedBatch: boolean;
}

/** One queued message's delivery decision. */
export interface SendOutcome {
	/** Inbox message number; not the agent's delivered-turn count. */
	message: number;
	delivery: Delivery;
	queuedBehindRunningTurn: boolean;
	unconfirmed: boolean;
}

/** One run's canonical wait outcome. */
export interface WaitOutcomeEntry {
	handle: string;
	outcome: WaitOutcome;
	state: DisplayState;
	agentState?: SupervisorState;
	turn: number;
	processExitCode: number | null;
	pendingMessages?: number;
	detail?: string;
}

/** One run's stop result; `stopped: false` keeps the record for a retry. */
export interface StopOutcome {
	handle: string;
	stopped: boolean;
	removed: boolean;
	detail?: string;
}

/** The structured transcript, with the rendering `logs` prints as `text`. */
export interface TranscriptOutput {
	handle: string;
	messages: Transcript["messages"];
	text: string;
	/** The line limit applied to `text`, present only when one was requested. */
	tail?: number;
}

function summaryOf(view: RunView): RunSummary {
	return {
		handle: view.handle,
		name: view.name,
		group: view.group,
		state: view.state,
		...(view.agentState !== undefined ? { agentState: view.agentState } : {}),
		processState: view.processState,
		processExitCode: view.processExitCode,
		turn: view.turn,
		...(view.provider !== undefined ? { provider: view.provider } : {}),
		...(view.model !== undefined ? { model: view.model } : {}),
		...(view.thinking !== undefined ? { thinking: view.thinking } : {}),
		cwd: view.cwd,
		sessionId: view.sessionId,
		windowId: view.windowId,
		blockId: view.blockId,
	};
}

export function runSummary(view: RunView): RunSummary {
	return summaryOf(view);
}

export function runDetail(view: RunView): RunDetail {
	return {
		...summaryOf(view),
		...(view.error !== undefined ? { error: view.error } : {}),
		...(view.stopError !== undefined ? { stopError: view.stopError } : {}),
		...(view.detail !== undefined ? { detail: view.detail } : {}),
	};
}

export function spawnOutcome(result: LaunchedRun): SpawnOutcome {
	return {
		handle: result.handle,
		name: result.record.name,
		sessionId: result.record.rex.sessionId,
		windowId: result.record.rex.windowId,
		blockId: result.record.rex.blockId,
		reusedBatch: result.reusedBatch,
	};
}

export function sendOutcome(result: SendResult): SendOutcome {
	return {
		message: result.message,
		delivery: result.delivery,
		queuedBehindRunningTurn: result.queuedBehindRunningTurn,
		unconfirmed: result.unconfirmed,
	};
}

export function waitOutcomeEntries(results: readonly WaitResult[]): WaitOutcomeEntry[] {
	return results.map((result) => {
		const entry: WaitOutcomeEntry = {
			handle: result.handle,
			outcome: result.outcome,
			state: result.state,
			agentState: result.agentState,
			turn: result.turn,
			processExitCode: result.processExitCode,
		};
		if (result.pendingMessages !== undefined) entry.pendingMessages = result.pendingMessages;
		if (result.detail !== undefined) entry.detail = result.detail;
		return entry;
	});
}

export function stopOutcomes(results: readonly StopResult[]): StopOutcome[] {
	return results.map((result) => {
		const entry: StopOutcome = { handle: result.handle, stopped: result.stopped, removed: result.removed };
		if (result.detail !== undefined) entry.detail = result.detail;
		return entry;
	});
}

export function transcriptOutput(handle: string, transcript: Transcript, options: { tail?: number } = {}): TranscriptOutput {
	const output: TranscriptOutput = { handle, messages: transcript.messages, text: transcript.text };
	// A non-positive or unparsable limit reads the whole session, so it is not a tail.
	if (options.tail !== undefined && Number.isFinite(options.tail) && options.tail > 0) output.tail = options.tail;
	return output;
}
