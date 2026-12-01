// A parent Pi's spawn call in its own process: the fixture's PATH, HOME and
// agent directory are the real process environment, so `rex_spawn` resolves the
// fake Rex CLI and the fake child Pi exactly as the parent extension would.
import { readFileSync } from "node:fs";
import { registerAccountingTools } from "../../src/accounting-tools.ts";

const [paramsPath, parentSessionId, cwd] = process.argv.slice(2);
if (!paramsPath || !parentSessionId || !cwd) throw new Error("params path, parent session, and cwd are required");

const params = JSON.parse(readFileSync(paramsPath, "utf8"));
const handlers = new Map();
const tools = new Map();
const pi = {
	on(name, handler) {
		handlers.set(name, handler);
	},
	registerTool(tool) {
		tools.set(tool.name, tool);
	},
};
const context = {
	cwd,
	sessionManager: {
		getSessionId: () => parentSessionId,
		getBranch: () => [],
	},
};

registerAccountingTools(pi, { env: process.env });
await handlers.get("session_start")?.({}, context);
const tool = tools.get("rex_spawn");
if (!tool) throw new Error("rex_spawn was not registered");
const result = await tool.execute("call-1", params, undefined, undefined, context);
process.stdout.write(JSON.stringify({ result, parameters: tool.parameters }));
