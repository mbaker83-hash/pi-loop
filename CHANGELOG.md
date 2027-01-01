# Changelog

## 0.1.0 — 2027-01-01

Initial release of `@mbaker83/pi-loop`.

- `/loop` slash command: `list`/`status`, `add` (flags: `--name`, `--model`, `--thinking`,
  `--extensions`, `--iterations`/`--max-iterations`, `--stop-at`, `--stop-after`),
  `stop`/`cancel`/`remove`, `run`, `history`, `clear` (UI confirmation), `help`, and argument
  completions for subcommands and loop ids.
- Agent tools: `loop_create`, `loop_list`, `loop_cancel`, `loop_history` — registered active and
  sharing one creation path with `/loop add`.
- Background runner: ambient extensions by default (no `--no-extensions`), optional per-loop
  explicit `--no-extensions -e <entry>` list, `--print --no-session --model <provider/id>
  [--thinking <level>] -- <prompt>` child invocation, `PI_LOOP_CHILD=1` recursion guard,
  64 KiB stdout/stderr capture caps, 15-minute timeout with SIGTERM→SIGKILL escalation,
  ANSI/control stripping and 500-char excerpt clipping, `@temp-file` prompt delivery above
  16,000 chars.
- Scheduler: single session-scoped 1-second interval, planned-time-anchored drift-free advance,
  skip-on-overlap recorded as `skipped` without counting as an iteration, auto-stop on
  `maxIterations` or `stopAt` with a `loop.stopped` entry, visible notice, widget update and
  loop removal; in-flight runs finish before the stop notice.
- Reporting: `loop.run` session entries, visible `loop.result` follow-up messages,
  `ctx.ui.notify`, and a `--extensions` hint when stderr reports a missing model.
- Boxed `loops` widget above the editor (TUI component factory with 1-second repaint; string[]
  fallback in non-TUI modes), bounded height with `+N more`.
- Persistence: `<cwd>/.pi/loops.json` (schema version 1), trust-gated reads/writes, atomic
  temp+rename writes, corrupt-file backup and reset, history capped at 5 runs per loop.
- Hardening: user-level project authorization (`pi-loop-trusted.json` under the Pi agent
  directory) required before restoring persisted loops, with a UI confirmation prompt and
  non-UI refusal; restored loop `cwd` sanitized to the project cwd. Project ownership lease with
  per-tick heartbeats, ~15 s stale takeover and read-only non-owner sessions. Failed persistence
  deduplicates its warning and retries on later ticks/shutdown. Corrupt-file backup failures and
  read errors leave the original untouched. Inclusive stop boundary (`stopAt === nextFireAt`
  fires once then stops). Run completions bound to run identity; async bounded shutdown awaits
  SIGKILL escalation and temp prompt cleanup; temp prompts are mode 0600, cover `@`-leading
  prompts, and are removed on abort/spawn failure; timeout above the signed 32-bit timer limit is
  rejected and a terminal fallback settles after SIGKILL; verbs/timestamps/flags parsing hardened
  (verbatim prompts, missing flag values rejected, strict dates, optional interval spacing,
  quoted inline `=` flag values).
- Hardening (round 2): failed authorization recording refuses restoration/scheduling; late
  stop-boundary firing is bounded to a 60 s grace and manual runs refuse strictly expired
  stop times; lease acquisition is atomic (exclusive create + rename-to-quarantine stale
  takeover) with Windows case-normalized project keys and renew-only heartbeats; ownership is
  required for every store mutation/completion/flush with authoritative reload on reacquire,
  read-only listing refresh/reacquire, and owner-only corrupt-store recovery; explicit store
  status blocks creation/writes on unreadable, unbacked-corrupt or declined/refused stores;
  prospective `nextFireAt`/`iterationsRun` are persisted before launching so failed persistence
  cannot double-run bounded work; authorization updates merge concurrent projects; abort clears
  the timeout and kill escalation is idempotent; dirty/warning lifecycle state resets per
  `session_start`.
- Tests: parse, state, store, scheduler, runner, widget, messages, registration, trust, lease,
  child guard, no-subagent-dependency and public-repo hygiene guards, and a real-spawn
  `stub-cli` test.
