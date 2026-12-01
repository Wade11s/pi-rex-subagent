import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { execFile } from "node:child_process";
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import {
	consumeInboxMessage,
	inboxDir,
	inboxEntries,
	quarantineInboxMessage,
	readQueuedMessage,
	type Delivery,
	type InboxPayload,
} from "./inbox.ts";
import { readRecord } from "./record.ts";
import { runDirFrom } from "./run-dir.ts";
import { DEFAULT_STOP_GRACE_MS } from "./stop-policy.ts";
import { publishUsageSnapshot } from "./usage.ts";

const exec = promisify(execFile);

export type DeliveryMethod = "prompt" | "steer" | "followUp" | "interrupt";

/**
 * The child is a normal interactive Pi. When it is idle a queued message starts
 * a turn; while it runs, the message uses the same `deliverAs` semantics the
 * tmux subagent uses.
 */
export function planDelivery(idle: boolean, delivery: Delivery): DeliveryMethod {
	if (idle) return "prompt";
	if (delivery === "followUp") return "followUp";
	if (delivery === "interrupt") return "interrupt";
	return "steer";
}

/**
 * Child-side half of a rex subagent. It is inert unless the parent set
 * REX_SUBAGENT_RUN_DIR, so loading it in an ordinary Pi session does nothing.
 *
 * Pi's own OSC 7501 reporting is left untouched: Rex decides how to present
 * working/done/blocked according to its Program Activity settings.
 */
export default function rexSubagentChild(pi: ExtensionAPI): void {
	const runDir = process.env.REX_SUBAGENT_RUN_DIR;
	if (!runDir) return;

	const inbox = inboxDir(runDir);
	const run = runDirFrom(runDir);
	const errorLog = join(runDir, "child.err.log");
	const handle = process.env.PI_REX_SUBAGENT_HANDLE ?? "";
	const rexBinary = process.env.REX_SUBAGENT_REX ?? "rex";
	let turn = 0;
	let context: ExtensionContext | undefined;
	let timer: ReturnType<typeof setInterval> | undefined;
	let delivering = false;
	/** The interrupt message stays in the inbox until the aborted run settles. */
	let pendingInterrupt: { name: string } | undefined;
	/** Inbox entries already reported as not being messages. */
	const reportedIgnored = new Set<string>();
	let stopping = false;
	let finalUsagePublished = false;

	/**
	 * How long an intentional stop waits for the aborted turn to settle before
	 * the legacy forced success exit takes over. The graceful path (final
	 * snapshot, then stopped status, then shutdown) always wins when it can
	 * complete; this only bounds the cases where it cannot. The parent's default
	 * final-snapshot wait is longer (15 s), so healthy settlements within this
	 * grace are not preempted.
	 */
	const stopGraceMs = (() => {
		const override = Number.parseInt(process.env.REX_SUBAGENT_STOP_GRACE_MS ?? "", 10);
		return Number.isInteger(override) && override >= 0 ? override : DEFAULT_STOP_GRACE_MS;
	})();
	let stopFallback: ReturnType<typeof setTimeout> | undefined;

	mkdirSync(inbox, { recursive: true });

	const publishUsage = (ctx: ExtensionContext, final = false): boolean => {
		try {
			const record = readRecord(handle);
			if (!record) {
				log(`usage ownership read failed for run ${handle || "unknown"}`);
				return false;
			}
			publishUsageSnapshot(ctx, runDir, handle, record.parentSessionId ?? null, final);
			if (final) finalUsagePublished = true;
			return true;
		} catch (error) {
			log(`usage snapshot write failed: ${String(error)}`);
			return false;
		}
	};

	const log = (line: string): void => {
		try {
			appendFileSync(errorLog, `${new Date().toISOString()} ${line}\n`);
		} catch {
			// Diagnostics must not disturb the TUI.
		}
	};

	const writeStatus = (state: "starting" | "busy" | "idle" | "stopped"): void => {
		// A status write must never break the TUI, so the codec's throw is caught
		// here rather than swallowing it inside the run-directory value.
		try {
			run.writeStatus({ state, turn });
		} catch (error) {
			log(`status write failed: ${String(error)}`);
		}
	};

	/** Ask a connected Rex app to show the tab this child was spawned from. */
	const returnToParent = async (): Promise<{ ok: boolean; message: string }> => {
		const record = handle ? readRecord(handle) : undefined;
		const parent = record?.parentRex;
		if (!record || !parent) {
			return {
				ok: false,
				message: "this subagent was not spawned from a Rex tab, so there is no parent tab to return to",
			};
		}
		const base = ["-S", record.rex.endpoint, "--autostart=false", "--timeout", "5s"];
		const apps: { clientId: string; label: string }[] = [];
		try {
			const { stdout } = await exec(rexBinary, [...base, "client", "ls", "--json"], { timeout: 10_000 });
			const parsed = JSON.parse(stdout) as { clients?: { client_id?: string; info?: { kind?: string; label?: string } }[] };
			for (const client of parsed.clients ?? []) {
				if (!client.client_id || client.info?.kind !== "app") continue;
				apps.push({ clientId: client.client_id, label: client.info.label ?? client.client_id });
			}
		} catch (error) {
			return { ok: false, message: `could not list Rex apps: ${error instanceof Error ? error.message : String(error)}` };
		}
		if (apps.length === 0) return { ok: false, message: "no Rex app is connected; open Rex, then try again" };
		const only = apps[0];
		if (!only) return { ok: false, message: "no Rex app is connected; open Rex, then try again" };
		if (apps.length > 1) {
			return {
				ok: false,
				message: `multiple Rex apps are connected (${apps.map((app) => app.label).join(", ")}); use rex-subagent open --client from the CLI`,
			};
		}
		const args = [
			...base,
			"-C",
			only.clientId,
			"do",
			"session.select",
			`session_id=${parent.sessionId}`,
			...(parent.windowId ? [`window_id=${parent.windowId}`] : []),
		];
		try {
			await exec(rexBinary, args, { timeout: 10_000 });
			return { ok: true, message: "returned to the parent tab" };
		} catch (error) {
			return { ok: false, message: `returning failed: ${error instanceof Error ? error.message : String(error)}` };
		}
	};

	const deliver = (ctx: ExtensionContext, entry: InboxPayload): boolean => {
		const method = planDelivery(ctx.isIdle(), entry.delivery);
		if (method === "interrupt") return false;
		try {
			if (method === "prompt") pi.sendUserMessage(entry.message);
			else pi.sendUserMessage(entry.message, { deliverAs: method });
			turn += 1;
			// A delivered prompt starts a run and a steer joins one; both are busy.
			writeStatus("busy");
			return true;
		} catch (error) {
			log(`delivery failed: ${String(error)}`);
			return false;
		}
	};

	const deliverPendingInterrupt = (ctx: ExtensionContext): "delivered" | "missing" | "failed" => {
		const pending = pendingInterrupt;
		if (!pending) return "missing";
		const entry = readQueuedMessage(runDir, pending.name);
		if (!entry) {
			pendingInterrupt = undefined;
			return "missing";
		}
		if (!deliver(ctx, entry)) {
			// Keep the pending marker so the timer can retry from idle without
			// publishing a transient idle status between attempts.
			return "failed";
		}
		consumeInboxMessage(runDir, pending.name);
		pendingInterrupt = undefined;
		return "delivered";
	};

	const drain = (ctx: ExtensionContext): void => {
		if (delivering) return;
		if (pendingInterrupt) {
			if (!ctx.isIdle()) return;
			const result = deliverPendingInterrupt(ctx);
			if (result === "delivered" || result === "failed") return;
			// The file vanished externally. The run is genuinely idle, so publish
			// before exposing that state, then continue with any later entries.
			if (publishUsage(ctx)) writeStatus("idle");
		}
		delivering = true;
		try {
			// Ordering, parsing and the quarantine target are the inbox module's
			// contract; the child only decides when to hand a message to Pi, and
			// reports entries that are not messages once rather than every tick.
			const entries = inboxEntries(runDir);
			// Keep the cache to entries that are still there, so a long-lived child
			// cannot accumulate the names of files that appeared once and vanished.
			const present = new Set(entries.ignored);
			for (const name of reportedIgnored) if (!present.has(name)) reportedIgnored.delete(name);
			for (const name of entries.ignored) {
				if (reportedIgnored.has(name)) continue;
				reportedIgnored.add(name);
				log(`ignored inbox entry ${name}`);
			}
			for (const name of entries.messages) {
				const entry = readQueuedMessage(runDir, name);
				if (!entry) {
					quarantineInboxMessage(runDir, name);
					log(`unreadable inbox message ${name}`);
					continue;
				}
				if (planDelivery(ctx.isIdle(), entry.delivery) === "interrupt") {
					// Abort first, but keep the inbox file until Pi reports the run
					// settled. Sending the replacement prompt while the old run is
					// still active would turn it into another queued message.
					pendingInterrupt = { name };
					try {
						ctx.abort();
					} catch (error) {
						log(`interrupt abort failed: ${String(error)}`);
					}
					return;
				}
				if (!deliver(ctx, entry)) return;
				consumeInboxMessage(runDir, name);
			}
		} finally {
			delivering = false;
		}
	};

	const cancelStopFallback = (): void => {
		if (stopFallback) clearTimeout(stopFallback);
		stopFallback = undefined;
	};

	/**
	 * Last resort for an intentional stop whose aborted turn never settles, or
	 * whose final snapshot cannot be published. The pre-accounting child always
	 * ended an intentional stop with a success exit; without this the run would
	 * linger until the Rex close kills it and the probe would report an
	 * incidental nonzero "exited" outcome. Accounting is not weakened: the
	 * parent still requires a final snapshot and keeps the records (and its
	 * finalization marker) when none exists, so a failed publication is never
	 * mistaken for a collected one.
	 */
	const forceStopExit = (): void => {
		cancelStopFallback();
		writeStatus("stopped");
		process.exit(0);
	};

	const finalizeStop = (ctx: ExtensionContext): void => {
		if (finalUsagePublished) return;
		if (publishUsage(ctx, true)) {
			// The final snapshot exists, so the clean stopped state is honest and
			// Pi's graceful shutdown ends the process with its normal exit code.
			cancelStopFallback();
			writeStatus("stopped");
			ctx.shutdown();
			return;
		}
		// The final snapshot could not be published. A graceful shutdown would
		// still exit zero, but with the turn state left "busy" the probe would
		// classify the run as an incidental "exited" failure instead of an
		// intentional stop, so force the legacy outcome instead.
		forceStopExit();
	};

	const tick = (): void => {
		const ctx = context;
		if (!ctx) return;
		if (run.stopRequested()) {
			if (stopping) return;
			stopping = true;
			if (timer) clearInterval(timer);
			timer = undefined;
			// This early snapshot is useful if shutdown is forced, but it is not
			// final until the aborted turn and its tool results have settled.
			publishUsage(ctx);
			stopFallback = setTimeout(forceStopExit, stopGraceMs);
			if (typeof stopFallback.unref === "function") stopFallback.unref();
			ctx.abort();
			if (ctx.isIdle()) finalizeStop(ctx);
			return;
		}
		drain(ctx);
	};

	const refuseNavigation = (ctx: ExtensionContext): { cancel: true } | undefined => {
		// Only a run with an accounting owner must keep one session branch.
		// A truly unowned CLI child keeps normal Pi navigation; adoption makes
		// later navigation refuse because the claimed cumulative stream would
		// otherwise change generation underneath the parent's cursor.
		const record = handle ? readRecord(handle) : undefined;
		if (!record) {
			ctx.ui.notify("Cannot verify this Rex run's accounting ownership; navigation is refused to fail closed", "warning");
			return { cancel: true };
		}
		if (!record.parentSessionId) return undefined;
		ctx.ui.notify("Managed Rex children keep one session branch for accounting; spawn a new run instead", "warning");
		return { cancel: true };
	};
	pi.on("session_before_switch", async (_event, ctx) => refuseNavigation(ctx));
	pi.on("session_before_fork", async (_event, ctx) => refuseNavigation(ctx));
	pi.on("session_before_tree", async (_event, ctx) => refuseNavigation(ctx));

	pi.registerCommand("back", {
		description: "Return to the Pi tab that spawned this subagent",
		handler: async (_args, ctx) => {
			const result = await returnToParent();
			ctx.ui.notify(result.message, result.ok ? "info" : "warning");
		},
	});

	pi.on("session_start", async (_event, ctx) => {
		context = ctx;
		publishUsage(ctx);
		writeStatus("starting");
		if (!timer) {
			timer = setInterval(tick, 200);
			if (typeof timer.unref === "function") timer.unref();
		}
		// Let the TUI finish initializing before the first turn starts.
		setTimeout(() => {
			if (context === ctx) drain(ctx);
		}, 500);
	});

	pi.on("agent_start", async (_event, ctx) => {
		context = ctx;
		writeStatus("busy");
	});

	pi.on("turn_end", async (_event, ctx) => {
		context = ctx;
		publishUsage(ctx);
	});

	pi.on("agent_settled", async (_event, ctx) => {
		context = ctx;
		if (stopping) {
			finalizeStop(ctx);
			return;
		}
		const published = publishUsage(ctx);
		// An interrupt is one continuous busy span from the parent's point of
		// view: aborted turn -> replacement prompt. Do not publish a transient
		// idle status that could let rex_wait settle in between. Delivery is not
		// gated on snapshot publication: snapshots are cumulative, and a later
		// turn can publish the same delta.
		if (pendingInterrupt) {
			const result = deliverPendingInterrupt(ctx);
			if (result === "delivered" || result === "failed") return;
		}
		if (published) {
			writeStatus("idle");
			drain(ctx);
		}
	});

	pi.on("session_compact", async (_event, ctx) => {
		context = ctx;
		publishUsage(ctx);
	});

	pi.on("session_tree", async (_event, ctx) => {
		context = ctx;
		publishUsage(ctx);
	});

	pi.on("session_shutdown", async (event, ctx) => {
		if (!finalUsagePublished) publishUsage(ctx, event.reason === "quit");
		if (timer) clearInterval(timer);
		timer = undefined;
	});
}
