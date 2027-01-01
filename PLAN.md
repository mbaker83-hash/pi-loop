# pi-loop — Implementation Plan

`@mbaker83/pi-loop`: a self-contained Pi extension providing recurring scheduled prompts ("loops").
A loop fires on an interval and runs its prompt in an isolated background headless Pi session; the
outcome is reported back into the user's session, shown in a status widget, and kept in per-loop
history.

## 1. Overview and architecture

- **Loop model**: a loop is `{ id, prompt, intervalMs, model, thinking?, extensions?, cwd, createdAt, nextFireAt, iterationsRun, maxIterations?, stopAt?, history[] }`. Multiple loops run concurrently. A loop can be bounded by an iteration count, a stop time, or both; when a bound is reached it auto-stops and notifies the user.
- **Scheduler owns the timer in the parent Pi extension process.** A session-scoped 1-second `setInterval` checks which loops are due by wall clock, advances schedule state, and repaints the widget countdown. No timers are ever started in the extension factory (`extensions.md` "Long-lived resources and shutdown").
- **Each fire spawns a background child**: a headless `pi --print` run with the loop's prompt, the captured model (`provider/id`), optional thinking level, and either ambient extensions (provider access works out of the box) or an explicit isolated extension list. The parent chat is never blocked.
- **Overlap**: if the same loop already has a child running, the fire is *skipped* and recorded; different loops may run at the same time.
- **Reporting**: on completion the parent writes a `loop.run` session entry, appends a `RunRecord` to the loop's history (last 5), updates the widget, and injects a visible result message into the session via `pi.sendMessage(..., { deliverAs: "followUp", triggerTurn: false })` (no interruption, no wake; joins LLM context at the next turn boundary) plus a `ctx.ui.notify()` when UI is available.
- **No pi-subagents dependency.** Only host-provided imports (`@earendil-works/pi-coding-agent`, `@earendil-works/pi-tui`, `typebox`) and Node built-ins (`node:child_process`, `node:fs`, `node:path`, `node:os`). Never import `pi-subagents` or call the `subagent` tool.
- **Recursion guard**: the child inherits `PI_LOOP_CHILD=1`; the extension factory returns immediately when that env var is set, so the child loads the extension (ambient mode) but never registers commands/tools/timers.
- **Persistence**: loops and their last 5 run records live in `<cwd>/.pi/loops.json` (`CONFIG_DIR_NAME`), trust-gated and written atomically; restored on `session_start`. Loops do not fire while Pi is closed (no daemon).
- **Interface**: `/loop` slash command (add/list/stop/history/run/clear + completions) and four agent tools (`loop_create`, `loop_list`, `loop_cancel`, `loop_history`) so the agent can set up a loop from natural language. A boxed widget above the editor displays active loops and live countdowns (Pi has no left sidebar; noted in README).

### Provider extensions in the background child

Pi gains model providers through extensions. Observed: a headless
`pi --print --model provider-a/model-b ...` run works when ambient extensions load, but adding
`--no-extensions` makes model resolution fail ("Model not found") when the model is provided by an
extension. Therefore:

- **Default mode — ambient**: child is spawned **without** `--no-extensions`, so all ambient
  extensions load and any provider the user has configured resolves exactly as in the parent.
  Recursion into pi-loop is prevented by `PI_LOOP_CHILD=1`, not by `--no-extensions`.
- **Optional mode — explicit per-loop `extensions` list**: at loop creation the user/agent may pass
  `--extensions <csv>` (command) / `extensions: string[]` (tool), e.g.
  `--extensions npm:provider-extension,./.pi/extensions/myloop-tools.ts`. When non-empty, the child
  is spawned with `--no-extensions` plus one `-e <entry>` per item (Pi CLI accepts file paths,
  directories, `npm:` and `git:` specs). The entries are stored with the loop so fires are
  reproducible. **Caveat documented in README/help**: the extension that provides the chosen model's
  provider must be in the list, otherwise the run fails with the child's "Model not found" stderr;
  the failure is surfaced in the run record and notice with a hint to add the provider extension.
- **Creation hint**: when the model is defaulted from the session and explicit extensions are given,
  `/loop add` reminds the user to include the session model's provider extension if it comes from
  one. No automatic provider-to-extension mapping is attempted (Pi exposes no authoritative
  model→extension registry to extensions).

## 2. File and module layout

```
pi-loop/
├── extensions/loop/
│   ├── index.ts        Extension factory: env guard, registrations, wiring, event handlers,
│   │                   scheduler driver, widget controller, shutdown cleanup
│   ├── state.ts        Loop/RunRecord types; in-memory CRUD; history retention (max 5);
│   │                   active-run bookkeeping; pure helpers (no I/O, no timers)
│   ├── store.ts        loops.json: path via CONFIG_DIR_NAME, trust gate, read/parse/validate,
│   │                   corrupt-file handling, atomic write (tmp + rename)
│   ├── trust.ts        user-level project authorization record under the Pi agent directory
│   ├── lease.ts        per-project ownership lease (heartbeats, stale takeover, release)
│   ├── parse.ts        Interval parser; /loop command grammar parser; id generation/validation
│   ├── scheduler.ts    Pure time math: dueLoops, nextFireAt, missed-fire restore policy
│   ├── runner.ts       resolvePiCommand, buildChildInvocation, runLoopPrompt (spawn, capture,
│   │                   timeout, kill, classify)
│   ├── widget.ts       Pure widgetLines(state, width) box renderer + countdown formatting
│   ├── messages.ts     Result notice text, /loop list/history formatting, help text
│   ├── README.md       Extension reference (commands, tools, widget, config, schema)
│   └── test/
│       ├── parse.test.ts      state.test.ts      store.test.ts
│       ├── scheduler.test.ts  runner.test.ts     widget.test.ts
│       ├── messages.test.ts   registration.test.ts
│       ├── child-guard.test.ts      no-subagent-dependency.test.ts
│       └── stub-cli.test.ts         (real spawn through a fake Pi CLI)
├── package.json  tsconfig.json  biome.json  .gitignore  LICENSE  README.md  CHANGELOG.md
└── .github/CODEOWNERS  .github/workflows/ci.yml
```

**Test seams**
- `runLoopPrompt(loop, deps)` takes `{ now, spawn, timeoutMs, maxStdoutBytes, maxStderrBytes, killGraceMs, signal }`; `spawn` defaults to `node:child_process.spawn` and tests pass a fake returning an EventEmitter with `stdout`/`stderr`/`kill`.
- `scheduler.ts` is pure functions over `(loops, now)`; the driver in `index.ts` owns the interval.
- `store.ts` functions take an explicit path/trusted flag; tests use `mkdtemp`.
- `widget.ts` and `messages.ts` are pure string builders.
- `resolvePiCommand(env, packageDir, isFile)` takes injectable `isFile` to test precedence.
- `index.ts` is tested by calling the factory with a fake `pi` recording `registerCommand`/`registerTool`/`on` calls; env guard tested by setting `PI_LOOP_CHILD=1`.

## 3. Data model and persisted schema

`<cwd>/.pi/loops.json` (version 1):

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
      "extensions": ["npm:provider-extension"],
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

- **`LoopRecord`**: `id` (string, `[A-Za-z0-9][A-Za-z0-9_-]*`, ≤64 chars, unique), `prompt` (non-empty string), `intervalMs` (integer, ≥ 60 000), `model` (`provider/id`, **captured at creation** from `ctx.model.provider + "/" + ctx.model.id`; explicit `--model` overrides), `thinking?` (captured from `ctx.thinkingLevel` when defaulted; explicit flag overrides), `extensions?` (omitted/empty = ambient mode; non-empty = isolated `--no-extensions` + `-e` list), `cwd` (creation `ctx.cwd`, used as child cwd), `createdAt`, `nextFireAt` (epoch ms), `iterationsRun` (number of launched runs, 0 default; skipped ticks do not count), `maxIterations?` (integer ≥ 1), `stopAt?` (epoch ms), `history` (newest first, max 5).
  - *Decision (justified)*: model/thinking are captured at creation rather than resolved at fire time. This matches "by default it takes the session's model" at setup, makes the model visible in `/loop list`, and lets the extension-loading decision (ambient vs explicit) be made when the loop is created. Changing the session model later does not silently retarget stored loops; stop + recreate (or a future edit command).
- **`RunRecord`**: `runId` (`loop-<id>-<startedAt>`), `startedAt`, `endedAt`, `durationMs`, `status` (`ok | failed | timeout | skipped | cancelled`), `exitCode` (`number | null`), `error` (`string | null`), `output` (excerpt clipped to **500 chars** for persistence/widget, ANSI stripped), optional `skippedReason: "previous-run-active"`.
- **Runtime-only state** (not persisted): `activeRuns: Map<loopId, { runId, child, startedAt, timeoutHandle }>`, scheduler interval handle, widget snapshot.
- **History retention**: `appendRun(loop, record)` unshifts and slices to 5. Skipped ticks are recorded as `status: "skipped"` and consume a history slot (so repeated overlaps are visible).
- **Atomic write**: `mkdirSync(dir, {recursive:true})`; write `loops.json.tmp-<pid>-<ts>` then `renameSync` over `loops.json` (same directory). Write after every mutation (create, stop, run start? no, run completion, skip tick).
- **Corruption**: unparseable/invalid file → keep a `.bak` copy (timestamped), start with no loops, notify warning; never crash session startup.
- **Trust**: project `.pi/loops.json` is read and written only when `ctx.isProjectTrusted()`; in an untrusted project loops work in-memory for the session only, and creation warns that they will not persist.
- **Crash/reload**: `activeRuns` are not persisted. On restore, a run marked `running` never exists in the file, so nothing is orphaned; overdue `nextFireAt` is rolled forward (see §6).

## 4. Command grammar and tools

### `/loop` slash command

```
/loop                                  status: list loops (same as list)
/loop list                             list loops: id, interval, next fire countdown, model, extensions mode, last status
/loop add <interval> [flags] <prompt>  create a loop (flags include optional bounds)
/loop stop <id>                        remove a loop (alias: cancel, remove)
/loop run <id>                         fire the loop now (manual; same runner + overlap rule)
/loop history [id]                     last 5 runs (for one loop, or all loops grouped by id)
/loop clear                            remove all loops (confirm in UI)
/loop help                             usage text
```

- Flags for `add` (any order before the prompt; prompt text after flags is taken verbatim):
  - `--name <name>` → loop id slug if id not derived from name; id generation: slug of `name` if given (lowercase, `[a-z0-9-]`, ≤32 chars), else `loop-<n>` (next free integer). Duplicate ids rejected.
  - `--model <provider/id>` → default `ctx.model.provider/ctx.model.id`.
  - `--thinking <level>` → `off|minimal|low|medium|high|xhigh|max`; default `ctx.thinkingLevel`.
  - `--extensions <csv>` → comma-separated `-e` entries; default ambient (no flag).
  - `--iterations <N>` (alias `--max-iterations`) → integer ≥ 1; the loop stops automatically after the Nth launched run.
  - `--stop-at <when>` → stop boundary: absolute ISO-8601 (`2027-01-02T14:15`), local `HH:MM` (today if still in the future, else tomorrow), or relative (`+24h`, `24h`).
  - `--stop-after <duration>` → shorthand for relative `stopAt = now + duration` (e.g. `24h`).
  - `stopAt` must be in the future and at or after the first scheduled fire; otherwise creation is refused with a clear message.
  - Bound semantics: fires happen only while `nextFireAt <= stopAt`. With a 2:00 start, 30m interval and stopAt 2:15, the 2:00 fire runs and the loop stops instead of firing at 2:30 ("stop at the nearest scheduled tick").
- Interval grammar (`parseInterval`): integer + unit `s|m|h|d|w` (also accept `min`, `hr`, `hours`? keep: single-letter units only, case-insensitive, optional spaces), e.g. `30m`, `2h`, `1d`. Minimum **60 s** (rejects `0`, negative, non-integer, unknown units, NaN). Reject > 365 days? no cap needed; parse into ms with overflow check.
- Completions: subcommands (`list`, `add`, `stop`, `run`, `history`, `clear`, `help`) and, for `stop`/`run`/`history`, current loop ids.

### Agent tools

- `loop_create({ interval, prompt, name?, model?, thinking?, extensions?, maxIterations?, stopAt? })` — creates a persisted loop; returns `{ id, intervalMs, model, thinking, extensions, nextFireAt, maxIterations, stopAt }`. `stopAt` accepts the same ISO/local-HH:MM/relative forms as the command. Description: "Create a recurring loop that runs a prompt on an interval in the background and reports the result back into this session. Use when the user asks to do something every N minutes/hours (e.g. 'every 30 minutes check open PRs')." Prompt guideline names the tool.
- `loop_list({})` — returns active loops with countdown, model, last outcome.
- `loop_cancel({ id })` — removes a loop; error if unknown id.
- `loop_history({ id?, limit? })` — returns the last ≤5 run records (default all loops, per-loop grouped).
- All four are registered active (no `defaultActive: false`); tools let the agent set up loops from natural language. Tool handlers reuse the same state/store/scheduler-seam helpers as the slash command (one `createLoopFromInput` path, no duplicate logic).

## 5. Background run contract

- **Pi CLI resolution** (`resolvePiCommand(env, packageDir, isFile)`):
  1. `env.PI_LOOP_PI_BINARY` if set (path or command name);
  2. else `node` (`process.execPath`) + `path.join(getPackageDir(), "dist", "bundle", "cli.js")` if that file exists (npm-installed Pi);
  3. else `process.execPath` directly with args (compiled-binary Pi host).
  Spawn with argv array, **no shell**, `windowsHide: true`, `detached: false`.
- **Child args** (`buildChildInvocation(loop)`):
  - ambient: `["--print", "--no-session", "--model", loop.model, ...(thinking ? ["--thinking", thinking] : []), "--", prompt]`
  - explicit extensions: same plus `--no-extensions` and `-e <entry>` for each entry before `--`.
  - env: `{ ...process.env, PI_LOOP_CHILD: "1" }`; cwd: `loop.cwd`.
  - Prompt delivery: positional arg after `--`. If prompt length > 16,000 chars, write it to an OS-temp file and pass `@<path>`, deleting the file after the run.
- **Run lifecycle** (`runLoopPrompt`):
  - capture stdout/stderr into buffers capped at 64 KiB each (keep first cap bytes + `…[truncated]` marker; do not fail on cap).
  - timeout default **15 minutes** (`PI_LOOP_RUN_TIMEOUT_MS` override or constant); on timeout `kill()` (SIGTERM), escalate to SIGKILL after 5s grace, record `status: "timeout"`.
  - classification: timeout kill → `timeout`; spawn error or exit code ≠ 0 → `failed` (error = stderr excerpt or spawn message); exit 0 → `ok`.
  - output excerpt: stdout trimmed, ANSI/control sequences stripped via pi-tui helpers, clipped to 500 chars for the record; empty stdout → `"(no output)"`.
  - abort/cancel: `AbortSignal` kills the child; shutdown kills all active children and records `cancelled` if the session is still alive to persist.
- **Overlap**: before launching, if `activeRuns.has(loop.id)` → append a `skipped` RunRecord (`skippedReason: "previous-run-active"`), persist, update widget, do not spawn.
- **Concurrency**: distinct loops may have children running simultaneously; in-memory map keyed by loop id.
- **Reporting** (on completion, parent session):
  - `pi.appendEntry("loop.run", record)` for durable bookkeeping (not LLM context).
  - `pi.sendMessage({ customType: "loop.result", content: formattedNotice, display: true, details: record }, { deliverAs: "followUp", triggerTurn: false })` — visible in transcript, enters LLM context at next turn boundary, never starts/interrupts a turn.
  - `ctx.ui.notify(shortNotice, status === "ok" ? "info" : "warning")` when `ctx.hasUI`.
  - session message text: `Loop "<id>" finished (<status>, <duration>s, model <model>) — <excerpt>`; for failures include stderr excerpt and hint about `--extensions` when stderr matches `Model "..." not found`.
  - update widget + persist history immediately.
  - **Bound reached**: after reporting the final run, auto-stop removes the loop, persists, updates the widget, appends `loop.stopped` (`{ id, reason: "iterations" | "stop-at", iterationsRun, stoppedAt }`) and posts a visible notice: `Loop "<id>" stopped after N run(s) — iteration limit reached` or `Loop "<id>" stopped — stop time <local> reached (last fire <time>).` If `stopAt` is already past with no run in flight at a tick, the loop stops then and notifies; an in-flight run finishes first, then the same stop notice is delivered.
- **Handlers with stale ctx**: store the latest `ExtensionContext` from `session_start`/each command/tool; after `session_shutdown` set a disposed flag and skip all reporting/persisting.

## 6. Scheduler semantics

- **Due check**: every 1000 ms (single interval, started on `session_start` or on first loop creation, cleared when no loops/session shutdown), for each loop with `now >= nextFireAt`: advance `nextFireAt` to the next **future** slot without completion drift:
  `k = floor((now - nextFireAt) / intervalMs) + 1; nextFireAt += k * intervalMs` (planned-time anchored, so 30m loops stay on the same phase).
- **No catch-up burst**: on restore, overdue fires are skipped and `nextFireAt` rolls forward to the next future slot (same formula). Documented: Pi is not a daemon; loops don't run while Pi is closed.
- **Bounds check order**: for each loop at each tick — (1) if `stopAt !== undefined && nextFireAt > stopAt`: if a run is in flight mark it stopping, else auto-stop + notify; (2) if due: advance `nextFireAt` drift-free; (3) if `maxIterations !== undefined && iterationsRun >= maxIterations`: no further fires (stopping); (4) if the loop has an active run → record `skipped`; else launch, increment `iterationsRun`, persist; (5) after the run completes, if `maxIterations` is reached or `stopAt` is past, auto-stop + notify.
- **Fire ordering**: due loop is advanced to its next slot first, then either skipped (overlap) or launched. Persist `nextFireAt` so reload timing is correct.
- **Auto-stop bookkeeping**: `iterationsRun` counts launched runs only (skipped overlap ticks do not count toward `maxIterations`, but do enter history). Restored loops keep their counters, so an iteration limit or stopAt survives restart.
- **Clock skew**: if `Date.now()` jumps backwards, nextFireAt far in future is left alone (loop waits); if a huge jump forward, roll forward without a burst. No manual clock adjustment.
- **Countdown repaint**: while loops exist and `ctx.mode === "tui"`, re-set the widget each scheduler tick (1 s) so the countdown animates; no widget/timer when zero loops. On non-TUI (`rpc`, `json`, `print`) use string-array widget at default width like pi-goal or skip component factory.
- **Shutdown**: `session_shutdown` clears the interval and kills active children (no dangling timers).

## 7. Widget and history output

- **Widget**: `ctx.ui.setWidget("loop", ...)` above editor (default placement). Box style copied from pi-goal (`widgetLines` pure function, width clamped 1..80, default 80, `fitLine` strips ANSI/control chars, truncates with `…`, pads to display width):

```text
┌─ loops ───────────────────────────────────────────────────────────────────────┐
│ 2 loops · 1 running                                                           │
│ #pr-check every 30m · next 28:14 · last ok 09:12                              │
│ #nightly every 1d · running 1:42 · last failed                                │
└───────────────────────────────────────────────────────────────────────────────┘
```

  - Top border label `loops`; summary line; one line per loop (cap 3 loop lines + `+N more` hint to keep height bounded, or show all up to 6); status text: running (elapsed), next countdown `M:SS` (H:MM above hour), last outcome (`ok`, `failed`, `skipped N×`? last status). Sanitized/fitted.
  - Removed when no loops.
- **`/loop history [id]` output** (plain text via notify / RPC response):
  - per loop group:
    ```text
    #pr-check — every 30m · last 5 runs
    1. 09:12 ok 42s — 5 open PRs; 2 failing checks: #12, #19
    2. 08:42 ok 39s — 5 open PRs; all checks green
    3. 08:12 skipped — previous run still active
    ```
  - excerpt clipped to ~120 display chars per row; full record accessible via tool `loop_history` returning JSON-ish formatted text.

## 8. Test plan

- `parse.test.ts`: intervals valid/invalid/minimum; command grammar (flags before prompt, prompt with flags-looking text, duplicates); id slug rules.
- `state.test.ts`: CRUD, unique ids, history cap 5, active-run bookkeeping, overlap decision helper, `iterationsRun` increment, auto-stop decisions for both bounds.
- `store.test.ts`: round-trip write/read, atomic write, corrupt file → backup + empty + warning, untrusted project no read/write.
- `scheduler.test.ts`: due detection, drift-free advance, missed-fire roll-forward, no burst, clock skew, stopAt boundary (2:00/30m/2:15 → one fire then stop), maxIterations boundary, both bounds combined.
- `runner.test.ts`: CLI resolution precedence (`PI_LOOP_PI_BINARY`, package cli.js, compiled binary), arg construction ambient vs explicit `--no-extensions -e`, env `PI_LOOP_CHILD=1` present, fake spawn: ok/failed/timeout/output cap/ANSI strip/kill escalation, long prompt temp-file path.
- `widget.test.ts`: box width/fitting/sanitization, countdown formatting, running state, overflow.
- `messages.test.ts`: list/history/result formatting incl. model-not-found hint and auto-stop notices (iteration and stop-at).
- `registration.test.ts`: factory registers `/loop`, four tools, events; `PI_LOOP_CHILD=1` factory registers nothing; tools reuse creation path.
- `no-subagent-dependency.test.ts`: source grep (extensions/loop/*.ts, excluding tests) contains no `pi-subagents` import and no `subagent` tool call; also provider-neutral README guard (no personal/provider-specific names in published docs, mirroring pi-goal's neutrality guard).
- `stub-cli.test.ts`: real `node:child_process.spawn` against a tiny fake CLI script (`PI_LOOP_PI_BINARY` pointed at a node script? use node script via temp wrapper; verify real spawn/capture/timeout paths without a model).
- Manual/E2E gate (not CI): in a live Pi TUI run `pi -e ./extensions/loop/index.ts` (or local package), `/loop add 1m ...`; verify widget countdown, background run with real model (ambient mode), result message in transcript, `/loop history`, overlap skip, `/loop stop`, restart restore from `.pi/loops.json`, explicit `--extensions npm:<provider-extension>` mode. Run `npm run check` (typecheck + tests + biome).

## 9. Milestones, repo/release, out of scope

- **M0 (done in this session)**: `PLAN.md`; create private GitHub repo `mbaker83-hash/pi-loop`; initial commit + push.
- **M1**: scaffold repo from pi-goal conventions — `package.json` (`@mbaker83/pi-loop`, 0.1.0, MIT, `pi-package` keyword, `files`, peerDeps), `tsconfig.json`, `biome.json`, `.gitignore`, LICENSE, README skeleton, CHANGELOG, `.github/workflows/ci.yml`, CODEOWNERS. Gate: `npm install` + `npm run check` on empty-ish tests.
- **M2**: pure modules (parse, state, store, scheduler, messages, widget) + unit tests. Gate: `node --test` green, `tsc -b`, biome.
- **M3**: runner + index wiring (factory, env guard, `/loop`, four tools, session_start/shutdown, scheduler driver, widget controller, reporting) + tests. Gate: full `npm run check`; `stub-cli` real spawn test.
- **M4**: E2E smoke in live Pi (manual acceptance above, including an iterations-bounded loop and a stopAt-bounded loop each auto-stopping with a notice), Tier C adversarial review capped ~30m, fix blocking findings, tag v0.1.0, CI green, push.
- **M5 (deferred until maintainer confirms after testing)**: flip repo visibility private → public in place (no recreate) before publishing; then apply pi-goal's branch protection on `main` (required status check `check`, 1 approving review, dismiss stale reviews, no deletions, no force pushes — GitHub Free rejects this on private repos), verify repo settings match pi-goal; `npm publish --access public` for `@mbaker83/pi-loop`, verify `pi install npm:@mbaker83/pi-loop` / `pi -e npm:@mbaker83/pi-loop`, update CHANGELOG/README install section.
- **Out of scope (by decision)**: running loops while Pi is closed (no daemon), catch-up of missed fires, per-loop persistent session continuity (`--no-session` per fire), dynamic interval editing, pause/resume, calendar/timezone schedules beyond a single absolute `stopAt`, UI configure menu, left sidebar (Pi layout has none), automatic provider→extension mapping, MCP tool exposure inside loop children beyond ambient extensions.

## 10. Risks, traps, and open questions

- **Ambient child loads all user extensions**: slower startup per fire and incidental side effects; recursion is guarded (`PI_LOOP_CHILD=1`). Explicit `--extensions` mode is the escape hatch but must name the provider extension (documented + failure hint).
- **`--no-extensions` breaks provider models** (measured here) — never use it unless an explicit extension list supplies providers.
- **Windows argv limit** for long prompts → temp `@file` fallback above 16k chars; argv arrays avoid shell quoting.
- **Timers keep Node event loop alive** — clear interval on shutdown; children killed on shutdown.
- **Trust**: untrusted projects stay in-memory.
- **Stale ctx after reload/session switch**: disposed flag + latest ctx capture.
- **Output safety**: strip ANSI/control chars before widget/history/session message.
- **Review tier**: behaviour + background process + persistence → Tier C adversarial review before publishing.
- **Open questions**:
  1. Missed fires while Pi is closed: plan skips and rolls forward. Catch-up-once could be added later if preferred.
  2. Fresh `--no-session` per fire vs per-loop continuing session (would let a loop compare against previous run): plan is fresh; revisit if useful.
  3. Ambient extensions default vs always-explicit extension list: plan defaults to ambient for out-of-the-box provider support, with optional explicit list per loop.
