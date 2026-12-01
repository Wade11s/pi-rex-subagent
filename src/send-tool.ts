import type { AgentToolResult, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { sendOutcome, type SendOutcome } from "./contracts.ts";
import type { Delivery } from "./inbox.ts";
import { sendMessage, type SendResult } from "./lifecycle.ts";
import { readRecord, type RunRecord } from "./record.ts";

export interface SendToolDeps {
	env?: NodeJS.ProcessEnv;
	send?: (handle: string, message: string, options: { delivery?: Delivery }) => Promise<SendResult>;
	read?: (handle: string) => RunRecord | undefined;
}

type SendToolResult = AgentToolResult<SendOutcome | Record<string, never>>;

function deliveryFromTool(value: unknown): Delivery {
	if (value === undefined) return "auto";
	if (value === "queue") return "followUp";
	if (value === "auto" || value === "steer" || value === "interrupt") return value;
	throw new Error(`unknown delivery mode: ${String(value)}`);
}

/** Parent-side message controls, including abort-and-replace delivery. */
export function registerSendTool(pi: ExtensionAPI, deps: SendToolDeps = {}): void {
	const env = deps.env ?? process.env;
	const read = deps.read ?? ((handle: string) => readRecord(handle, env));
	const send = deps.send ?? ((handle: string, message: string, options: { delivery?: Delivery }) => sendMessage(handle, message, options, { env }));

	pi.registerTool({
		name: "rex_send",
		label: "Rex subagent send",
		description:
			"Send to a Rex child owned by this parent; adopt CLI-created runs first. delivery=interrupt aborts the current turn and starts a new prompt after it settles; queue waits until the turn ends; steer joins the running turn; auto prompts when idle and steers when busy.",
		parameters: Type.Object({
			handle: Type.String(),
			message: Type.String(),
			delivery: Type.Optional(Type.Union([Type.Literal("auto"), Type.Literal("steer"), Type.Literal("interrupt"), Type.Literal("queue")])),
		}),
		async execute(_id, params, signal, _update, ctx): Promise<SendToolResult> {
			signal?.throwIfAborted();
			try {
				const parentSessionId = ctx.sessionManager.getSessionId();
				const record = read(params.handle);
				if (!record) throw new Error(`no rex subagent with handle ${params.handle}`);
				if (record.parentSessionId !== parentSessionId) {
					const hint = record.parentSessionId === undefined ? "; call rex_adopt first for a CLI-created run" : "";
					throw new Error(`run ${params.handle} is not owned by this parent session${hint}`);
				}
				const result = sendOutcome(await send(params.handle, params.message, { delivery: deliveryFromTool(params.delivery) }));
				return { content: [{ type: "text", text: JSON.stringify(result) }], details: result };
			} catch (error) {
				signal?.throwIfAborted();
				return {
					content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }],
					details: {},
					isError: true,
				};
			}
		},
	});
}
