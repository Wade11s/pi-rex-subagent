import type { AgentToolResult } from "@earendil-works/pi-coding-agent";
import type { Usage } from "@earendil-works/pi-ai";

/** One successful tool result: text for the model, details for the host. */
export function textResult<Details>(text: string, details: Details, usage?: Usage): AgentToolResult<Details> {
	return {
		content: [{ type: "text", text }],
		details,
		...(usage ? { usage } : {}),
	};
}

/** One failed tool result: the cause as text, with the caller's empty details shape. */
export function errorResult<Details>(error: unknown, details: Details): AgentToolResult<Details> {
	return {
		content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }],
		details,
		isError: true,
	};
}
