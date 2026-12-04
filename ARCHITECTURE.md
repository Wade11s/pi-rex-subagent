# Architecture

The contract: what must be true of a run, and what may never be assumed. The
reasoning behind each rule, and the alternatives that were rejected, live in
[`docs/adr/`](docs/adr/). This file states rules; an ADR defends one.

Read this before touching `src/lifecycle.ts`, `src/record.ts`,
`src/stop-policy.ts`, `src/finalize-stop.ts` or `src/child.ts`.

## The three sources of truth

Every run is described by three independent sources, each with its own
lifetime:

| Source | File | Written by | Says |
| --- | --- | --- | --- |
| Record | `metadata.json` | parent CLI and accounting-aware parent tools | pinned Rex endpoint/host/instance, session/window/block ids, accounting ownership, durable state |
| Status | `status.json` | child extension, on every turn event | the agent's current **turn** state |
| Probe | `rex block call … process` | parent CLI, on demand | the **OS process** behind the window, and its real exit code |

`usage.json` is a separate accounting contract, not a fourth source of
lifecycle truth. The child writes cumulative selected-branch Usage snapshots;
the parent's persisted tool results are the authoritative cross-process
accounting records. Neither one changes the record/status/probe state machine.
See [Usage accounting](docs/usage-accounting.md).

Rex `program_status_changed` and `child_exited` events are wakeups, not a fourth
source of truth. `wait --any` subscribes to them, then reconciles the same
record/status/probe state before returning a result. Startup and a slow fallback
snapshot cover reports missed while subscribing or after a disconnect.

The agent's turn state and the OS process state are **separate axes**:

- `agentState` (from `status.json`): `starting | busy | idle | stopped`
- `processState` (from the probe): `starting | running | exited | gone | unknown`
- `processExitCode`: the OS exit code, known only after the process ends

`observeRun` in `src/record.ts` merges them into one display state, with this
precedence (first match wins):

1. record `failed` → the launch never produced a manageable process
2. record `stopped` → stop was confirmed; missing Rex resources are expected
3. probe `missing` → `gone`: the Rex resources no longer exist
4. probe `restarted` → `gone`: the pinned server instance restarted since the
   launch, so the child ended with the old server. Terminal, with **no** exit
   code — none exists — and a detail that says the server restarted. It sits
   below `missing` because a block Rex no longer holds is gone whatever the
   server did. Describing a pinned run never yields both: the restart verdict
   comes from the failed instance check, which replaces the block probe, so
   such a run is reported as `restarted` and never as `missing`. Only a block
   probe made for its own reason — `prune` asking whether the restored tab
   still exists — can observe a restarted run whose block is gone
5. probe `exited` → terminal, carrying the **real** exit code — even if a stale
   `status.json` still claims `busy` or `idle`. If the child had acknowledged
   the stop sentinel, this counts as a completed `stopped` instead
6. probe `unknown` → Rex unreachable: report the last `busy` signal, or
   `starting` while the record is still starting without any status file
7. otherwise the agent-turn state from `status.json` decides; note that a
   child status of `stopped` while the process still lives is **`stopping`**,
   not `stopped`: the child aborting its own turn is not a confirmed stop

The child extension never writes an exit code. A settled turn (`idle`) says the
*agent* finished; it says nothing about the *process*.

Rex 1.0 restores every session, tab and pane after a server restart with
unchanged ids, restarting each terminal as a shell. **A restored tab is not the
run.** The record pins the server instance that launched it (`instance_id` from
`rex whoami`) — read once at discovery and once more when the record is written
after the launch, so a restart inside the launch window pins the instance that
actually hosts the new tab; a server reporting a different instance proves the
process behind that tab cannot be the child, so the run is `gone` — never
`exited` with a synthetic exit code, and never `unknown`, because the server
answered.
A record without a pin (an older record, or a server that reports no instance
id) keeps the unchanged rules: a changed endpoint or host id is `stale`, an
unreachable server is `unknown`.

> Why: [ADR-0001](docs/adr/0001-three-sources-of-truth.md),
> [ADR-0002](docs/adr/0002-turn-and-process-are-separate-axes.md),
> [ADR-0013](docs/adr/0013-a-server-restart-is-terminal.md).

## Terminal states

`failed`, `stopped`, `gone` and `exited` are terminal. `stopping` is **not**
terminal: it means the child saw the stop sentinel and aborted its turn, but
the OS process is still alive and the close was not confirmed — `wait` keeps
polling until the process really ends (then the outcome is `stopped` with the
real exit code, or `exited`). Nothing in this package restarts a dead run;
there is no recovery path, and a server restart is one: the child ended with
the old server, and the restored tab must not be mistaken for it. `wait`
resolves terminal states immediately:

- `idle` → turns finished (turn ≥ 1 and an empty inbox), process alive
- `stopped` → stopped on purpose (confirmed record, or child-acknowledged stop
  whose process then ended)
- `exited` → the process ended; `processExitCode` is Rex's `last_exit.exit_code`
- `gone`, `failed` → the run is no longer manageable (a restart is a `gone`
  with the restart detail, and no exit code)
- `timeout` → deadline passed while non-terminal (including `stopping`)

Aborting the parent `rex_wait` tool is not a wait outcome. It interrupts the
wait's probes, polling sleep, and event fallback, closes event subscriptions,
and rethrows the abort without completing accounting observation or committing
cursors. The child runs are left untouched, and no timeout, lifecycle result, or
accounting cursor is fabricated.

A run that dies **before its first turn** or **mid-turn** still resolves as
`exited` (not `timeout`), so callers always learn the real exit code.

`wait --any` additionally returns `blocked` and `error` as early **attention**
outcomes. They are not terminal run states and never count as success; the run
may continue or be steered afterwards. Pending handles are omitted whenever at
least one result is ready. Default `wait` retains its all-settled barrier.

`waitOutcomeOk` classifies an `exited` result as success only when **all** of
these hold: exit code `0`, `agentState` was `idle` (not `busy`/`starting`/never
written), at least one turn ran (`turn > 0`), and no messages were left queued
in the inbox (`pendingMessages === 0`). Exit code 0 alone proves nothing — the
TUI can be closed (or Pi die in startup) before the first turn; that case is
reported as failure, matching "after finishing its turns".

> Why: [ADR-0003](docs/adr/0003-stopping-is-not-terminal.md),
> [ADR-0004](docs/adr/0004-exit-zero-alone-is-not-success.md),
> [ADR-0013](docs/adr/0013-a-server-restart-is-terminal.md).

## Stop semantics

`stop` writes the local `stop` sentinel, then closes the Rex session (if the
run owns it) or just the window. The record is marked `stopped` — and `--remove`
may delete the run directory — **only after** Rex confirmed the close, or a
follow-up probe proved the block no longer exists (a client-side timeout may
still have executed server-side).

A server restart does not make the restored tab unstoppable. The stop validates
the pinned endpoint and host uncached and accepts the same endpoint and host
with a different server instance, because the tab Rex restored under the run's
ids is exactly what `stop` must close; a changed endpoint or host is still
refused as `stale`. If the restart restored nothing, the ordinary `missing` and
confirm-by-probe rules apply. An unconfirmed stop keeps the record and its
`stopError`, exactly as for a live run.

`prune` deletes a record only when its Rex window is gone. For a restarted run
the restart verdict says nothing about the block — Rex restores tabs under the
same ids — so `prune` probes the block the record pins: while Rex still holds
that block the restored window exists and the record is kept, and once Rex
reports it missing (exit code 3) the record is pruned. An undetermined probe
fails closed and keeps the record, and a confirmed `stopped` record is
removable as before. The canonical result contracts do not change: a restart
still surfaces as `gone` with its detail.

On failure:

- the record keeps its previous state, so the stop can be retried;
- `stopError` on the record records why;
- `--remove` never runs — deleting the only management record while the child
  may still be alive would orphan it.

The sentinel is always written. The child that sees it aborts the running turn
and publishes an early non-final usage snapshot. Once the aborted turn and its
tool results settle, it publishes the final snapshot, writes `status: stopped`,
and requests Pi's graceful shutdown (which exits with the normal success code).
So even when the Rex CLI is unreachable, the agent process can end and the next
probe observes the real exit. Until stop is confirmed the run displays
`stopping` — not a terminal `stopped`.

That graceful path is bounded (10 s by default, overridable with
`REX_SUBAGENT_STOP_GRACE_MS`). If the aborted turn never settles, or the final
snapshot cannot be published, the child falls back to the pre-accounting forced
success exit: it writes `status: stopped` and exits 0, so an intentional stop
is never reclassified as an incidental nonzero `exited` outcome by a window
kill. The fallback never claims a final snapshot for an unsettled turn. The
first live parent attempt still requires a final snapshot and keeps records
(plus the `usageFinalizationRequired` marker) when it is unavailable. A later
retry that proves the process terminal may instead finish with an explicit
`finalization: "unconfirmed"` or `snapshot: "missing"` diagnostic and remove
the records, so unsettled usage may remain unrecoverable; child `stopped` status
is not an accounting-completion signal.

The accounting-aware parent stop path waits up to 15 s for that final snapshot
before the close, deliberately longer than the child's default 10 s grace so a
healthy slow settlement is not preempted. It performs final observation before
removal. A finalization failure
does not prevent the safety stop, but it prevents that accounting-aware removal
attempt and leaves a durable `usageFinalizationRequired` marker. The marker is
persisted only when the run was reliably live immediately before the stop; an
undeterminable pre-stop state (a failed describe or an `unknown` display state)
fails closed for that attempt alone and cannot poison later dead-child
collection.

A later retry with a provably terminal pre-stop process can collect the last
valid non-final snapshot as `finalization: "unconfirmed"`, without changing
its `final: false` value. Successful collection clears the marker and permits
removal. Malformed snapshots remain untouched and keep the retry state. If an
owned direct-spawn or pre-upgrade run dies before ever publishing a snapshot,
terminal wait/stop can record a sequence-zero `snapshot: "missing"`,
`finalization: "unconfirmed"` cursor with no Usage delta, even when the old run
has no branch baseline. Its zero value is recovery bookkeeping, not a historical
usage claim; replay is idempotent, live/missing and adoption/missing remain
errors, and a later-appearing snapshot is rejected rather than charged as
unknown history. Existing CLI stop and prune behavior does not provide
accounting-aware removal guarantees.

If a child launches but its parent spawn baseline cannot be recorded, the
accounting spawn path stores `usageBaselineError` and rolls back through a
non-removing stop. The failed tool result reports the handle and whether
rollback succeeded; a rollback failure explicitly requires external management.
The retained failed spawn cannot be adopted to discard its unknown history.
Existing CLI stop remains available for that management path.

> Why: [ADR-0008](docs/adr/0008-finalization-is-decided-before-the-stop.md).
> CLI `stop` deliberately stays a management operation; see
> [ADR-0011](docs/adr/0011-deepen-four-shallow-seams.md).

## Message delivery semantics

- A message is one JSON file, `inbox/NNNN.json`, written atomically
  (temp file + rename) — readers never see partial writes.
- Delivery is **at least once into the inbox, exactly one file per message**:
  the child consumes files in order and unlinks each after handing it to Pi.
  If the child dies between delivering and unlinking, the message is re-delivered
  on restart of the same run; it is lost if the run is removed.
- Sending to a run whose process is provably dead (`stopped`, `gone`, `exited`,
  `failed`) is **rejected** — nothing would ever consume the file.
- When the probe is `unknown` (Rex unreachable) the message is still queued,
  and the result says `unconfirmed: true`: it will be delivered only if the
  child turns out to be alive. The child polls the inbox locally; delivery does
  not depend on Rex.
- `followUp` is the queue delivery: Pi receives it immediately as a follow-up,
  but the model sees it only after the running turn stops. The CLI `--queue`
  and `rex_send` `delivery: "queue"` are aliases for it.
- `interrupt` while busy keeps its inbox file in place, aborts the current turn,
  and waits for `agent_settled`. The child publishes the aborted turn's usage,
  then hands the message to Pi as a new user prompt without writing an
  intermediate `idle` status. This preserves at-least-once delivery and prevents
  `wait` from settling between the abort and the replacement prompt. Already
  queued Pi messages are not discarded. An interrupt never stops the run or
  changes its session branch. While the interrupt is pending, later inbox
  entries stay queued to preserve order. If the aborted turn never settles, they
  remain blocked until the run is stopped.

### Inbox concurrency

Two CLI processes sending to one run must not pick the same index (POSIX
`rename` would let the second silently overwrite the first). `queueMessage`
serializes allocate-index → write → update-`.seq` behind `inbox/.lock`:

- the lock is created with `O_EXCL` and holds a unique **owner token**;
- a fresh lock is waited on (bounded); a lock older than 10 s is treated as
  abandoned and stolen;
- a holder whose lock was stolen neither releases the successor's lock (the
  token is re-read before unlink) nor publishes under it (`owns()` is re-read
  before the rename; on mismatch the allocation restarts). The remaining
  exposure is the tiny verify→rename gap, and only for a holder that already
  looked 10 s stale;
- the index is `max(last file, .seq) + 1` (plus a same-name guard for crash
  leftovers), so numbering survives a crash between the rename and the `.seq`
  write **as long as the message file is still present** to be scanned. If the
  child already consumed and unlinked it before the next sender runs, the
  number may be reused once — harmless, because indexes only order the files
  present in the inbox, they are not message identities.

Within one process, concurrent `queueMessage` calls interleave the same way.

> Why: [ADR-0009](docs/adr/0009-inbox-is-at-least-once.md).

## Concurrency contracts

| Operations | Contract |
| --- | --- |
| `send` ∥ `send` | serialized by the inbox lock; distinct indexes |
| `send` ∥ `spawn` | the first message is queued before the window exists; the child drains on boot |
| `send` ∥ `stop` | a stop may race a send; once the run is `stopping` the child no longer drains, so sends are refused |
| `stop` ∥ `stop` | idempotent; both converge on `stopped` or the same `stopError` |
| `observe` ∥ `observe` | parent-local transaction queue; each snapshot delta is charged at most once, multi-run calls commit atomically |
| `adopt` ∥ `adopt` | a complete per-run owner temporary file is published once by atomic no-overwrite hard link; the first complete claim wins across independent parent processes, later adopters re-read it, and no stale lock needs stealing or deletion |
| `spawn` ∥ `prune` | `prune` keeps `starting` records younger than 5 minutes, so an in-flight launch is never deleted |
| `spawn` ∥ `spawn` (same group, one process) | `resolveBatch` lists sessions before any sibling has created theirs, so each would create its own. The first launch publishes the session id it resolves — created or found — while still in flight; siblings that arrive meanwhile join it with `window new` instead of listing, so one group is one session. Reading the share and publishing one's own is one synchronous step, so exactly one spawn per group publishes. The entry is forgotten the moment the launch settles, so a later spawn lists again and notices a session the user closed; a join that fails looks again — the waiters elect one new publisher among them, or list and create — only when a listing answers without the session, the one proof that no window of the run can exist. In every other case, including the `rex` CLI giving up after the server may have acted, the window may exist, so the run fails instead of launching a second one. For the same reason `rex ls` without a `sessions` array, or with an entry without a `session_id`, is refused as invalid; a null list is an empty server |
| `spawn`/`prune`/`stop` ∥ `send` | a run directory may vanish between operations; every reader treats a missing record as "no such run" |
| record updates | read-modify-write per-field patches. `parentSessionId` may only be claimed once by adoption, under the parent-local transaction queue and atomic hard-link claim publication; `usageFinalizationRequired` is set only from a reliably live pre-stop state and cleared after successful collection; `usageBaselineError` is retained when post-launch baseline recording fails. As with concurrent CLI calls, bare CLI operations must not race accounting updates on the same run; no same-field multi-writer guarantee is added |

> Why: [ADR-0007](docs/adr/0007-adoption-claims-a-run-once.md),
> [ADR-0009](docs/adr/0009-inbox-is-at-least-once.md),
> [ADR-0012](docs/adr/0012-sibling-spawns-share-one-in-flight-session.md).

## Probe batching and caching

Probe cost is bounded:

- `whoami` validation is cached per `(endpoint, hostId, pinned instance)` for
  10 s per runner instance (failures are not cached); concurrent probes share
  one in-flight validation. A cache entry never answers for a different pinned
  server instance, so a run spawned after a restart cannot lend its successful
  validation to an older run whose instance ended;
- the describe path costs a restarted run no block probe: the instance check
  fails before any probe, and failures are not cached, so every later probing
  command re-derives the same terminal verdict. Only `prune`'s removal decision
  asks Rex about the pinned block. A cached success on a read path can still
  answer for up to one TTL, so a restart is noticed within 10 s of the next
  probing command;
- probes run with a concurrency limit of 6;
- `wait` bounds every Rex call by the remaining wall-clock budget, so one slow
  probe cannot blow past `--for`; an aborted parent wait also cancels its probe
  clients instead of waiting for that deadline;
- `wait --any` opens one streaming `rex events` subscription per involved
  session instead of relying on the 400 ms polling loop. Its 2 s reconciliation
  fallback still uses the same probe concurrency and deadline limits. The
  streaming client has a separate runner because `defaultRunner`'s output cap
  and process timeout are inappropriate for a long-lived event stream.

Mutating operations (`stop`, `open`, `send`) still validate uncached — they must
not act against a server that changed seconds ago. `send` classifies the run
without the cache so a cached pre-restart success cannot make the restored
tab's shell look like a live child and queue the message into an inbox nothing
drains. `stop` accepts the same endpoint and host after a restart because it is
closing the restored tab; `open` reports the restart instead of showing that
tab. The accounting-aware stop's pre-stop classification also validates
uncached, so a cached success from before a restart cannot make the dead child
look live and postpone its finalization.

Widgets use `probe: false`: they read only local files, which means they can
briefly show a stale `busy`/`idle` for a process that just died. The next
probing command (`status`, `wait`, `list --json`) corrects it.

> Why: [ADR-0010](docs/adr/0010-read-paths-cache-rex-validation.md).

## Public surfaces and the accounting boundary

Two surfaces share this state machine: the Pi parent tools and the
`rex-subagent` CLI. Neither has its own lifecycle logic. `src/contracts.ts`
pins the public shapes and adapters; `SendOutcome`, `WaitOutcomeEntry` and
`StopOutcome` are deliberate aliases of the lifecycle results with identity
adapters, so those three keep `src/lifecycle.ts` as their source of truth rather
than being duplicated. Each surface still owns its human presentation and the
tool-only accounting extension.

- `rex_list`, `rex_status` and `rex_logs` are read-only inspection. They reuse
  `listRuns`, `describeRun` and `readTranscript`, never observe Usage, never
  claim ownership and never mutate a run. Their details are the canonical
  `RunSummary`, `RunDetail` and transcript objects that `list --json`,
  `status --json` and `logs --json` print.
- `rex_spawn`, `rex_send`, `rex_wait`, `rex_observe`, `rex_adopt` and `rex_stop`
  are accounting-aware: they own baselines, cursors, ownership and
  finalization. Their tool results publish the same canonical lifecycle fields
  beside the tool-only accounting details: `rex_spawn` adds its `SpawnOutcome`
  to those details, and `rex_stop` keeps the legacy `stopped` object and
  `removed` field while adding the canonical `StopOutcome`.
- The CLI is the scripting and management surface. `wait` and `stop` are
  lifecycle operations; they never advance a parent cursor and promise no final
  observation. `stop --remove` and `prune` delete records and can bypass
  accounting; they are not an accounting-aware removal workflow.
- `open`, `prune`, `doctor` and `setup` have no Pi tools: they change UI, delete
  records, or report and repair installation state, beyond model-callable
  delegation.

CLI JSON and tool lifecycle payloads use the canonical fields and adapters in
`src/contracts.ts`. Pi's standard `usage` and the accounting cursors are
tool-only extensions: `src/contracts.ts` deliberately has no accounting shape.

`RunView` — the lifecycle's own view, not a published contract — additionally
carries the raw probe outcome (`probeState`), the record and the status.
`probeState` exists for the one decision that must tell two `gone` views apart:
`missing` is a probe that proved the block gone, while `restarted` is a verdict
about the server instance that still needs its own block probe before `prune`
may delete a record. The field is deliberately absent from `RunSummary`,
`RunDetail`, the wait outcome entry and the stop outcome, so a published result
keeps the canonical field set.

> Why: [ADR-0005](docs/adr/0005-parent-owns-usage-cursors.md),
> [ADR-0008](docs/adr/0008-finalization-is-decided-before-the-stop.md),
> [ADR-0011](docs/adr/0011-deepen-four-shallow-seams.md).

## Logs

`logs --tail N` renders only the last ~1 MB of the newest session JSONL, then
keeps the final N newline-separated segments of the rendered transcript — long
sessions must not make the CLI slow or heavy. The rendered text ends with a
newline, so the legacy window is N−1 visible lines: `--tail 1` keeps nothing
and `--tail 2` keeps the last visible line. A full read numbers prompts across the
whole session. A tail read first limits bytes from the end of the session; when
that drops earlier messages, `k` is relative to the retained byte chunk and starts
at the first user message in that chunk (`0` before it), not at the selected line
window.

`logs` and `rex_logs` render the same transcript, and the same legacy tail
window selects both the rendered `text` and the structured `messages`. A
message that begins before the selected window is kept whole when it contributes
visible text to that window, so `messages` never includes a message the window
does not reach. `logs --json` and the `rex_logs` details carry the structured
`role`/`turn`/`text` messages next to the rendered `text`, so automation need
not parse the human form. `rex_logs` and the CLI reject a `tail` that is not a
positive integer instead of silently reading the whole session.

## Command runner limits

`defaultRunner` kills commands after 15 s (Rex calls after 5 s) and caps
captured stdout/stderr at ~2 MB each, appending `[output truncated]`. Callers
that need more must stream it themselves.

## Known limits

- **Ownership-claim crash debris.** `.accounting-owner.json` is written as a
  complete temporary file and published by atomic no-overwrite hard link, so an
  existing claim is never overwritten and readers never see a create→write
  partial claim. Ordinary failures clean the temporary file. An actual process
  crash can leave an orphaned `.tmp-*` file, which readers ignore; before the
  link the run remains unowned, and after it the complete winner survives.
  Malformed legacy/external claims and conflicting metadata identities still
  fail closed rather than being automatically removed or replaced.
- **Hard-link filesystem support.** Ownership claims publish a complete
  temporary file with `link(2)` so readers never see partial content and an
  existing owner is never overwritten. Filesystems that do not support hard
  links return a run-level accounting error and no claim is published; there is
  deliberately no direct-write fallback that would reintroduce partial claims.
  The temporary file and target share a directory, so cross-device links are not
  attempted.
- **Inbox lock, verify→rename gap.** The ownership token eliminates the
  realistic stale-lock accidents (deleting a successor's lock, publishing under
  a successor), but the `owns()` check and the `renameSync` publish are not one
  atomic step. Two processes can in principle interleave in that gap — only if
  a holder already looked 10 s stale *and* was still alive. The critical
  section is a few synchronous fs operations, so a holder slow enough to be
  stolen from is effectively wedged, not healthy; we accept this as a
  documented low-probability residual risk. A strictly guaranteed lock would
  need a heartbeat/liveness-checked (or advisory-`flock`-style) scheme.
- **Widget staleness.** The status widget reads only local files, so it can
  briefly show a stale `busy`/`idle`/`stopping` for a run whose process just
  died; the next probing command corrects it.
- **Group launch across processes.** The in-flight session that siblings of one
  group share is a per-process share, which covers `rex_spawn` (every spawn of a
  parent runs in that parent's process) and sequential CLI spawns. Two
  `rex-subagent spawn` processes started concurrently with the same `--group`
  still each list, miss, and create their own session. Preventing that would
  need a cross-process lock with stale-holder handling; a post-hoc merge is not
  possible because each session's window already runs a child.
- **Ambiguous launch replies.** When `rex new` or `rex window new` acts on the
  server but the client sees a timeout or an unreadable reply, the run is
  `failed` with empty Rex ids while its window may still exist, unmanaged. This
  predates the group share, which neither reconciles nor worsens it: a joiner
  whose reply is lost fails its run, and the siblings of such a publisher list,
  find the orphaned session by label when the server did create it, and join
  it — the orphan stays unmanaged either way. Reconciling would mean listing by
  label and title after the failure, with its own ambiguity.
- **Re-election chain.** After a failed publisher the waiters elect another, one
  launch at a time. A persistently failing Rex therefore serialises a cohort's
  launches — each up to two Rex calls (`ls` and `new`), each failed join up to
  two more (`window new` and the proof) — so `prune`'s five-minute grace for
  `starting` records is outlived only by a cohort of about thirty, far beyond the
  skill's "about four" guidance. No retry bound: it would turn a transient
  second failure into a cohort failure.

> Why: [ADR-0007](docs/adr/0007-adoption-claims-a-run-once.md),
> [ADR-0009](docs/adr/0009-inbox-is-at-least-once.md),
> [ADR-0010](docs/adr/0010-read-paths-cache-rex-validation.md),
> [ADR-0012](docs/adr/0012-sibling-spawns-share-one-in-flight-session.md).
