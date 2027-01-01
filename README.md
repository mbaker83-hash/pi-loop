# pi-loop

A [pi](https://github.com/earendil-works/pi-coding-agent) extension: `/loop` — recurring scheduled
prompts that run in background headless Pi sessions and report their results back into your
session.

```text
/loop add 30m --name pr-check Check the status of all open PRs for this repository
```

- Each fire spawns an isolated background child (`pi --print --no-session --model <provider/id>`)
  with the loop's prompt. The parent chat is never blocked, and different loops run concurrently.
- A boxed `loops` widget above the editor shows active loops, live countdowns, running elapsed
  time and the last outcome. (Pi has no left sidebar, so the widget sits above the editor.)
- Results are appended to per-loop history (last 5 runs), written to a `loop.run` session entry,
  injected as a visible `loop.result` message at the next turn boundary, and surfaced with a UI
  notification. They never interrupt or start a turn.
- Loops can be bounded by an iteration count (`--iterations N`) or a stop time (`--stop-at`,
  `--stop-after`); hitting a bound stops the loop automatically with a notice.
- Four agent tools (`loop_create`, `loop_list`, `loop_cancel`, `loop_history`) let the model set up
  and inspect loops from natural language.

See [`extensions/loop/README.md`](extensions/loop/README.md) for the full command, tool, widget,
scheduler and persistence reference.

## Commands

| Input                                         | Effect                                                      |
| --------------------------------------------- | ----------------------------------------------------------- |
| `/loop` or `/loop list`                       | Show active loops with countdown, model and last status.    |
| `/loop add <interval> [flags] <prompt>`       | Create a loop (interval: integer + `s/m/h/d/w`, min 60s).    |
| `/loop stop <id>`                             | Remove a loop (aliases: `cancel`, `remove`).                |
| `/loop run <id>`                              | Fire a loop immediately (same overlap rule).                |
| `/loop history [id]`                          | Show the last 5 runs per loop.                              |
| `/loop clear`                                 | Remove all loops (confirms in the UI).                      |
| `/loop help`                                  | Usage text.                                                 |

Flags for `add` (before the prompt): `--name <name>`, `--model <provider/id>`,
`--thinking <level>`, `--extensions <csv>`, `--iterations <N>`, `--stop-at <when>`,
`--stop-after <duration>`.

## Background runs and provider extensions

By default the background child loads **ambient extensions** (it is spawned without
`--no-extensions`), so any model provider configured in your Pi session resolves exactly as it
does in the parent. Recursion is prevented by `PI_LOOP_CHILD=1`, not by disabling extensions.

Passing `--extensions <csv>` switches that loop to an isolated extension list: the child runs with
`--no-extensions` plus one `-e <entry>` per item. The extension that provides the chosen model's
provider must be in that list, otherwise the run fails with the child's `Model "..." not found`
stderr; the extension surfaces that failure with a hint to add the provider extension.

## Bounds

- `--iterations N` / `--max-iterations N`: stop after the Nth launched run (skipped overlap ticks
  do not count).
- `--stop-at <when>`: ISO-8601 datetime (`2027-01-02T14:15`), local `HH:MM` (today if still in the
  future, else tomorrow), or relative (`+24h`, `24h`).
- `--stop-after <duration>`: shorthand for a relative stop time (`24h`, `30m`).
- The stop time must be in the future and at or after the first scheduled fire. The boundary is
  inclusive: a loop fires for every due slot at or before the stop time, so a slot exactly at
  `stopAt` (for example a `1m` interval with `--stop-after 1m`) fires once and then stops. A stop
  boundary between slots stops the loop at the nearest scheduled tick instead of firing again.
  Late ticks are bounded: a slot at/before `stopAt` may still fire within a 60 s jitter grace after
  `stopAt`, but once `stopAt` is expired beyond that grace (for example after a long suspension or
  clock jump) the loop stops without firing. Manual `/loop run` refuses strictly once `stopAt` has
  passed.

## Persistence, trust and concurrent sessions

Loops live in `<cwd>/.pi/loops.json` (Pi's config directory, schema version 1), written atomically
(temp file + rename) and read on `session_start`. In an **untrusted project** loops work
in-memory for the session only and are never read from or written to the project file.

Pi's trust manager does not treat `.pi/loops.json` as trust-requiring, so pi-loop keeps its own
user-level authorization record in the Pi agent directory (`getAgentDir()/pi-loop-trusted.json`,
keyed by resolved project cwd — never inside the repo). Persisted loops are restored only when
the project is trusted by Pi and the project cwd is authorized in that record. On `session_start`
with saved loops from an unauthorized project, a UI session asks for confirmation (showing the
saved loop ids) and records authorization on yes; a non-UI session refuses to restore and warns.
Authorization is also recorded when a loop is created in a trusted project. Restored loops always
run with the current project cwd; a `cwd` stored in the file is never accepted.

Only one Pi session owns a project's loops at a time. The lease lives in the agent directory and
is keyed by a canonical project path (resolved, lowercased on Windows). Acquisition is atomic:
exclusive create for a free lease, and a stale lease (~15 s without heartbeat) is taken over by
an atomic rename-to-quarantine followed by exclusive create, so simultaneous racers cannot both
win. The owner heartbeats on each scheduler tick and releases the lease on shutdown. A former
owner checks current ownership before every store write, completion, flush and auto-stop and is
demoted to read-only when the lease is lost; when it explicitly re-acquires a lapsed/free lease it
reloads the authoritative store from disk before scheduling or writing. Read-only sessions
refresh their listing from disk without mutating it and can take over a free/stale lease on
mutation (reloading the current store first); while owned by another session, mutating commands
and tools are refused with a warning.

Store state is explicit. A safely missing store or a successfully backed-up corrupt store (reset
with backup) allows creation; an unreadable store, a corrupt store whose backup/reset failed, and
a store whose authorization was declined or refused (UI or non-UI) are blocked so creation and
writes cannot overwrite the original until resolved. Declined/refused sessions never
auto-authorize on creation. Durable bounds are secured before launching: the advanced
`nextFireAt` and incremented `iterationsRun` are persisted before a child is spawned. If that
write fails (or the store stays dirty/unhealthy), the prospective change is reverted, the launch
is skipped, and further launches stay blocked until the store is healthy again — so a bounded
loop cannot run twice after an outage and restart. If a store write fails (create, stop, clear,
tick or auto-stop), a warning is shown once, the state is kept dirty, and the write is retried on
later ticks and on shutdown; dirty/warning/blocked lifecycle state resets at every
`session_start`. A corrupt or invalid file is backed up to a timestamped `.bak-*` sibling before
being reset; if the backup cannot be written the original is left untouched (the same holds for
unreadable files, and read-only sessions never backup/reset). Backup and temp siblings are
gitignored.

Pi is not a daemon: loops do not fire while Pi is closed. Overdue loops are rolled forward to the
next future slot on restore — there is no catch-up burst.

## Install (release pending — not yet published)

> **Unreleased:** `@mbaker83/pi-loop` has not been published to npm and no release tag exists yet.
> The npm/git install commands below are the intended paths once a release is cut; they have not
> been verified.

Try from a checkout now:

```bash
pi -e ./extensions/loop/index.ts
```

Once published (pending):

```bash
pi install npm:@mbaker83/pi-loop
pi install git:github.com/mbaker83-hash/pi-loop@v0.1.0   # tag pending
```

## Development

```bash
npm install
npm run check    # typecheck + npm test + biome
```

Contributions: fork, branch, PR. **Planned before publication (pending):** `main` branch
protection with a required `check` CI status and CODEOWNERS review, and no direct pushes. These
rules are not yet configured on the current repository.

## License

MIT — see [LICENSE](LICENSE).
