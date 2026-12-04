# A server restart is terminal for every run it hosted

Each record pins the Rex server instance that launched it (`instance_id` from
`rex whoami`). When validation meets the same endpoint and host id but a
different instance id, the run is `restarted`: display state `gone`, no exit
code, and a detail saying the server restarted since the launch. A changed
endpoint or host id is still `stale`. The pin is optional, so a record written
before it and a server that reports no instance id behave exactly as before: no
pin, no new outcome.

## Considered Options

- **Reattach to the restored tab.** Rex 1.0 restores every session, tab and pane
  with unchanged ids, so the ids still resolve. But the terminal comes back as a
  shell: the ids now name a process that was never the child, and adopting them
  would manage the wrong thing — worse, a user-written `detect` trust rule could
  bring back a Pi without the child extension or the spawn-time tool
  restrictions. The run is the process that was launched, not the window that
  survived it.
- **Classify as `exited` with a synthetic exit code.** An `exited` run carries
  `processExitCode`, and every success rule reads it. Inventing one would turn
  "the server died" into a claim about how the child ended, and `exit 0` would
  even count as success wherever the work rules happened to pass. No exit code
  exists here, so none is reported.
- **Leave it `unknown`.** That is the answer for an unreachable server, and it
  deliberately keeps `wait` polling and `send` queueing. A restarted server has
  answered and proved the child cannot be there, so `unknown` would make `wait`
  hang to its deadline and let `send` write into an inbox nothing drains — the
  silent message loss this package exists to prevent.
- **Rely on Rex Program Resume.** Rex resumes a restored terminal only when the
  program reported a resume command, which Pi does only while
  `OSC7577_TOKEN` is set. Leaving that to Rex would make the outcome depend on
  the user's trust rules: a matching rule restores an unmanaged Pi, and no rule
  restores a shell that still looks alive. The lifecycle must not delegate its
  terminal decision to terminal-restore configuration.

## Consequences

- A restart is a probe outcome, not a fourth source of truth
  ([ADR-0001](0001-three-sources-of-truth.md)): it travels through the existing
  `gone` display state and its `detail`, and the canonical result contracts are
  unchanged.
- `wait` resolves the run as `gone` at once and the CLI exits 1; `send` refuses
  it and writes nothing. Both follow from `gone` already being terminal
  ([ADR-0003](0003-stopping-is-not-terminal.md)).
- `stop` closes the restored tab by the record's pinned ids: Rex restored it
  under exactly the ids the record holds, so the stop is still the right
  operation. It validates the pinned endpoint and host uncached and accepts the
  same endpoint and host with a **different instance** while a changed endpoint
  or host stays refused as `stale`. The tolerance belongs to this ADR, because
  it follows from "a restored tab is not the run" rather than from caching
  ([ADR-0010](0010-read-paths-cache-rex-validation.md)).
- The describe path reports the restart instead of swallowing the validation
  failure as `unknown`, and that verdict replaces the block probe, so
  describing a restarted run costs no block call. Only `prune`'s removal
  decision asks Rex about the pinned block, because the verdict says nothing
  about whether Rex restored a tab.
- Children do not report a resume command: the launcher removes Pi's Program
  Resume token from the child's environment, so a restored tab is a plain shell
  carrying the run's title rather than an unmanaged Pi. This is the sub-decision
  that makes "no recovery path" true rather than merely declared.
- Detection is bounded by the read-path cache
  ([ADR-0010](0010-read-paths-cache-rex-validation.md)) and never by the widget:
  a restarted child keeps showing its last local state until a probing command
  runs, and the settle-time cleanup audit hands it to the parent for a `rex_stop`
  decision. Both stay `probe: false`.
- Older servers and older records are untouched: without a pinned instance there
  is nothing to compare, so no run turns `gone` on upgrade.
- The restored tab, when Rex restored one, stays until `stop` or the user closes
  it. A restart that restored nothing is still reported as `restarted`: the
  verdict answers for the server instance, not for the block, and describing a
  pinned run never yields `missing`. `prune` therefore asks Rex about the pinned
  block itself — the record is kept while that block exists and removed once
  Rex reports it missing (exit code 3), while an undetermined probe keeps it —
  and `stop` reaches the ordinary confirm-by-probe path when there is no tab to
  close.
