/**
 * The read-only inspection tools: list runs, read one run's lifecycle detail,
 * and read its transcript. They share the lifecycle and transcript readers with
 * the CLI and publish the canonical contracts from `contracts.ts`.
 *
 * Inspection is deliberately outside accounting: these tools never observe
 * Usage, never claim ownership and never mutate a run. Ownership-aware work
 * stays in the accounting tools.
 */
import type { AgentToolResult, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
	runDetail,
	runSummary,
	transcriptOutput,
	type RunDetail,
	type RunSummary,
	type TranscriptOutput,
} from "./contracts.ts";
import { describeRun, listRuns, readTranscript, type RunView } from "./lifecycle.ts";
import type { Transcript } from "./session-log.ts";

export interface InspectionToolDeps {
	env?: NodeJS.ProcessEnv;
	list?: (filter: { parentSessionId?: string }) => Promise<RunView[]>;
	describe?: (handle: string) => Promise<RunView>;
	read?: (handle: string, options: { tail?: number }) => Transcript;
}

function textResult<Details>(text: string, details: Details): AgentToolResult<Details> {
	return { content: [{ type: "text", text }], details };
}

function errorResult<Details>(error: unknown, details: Details): AgentToolResult<Details> {
	return {
		content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }],
		details,
		isError: true,
	};
}

export function registerInspectionTools(pi: ExtensionAPI, deps: InspectionToolDeps = {}): void {
	const env = deps.env ?? process.env;
	const list = deps.list ?? ((filter: { parentSessionId?: string }) => listRuns({ env }, filter));
	const describe = deps.describe ?? ((handle: string) => describeRun(handle, { env }));
	const read = deps.read ?? ((handle: string, options: { tail?: number }) => readTranscript(handle, options, env));

	pi.registerTool({
		name: "rex_list",
		label: "Rex subagent list",
		description: "List Rex runs, defaulting to this parent session; set all to include every parent.",
		parameters: Type.Object({
			all: Type.Optional(Type.Boolean({ description: "Include runs from every parent session" })),
		}),
		async execute(_id, params, _signal, _update, ctx) {
			try {
				const runs = await list({ parentSessionId: params.all === true ? undefined : ctx.sessionManager.getSessionId() });
				const summaries: RunSummary[] = runs.map((run) => runSummary(run));
				return textResult(JSON.stringify(summaries, null, 2), summaries);
			} catch (error) {
				return errorResult<RunSummary[]>(error, []);
			}
		},
	});

	pi.registerTool({
		name: "rex_status",
		label: "Rex subagent status",
		description: "Read one Rex run's display state, turn state, process state, exit code and errors.",
		parameters: Type.Object({ handle: Type.String() }),
		async execute(_id, params, _signal, _update, _ctx) {
			try {
				const detail: RunDetail = runDetail(await describe(params.handle));
				return textResult(JSON.stringify(detail, null, 2), detail);
			} catch (error) {
				return errorResult<RunDetail | undefined>(error, undefined);
			}
		},
	});

	pi.registerTool({
		name: "rex_logs",
		label: "Rex subagent logs",
		description: "Read a Rex run's transcript, limited to the last lines when tail is set.",
		parameters: Type.Object({
			handle: Type.String(),
			tail: Type.Optional(Type.Number({ description: "Keep only the last N rendered lines" })),
		}),
		async execute(_id, params, _signal, _update, _ctx) {
			try {
				const transcript = read(params.handle, { tail: params.tail });
				const output: TranscriptOutput = transcriptOutput(params.handle, transcript, { tail: params.tail });
				return textResult(output.text, output);
			} catch (error) {
				return errorResult<TranscriptOutput | undefined>(error, undefined);
			}
		},
	});
}
