# pi-loop extension reference

`extensions/loop/index.ts` is the Pi extension entry point. It registers the `/loop` slash
command, four agent tools, the boxed `loops` widget, and the session lifecycle handlers that
drive the scheduler and persistence.

## Recursion guard

Background children inherit `PI_LOOP_CHILD=1`. At the very start of the extension factory, when
that env var is `1`, the factory returns without registering commands, tools, event handlers, or
timers. This is what makes ambient extension loading safe in the child.

## Commands

| Input                                    | Effect                                                                 |
| ---------------------------------------- | ---------------------------------------------------------------------- |
| `/loop` or `/loop list` (`/loop status`) | List loops: id, interval, countdown/running, model, mode, last status. |
| `/loop add <interval> [flags] <prompt>`  | Create a loop. Flags must come before the prompt.                      |
| `/loop stop <id>`                        | Remove a loop; aliases `cancel`, `remove`. Aborts an in-flight run.    |
| `/loop run <id>`                         | Fire the loop now (overlap rule applies; schedule is not advanced).    |
| `/loop history [id]`                     | Last 5 runs per loop (all loops grouped by id, or one loop).           |
| `/loop clear`                            | Remove all loops; asks for confirmation in the UI.                     |
| `/loop help`                             | Usage text.                                                            |

### `add` flags

- `--name <name>` — loop id slug of the name (lowercase `[a-z0-9-]`, max 32 chars). Without a
  name, the id is the next free `loop-<n>`. Duplicate slug ids are rejected.
- `--model <provider/id>` — model for the child; defaults to the session model captured at
  creation.
- `--thinking <level>` — `off|minimal|low|medium|high|xhigh|max`; defaults to the session
  thinking level captured at creation.
- `--extensions <csv>` — comma-separated extension entries. Default is ambient mode; when
  non-empty, the child runs with `--no-extensions` and one `-e <entry>` per item.
- `--iterations <N>` (alias `--max-iterations`) — integer ≥ 1; stop after N launched runs.
- `--stop-at <when>` — ISO-8601 datetime (`2027-01-02T14:15`), local `HH:MM` (today if still in
  the future, else tomorrow), or relative (`+24h`, `24h`). Must be in the future and at or after
  the first scheduled fire.
- `--stop-after <duration>` — shorthand for `stopAt = now + duration` (e.g. `24h`).
- `--` ends flag parsing; everything after it is the prompt verbatim.
- The prompt starts at the first non-flag token after the interval and is taken verbatim from there:
  quotes, a leading `@`, and `--`-looking text are preserved without tokenization.
- A flag whose next token starts with `--` is rejected as a missing value (for example
  `add 1m --name --iterations 1 Hi` errors instead of consuming `--iterations` as the name).
  Quote the value (`--name "--iterations"`) or use `--name=--iterations` when a flag-looking value
  is intended. Duplicate and unknown flags are rejected.
- Stop times use strict calendar validation: impossible dates (e.g. February 30, with or without a
  zone) are rejected instead of normalized, and local fractional seconds are preserved.

Intervals use an integer plus a single-letter unit (`s|m|h|d|w`, case-insensitive, optional
spaces, including in the `/loop add` interval token such as `add 30 m hi`), minimum 60 seconds
(e.g. `30m`, `2h`, `1d`, `1w`). Fractions, negatives, zero and unknown units are rejected.

Argument completions offer the subcommands, and loop ids for `stop`, `run` and `history`.

## Tools

All four tools are registered active (no `defaultActive: false`) and share the creation path with
`/loop add`. In a read-only (non-owner) session `loop_list` and `loop_history` work while
`loop_create` and `loop_cancel` return `isError: true` with the read-only warning.

- `loop_create({ interval, prompt, name?, model?, thinking?, extensions?, maxIterations?, stopAt? })`
  — creates and persists a loop; returns `{ id, intervalMs, model, thinking, extensions,
  nextFireAt, maxIterations, stopAt }` in `details` (with `null` for unset optional bounds).
  Returns `isError: true` with a message when validation fails. Prompt guidelines name
  `loop_create` so the model knows when to use it.
- `loop_list({})` — active loops with countdown, running state, model, extension mode, bounds and
  last status.
- `loop_cancel({ id })` — removes a loop and cancels an in-flight child; `isError` for an unknown
  id.
- `loop_history({ id?, limit? })` — last ≤ 5 run records per loop (JSON-ish text and `details`),
  grouped by loop id; `limit` is clamped to 1..5.

## Background run contract

- **Pi CLI resolution** (`resolvePiCommand`): `PI_LOOP_PI_BINARY` when set; else
  `process.execPath` + `<packageDir>/dist/bundle/cli.js` when that bundle exists; else
  `process.execPath` directly.
- **Invocation** (`buildChildInvocation`):
  - ambient: `--print --no-session --model <provider/id> [--thinking <level>] -- <prompt>`
  - explicit extensions: the same plus `--no-extensions` and `-e <entry>` for each entry before
    `--`.
  - Spawned with an argv array (no shell), `windowsHide: true`, `detached: false`,
    `cwd = loop.cwd`, env containing `PI_LOOP_CHILD=1`.
- **Long or `@`-leading prompts**: above 16,000 characters, or when the prompt starts with `@`
  (Pi's CLI treats a bare positional `@...` after `--` as a file reference), the prompt is
  written to an OS temp file (mode `0600` on POSIX) and passed as `@<path>`. The file is deleted
  on settle, on abort, and when spawn throws.
- **Capture**: stdout and stderr are captured into 64 KiB capped buffers (first cap bytes plus an
  `…[truncated]` marker). Output and error excerpts are stripped of ANSI/control characters,
  whitespace-collapsed, and clipped to 500 chars; empty stdout becomes `(no output)`.
- **Timeout / cancel**: default 15 minutes (`PI_LOOP_RUN_TIMEOUT_MS` overrides; values above
  Node's signed 32-bit timer limit of 2,147,483,647 ms are rejected and fall back to the default
  so the timer cannot clamp to 1 ms). On timeout the child gets `SIGTERM` and, after 5 s grace,
  `SIGKILL`; if the child never emits `close` after `SIGKILL`, a terminal fallback settles the run
  after one more grace period. Aborting the run signal clears the timeout and shares one
  idempotent escalation (no duplicate SIGTERM/SIGKILL), kills the child, removes any temp prompt
  file immediately, and records `cancelled`. Statuses: `ok`, `failed`, `timeout`, `cancelled`.
- **Overlap**: if the same loop already has an active child, the due tick is recorded as
  `skipped` (`skippedReason: "previous-run-active"`), consumes a history slot, does not increment
  `iterationsRun`, and does not spawn. Different loops may run simultaneously.
- **Reporting** on completion:
  - `pi.appendEntry("loop.run", record)`
  - `pi.sendMessage({ customType: "loop.result", content, display: true, details: record },
    { deliverAs: "followUp", triggerTurn: false })` — keeps the message visible in the transcript
    and in LLM context at the next turn boundary without starting or interrupting a turn.
  - `ctx.ui.notify(shortNotice, status === "ok" ? "info" : "warning")` when the UI is available.
  - Failed runs whose stderr matches `Model "..." not found` add a hint about `--extensions`
    only when the loop uses an explicit extension list; ambient-mode failures show no explicit
    extension hint.
- **Bounds**: after the final run is reported, the loop auto-stops if `iterationsRun >=
  maxIterations` or the next scheduled slot lies beyond `stopAt`. Auto-stop removes the loop,
  persists the store, updates the widget, appends `pi.appendEntry("loop.stopped", { id, reason,
  iterationsRun, stoppedAt })`, sends a visible stop notice, and notifies the UI. An in-flight run
  finishes before the stop notice is delivered.

## Scheduler

- One session-scoped 1-second `setInterval` is started on `session_start` (when restored loops
  exist) or on the first loop creation; it is cleared on `session_shutdown` and when zero loops
  remain. No timers are started in the extension factory.
- A loop is due when `now >= nextFireAt`. On fire, `nextFireAt` advances drift-free from the
  planned slot: `k = floor((now - nextFireAt) / intervalMs) + 1`, `nextFireAt += k * intervalMs`.
- **No catch-up burst**: on restore, overdue loops roll forward to the next future slot; at most
  one fire happens per tick.
- **Bounds check order** per tick: if `stopAt` is set and either `nextFireAt > stopAt` or `stopAt`
  expired beyond the 60 s jitter grace (`stopAt` grace: `STOP_AT_GRACE_MS = 60_000`), stop
  (`iterations` first, then `stop-at`) — deferred while a run is active; otherwise if due →
  advance `nextFireAt` drift-free, then skip on overlap or launch. A due slot at or before
  `stopAt` is processed before the stop while within grace; an iteration limit stops once
  `iterationsRun >= maxIterations`.
- **Inclusive stop boundary**: the stop time is inclusive of a scheduled slot exactly at `stopAt`. If
  02:00 is the **first scheduled fire** (not the creation time), a 30m interval and a 02:15 stop
  fires once at 02:00 and then stops instead of firing at 02:30; a `1m` interval with
  `--stop-after 1m` also fires once at its only slot and stops (whether the tick lands exactly on
  the boundary or a few ms late). Creating a 30m loop at 02:00 gives a first fire at 02:30, and a
  02:15 stop is rejected at creation because it is before the first scheduled fire. A slot long
  past an expired stop (e.g. 02:00 slot at 02:20 with stop 02:15, or after a 24h clock jump) does
  not fire: the loop stops instead. Manual `/loop run` uses a zero grace and refuses strictly once
  `stopAt` has passed.
- Clock jumps backwards leave `nextFireAt` alone (the loop waits); huge forward jumps roll forward
  without multiple fires.
- While loops exist in TUI mode the widget is re-set each tick so the countdown animates.
  Non-TUI modes receive a `string[]` widget rendered at the default width and only when the text
  changes.
- The owner session heartbeats its project lease on every tick; if another live session has taken
  over the lease, the old owner switches to read-only, cancels its in-flight runs, and warns.
  A former owner checks current ownership before every store mutation/completion/flush; a lapsed
  lease is re-acquired explicitly and the authoritative store is reloaded (in-memory only) before
  scheduling or writing. Read-only sessions refresh listings from disk without mutating the
  store and reacquire a free/stale lease on mutation.
- `session_shutdown` is async: it sets a disposed flag, clears the interval, aborts current child
  runs, flushes a dirty store, releases the project lease, clears the widget, and awaits pending
  run cleanup (SIGTERM → SIGKILL escalation and temp prompt removal) with a bounded wait.
  Completion callbacks after shutdown skip reporting and persisting. The latest
  `ExtensionContext` is captured from `session_start`, every command, and every tool call; run
  completions are bound to the run handle that launched them, so a delayed completion from a
  cancelled child cannot mutate a replacement loop with the same id.

## Widget

`ctx.ui.setWidget("loop", ...)` renders above the editor (default placement). In TUI mode it is a
component factory; other modes get `string[]` at the default width (80, clamped 1..80). It is
cleared with `setWidget("loop", undefined)` when no loops exist.

```text
┌─ loops ───────────────────────────────────────────────────────────────────────┐
│ 2 loops · 1 running                                                           │
│ #pr-check every 30m · next 28:14 · last ok                                    │
│ #nightly every 1d · running 1:42 · last failed                                │
└───────────────────────────────────────────────────────────────────────────────┘
```

- Summary line: `<N> loop(s) · <running> running`.
- One line per loop: `#id every <interval> · next <M:SS|H:MM>` (or `running <elapsed>`) `· last
  <status>` (or `last —` when no runs yet).
- Height is bounded at 3 loop lines plus `+N more`. All content is sanitized (ANSI/control
  stripped, truncation with `…`) and fitted to the exact box width.

## Persistence schema

`<cwd>/.pi/loops.json` — project config directory (`CONFIG_DIR_NAME`), schema version 1:

```json
{
  "version": 1,
  "loops": [
    {
      "id": "pr-check",
      "prompt": "Check the status of all open PRs for this repository",
      "intervalMs": 1800000,
      "model": "provider-a/model-b",
      "thinking": "high",
      "extensions": ["npm:some-provider-extension"],
      "cwd": "/path/to/project",
      "createdAt": 1798800000000,
      "nextFireAt": 1798801800000,
      "iterationsRun": 3,
      "maxIterations": 10,
      "stopAt": 1798833600000,
      "history": [
        {
          "runId": "loop-pr-check-1798801800000",
          "startedAt": 1798801800000,
          "endedAt": 1798801842000,
          "durationMs": 42000,
          "status": "ok",
          "exitCode": 0,
          "error": null,
          "output": "5 open PRs; 2 failing checks: #12, #19"
        }
      ]
    }
  ]
}
```

- Model and thinking level are captured at creation; changing the session model later does not
  retarget stored loops (stop and recreate).
- `history` is newest-first and capped at 5 records. `RunRecord.status` is one of
  `ok|failed|timeout|skipped|cancelled`; `skipped` records carry
  `skippedReason: "previous-run-active"`.
- Runtime-only state (`activeRuns`, timer handles, widget snapshot) is never persisted.
- Reads and writes are trust-gated (`ctx.isProjectTrusted()`): untrusted projects stay in memory
  for the session and creation warns that the loop will not persist.
- **User-level authorization**: because Pi's trust manager does not treat `.pi/loops.json` as
  trust-requiring, persisted loops are restored only when the resolved project cwd is in the
  user-level authorization record `<agentDir>/pi-loop-trusted.json` (`getAgentDir()`; never in the
  repo). On `session_start` with saved loops from an unauthorized project, a UI session asks the
  user to confirm (showing count and loop ids) and authorizes on yes; a non-UI session refuses to
  restore and warns. Creating a loop in a trusted project records authorization. Authorization
  updates are serialized with a lock directory and merge concurrent updates so approvals for other
  projects are never lost. A `cwd` stored in the file is never accepted: restored loops are
  sanitized to the current project cwd.
- **Ownership lease**: one session at a time owns a project's loop store via
  `<agentDir>/pi-loop-leases/<hash-of-canonical-cwd>.json` (owner id + heartbeat timestamp, stale
  after ~15 s, released on shutdown). Acquisition is atomic: exclusive create for a free lease,
  and stale takeover coordinates through an atomic rename-to-quarantine followed by an exclusive
  create; project identity is the resolved path, lowercased on Windows. Renew heartbeats only an
  existing live lease owned by the caller (never creates/takes over). Non-owner sessions restore
  loops read-only (list/history refresh from disk) and mutating commands/tools are refused with a
  warning unless they successfully reacquire a free/stale lease and reload the store.
- Writes are atomic: `mkdirSync` recursively, write `loops.json.tmp-<pid>-<ts>`, then
  `renameSync` over `loops.json` in the same directory. Writes happen on create, stop, clear, fire
  schedule advance, skip tick, run completion, and auto-stop. Durable bounds are secured before
  launching: the advanced `nextFireAt` and incremented `iterationsRun` are persisted before a
  child spawns; if that write fails, the prospective change is reverted, the launch is skipped,
  and while the store remains dirty/unhealthy no further launches occur. A failed write surfaces
  one deduplicated warning, marks the store dirty, and is retried on later ticks and on shutdown;
  dirty/warning/blocked lifecycle state resets at every `session_start`.
- Store reads report an explicit status: `missing`, `ok`, `corrupt-backed-up`, `corrupt-unbacked`,
  `unreadable` (or `untrusted`). Creation and writes are blocked for `unreadable`,
  `corrupt-unbacked`, and declined/refused authorization so originals cannot be overwritten, and
  declined/refused sessions do not auto-authorize on creation. Only the owner may recover a
  corrupt store (backup + reset); read-only sessions never backup/reset it.
- A corrupt or invalid file is copied to `loops.json.bak-<timestamp>` first and reset to
  `{"version": 1, "loops": []}` only when that backup succeeds; if the backup fails the original
  is left untouched. Unreadable files (other than ENOENT) warn and are left untouched instead of
  being overwritten. Startup never crashes. Backup (`loops.json.bak-*`) and temp
  (`loops.json.tmp-*`) siblings are gitignored.

## Limits and out of scope

- No daemon: loops do not fire while Pi is closed, and missed fires are skipped (no catch-up).
- Fresh `--no-session` per fire: runs do not share conversation state across iterations.
- No dynamic interval editing, pause/resume, UI configure menu, calendar/timezone schedules
  beyond a single absolute `stopAt`, left sidebar (Pi has none), or automatic
  provider→extension mapping.
- No dependency on other extensions or external agent tooling: imports are limited to the Pi host
  packages, `typebox` and Node built-ins.
