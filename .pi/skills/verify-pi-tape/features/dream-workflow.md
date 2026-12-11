# Background Dream workflow

Dream periodically reviews unreviewed session entries in an unattended background `pi -p` process, consolidates facts into `<agent-dir>/tape/memory/` with pre-edit backups, blocks edits outside memory and disallowed tools, writes a Markdown report, advances per-session cursors, and displays a one-line notice once when an interactive session next starts or settles idle.

## Sub-features

- `dream-tui-trigger` starts a detached `pi -p` Dream run on interactive TUI startup when `dream.enabled` is true and both `minHours` and `minMessages` are met.
- `dream-input-and-prompt` injects `extensions/dream.md` into the `dream` system prompt section and replaces `"Run the tape dream now."` with `# Dream input` from unread sessions.
- `dream-tool-and-path-guards` blocks `tape(action='compact')`, non-allowlisted tools, and writes/edits outside `<agent-dir>/tape/memory/`.
- `dream-backup-report-cursors` backs up original memory files before editing, saves `<run-id>.md` report, advances `state.json` `cursors` + `lastSuccess`, and releases `lock`.
- `dream-tui-notice` appends one `tape-dream` custom entry (`Dream: <n> file changed · <n> suggestion · report: ...`) on the next interactive TUI startup and marks `noticed: true`.

## How to get to it (user POV)

- Enable `"pi-tape": { "dream": { "enabled": true, "minHours": ..., "minMessages": ..., "model": "..." } }` in `<agent-dir>/settings.json`.
- Open an interactive Pi TUI session after enough user messages accumulate so `session_start` (or `agent_settled`) triggers Dream in the background.
- Return to an interactive Pi TUI session after Dream finishes to see the one-line Dream notice and inspect the report in `<agent-dir>/tape/dream/`.

## Driving it with verify-tape.mjs

Preconditions:

- Fresh run launched with `HELPER=.pi/skills/verify-pi-tape/scripts/verify-tape.mjs; $HELPER launch --run-id dream-1 --dream` and `doctor` reports `"ok": true`.
- `RUN=/tmp/pi-tape-verify-run-dream-1` and `ACTIVE` set from `$RUN/run.json` (`sessions.activeFile`).
- Seeded sessions contain >=2 user messages (`archivedFile`, `otherFile`, `activeFile`) newer than `now - minHours` (or adjusted via `dream --min-hours`).

- **Trigger real Dream run from interactive TUI and wait for completion.** Run `$HELPER dream --run-dir "$RUN" --session "$ACTIVE" --min-hours 24 --min-messages 2 --trigger --notice --capture dream-e2e.json`. `triggerTui.matched` is `true`, `state.lastRun.finishedAt` is populated without `error`, `lockExists` is `false`, and `state.cursors` records reviewed session IDs.
- **Verify backup, updated memory, and report on disk.** Inspect `dream-e2e.json` and run `$HELPER inspect --run-dir "$RUN" --memory --dream`. `backupFiles` contains `MEMORY.md` with pre-edit content in `$RUN/agent/tape/dream/<id>/MEMORY.md`, `memoryIndex` contains `- Dream consolidated note (evidence: ...)`, and `report` has both `## Changes` and `## Suggestions`.
- **Verify Dream guard blocked compact and outside-memory write.** Check `outsideBlockedExists` is `false` in `dream-e2e.json` and inspect `$HELPER inspect --run-dir "$RUN" --requests`: the Dream request's system prompt contains `Memory maintenance, run unattended`, its user message starts with `# Dream input`, and its follow-up tool results contain `A dream run cannot compact the context.` and `A dream run may only edit files in`.
- **Verify one-shot TUI notice.** Check `noticeTui.matched` is `true`, `state.lastRun.noticed` is `true`, and `dreamNoticeEntries` contains one `tape-dream` entry whose `data.text` matches `Dream: 1 file changed · 1 suggestion · report: .../tape/dream/<id>.md`. Running `$HELPER dream --run-dir "$RUN" --session "$ACTIVE" --notice` a second time does not append a duplicate `tape-dream` entry.

## Gotchas

- Dream never triggers in `--mode rpc` or `-p` (`maybeStartDream` requires `mode === "tui"` and `PI_TAPE_DREAM` unset); `verify-tape.mjs dream` uses `/usr/bin/script` to give real `pi` a PTY.
- On first look with no cursors, Dream scans entries newer than `now - minHours`; passing `--min-hours 24` ensures seeded sessions written with timestamps 1–2 hours ago fall inside the review window (using `--min-hours 0.001` excludes entries older than 3.6 seconds!).
- `dream.ts` spawns the detached child with `process.execPath` and `process.argv[1]` without `-e`; the repo extension must be registered in `<agent-dir>/settings.json` (`extensions`), which `launch` configures automatically.
