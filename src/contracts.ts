/**
 * The canonical serializable results shared by the Pi tool surface and the
 * `rex-subagent` CLI. Each shape is a plain JSON value: the pure adapters below
 * define the canonical lifecycle shapes both surfaces publish, so CLI JSON and
 * tool details cannot drift into two different vocabularies. A surface still
 * owns its human presentation and the tool-only accounting extension.
 *
 * Accounting is deliberately absent here. Usage deltas, cursors and Pi's
 * standard `usage` are tool-only extensions of the parent tool result; the CLI
 * reports lifecycle only.
 */
import type { SpawnResult as LaunchedRun } from "./launch.ts";
import type { RunView, SendResult, StopResult, WaitResult } from "./lifecycle.ts";
import type { DisplayState, ProcessState, SupervisorState } from "./record.ts";
import { tailLineCount, type Transcript } from "./session-log.ts";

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

/**
 * These three public shapes deliberately alias the lifecycle results. The
 * lifecycle type is the source of truth and the identity adapters publish it
 * under the public names, so a field added there reaches both surfaces on
 * purpose rather than drifting through a second definition.
 */
/** One queued message's delivery decision; the lifecycle result is the source of truth. */
export type SendOutcome = SendResult;

/** One run's canonical wait outcome; the lifecycle result is the source of truth. */
export type WaitOutcomeEntry = WaitResult;

/** One run's canonical stop result; the lifecycle result is the source of truth. */
export type StopOutcome = StopResult;

/** The structured transcript, with the rendering `logs` prints as `text`. */
export interface TranscriptOutput {
	handle: string;
	messages: Transcript["messages"];
	text: string;
	/** The line limit applied to `text`, present only when one was requested. */
	tail?: number;
}

/** One run's canonical lifecycle fields. */
export function runSummary(view: RunView): RunSummary {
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

export function runDetail(view: RunView): RunDetail {
	return {
		...runSummary(view),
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
	return result;
}

export function waitOutcomeEntry(result: WaitResult): WaitOutcomeEntry {
	return result;
}

export function waitOutcomeEntries(results: readonly WaitResult[]): WaitOutcomeEntry[] {
	return results.map(waitOutcomeEntry);
}

export function stopOutcome(result: StopResult): StopOutcome {
	return result;
}

export function stopOutcomes(results: readonly StopResult[]): StopOutcome[] {
	return results.map(stopOutcome);
}

export function transcriptOutput(handle: string, transcript: Transcript, options: { tail?: number } = {}): TranscriptOutput {
	const output: TranscriptOutput = { handle, messages: transcript.messages, text: transcript.text };
	const tail = tailLineCount(options.tail);
	if (tail !== undefined) output.tail = tail;
	return output;
}
