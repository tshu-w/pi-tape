# Session log search and view

Session log search lets the model find prior messages, tool steps, and compactions across the current branch, session tree, working directory, or all sessions, and inspect an exact entry or its surrounding turns while keeping entries still in active context out of redundant search hits.

## Sub-features

- `search-active-exclusion` omits entries currently in active context on the current session until compacted out.
- `search-scopes` finds matches across `cwd` and `all` sessions with `sessionFile` headers, and finds abandoned-branch entries under `tree`.
- `search-query-syntax` supports space-separated AND and `|` OR queries plus `kinds` and pagination (`limit`, `offset`).
- `view-entry-and-around` displays an entry's full text and nearby conversational turns (`around`) using `entryId` and `sessionFile`.
- `view-unmanaged-reject` rejects session-shaped JSONL files outside managed session directories.

## How to get to it (user POV)

- Ask the agent to recall earlier conversation details or another session's facts, prompting a `tape(action='search', ...)` tool call.
- Ask the agent to open a specific historical entry or nearby turns, prompting a `tape(action='view', entryId=..., sessionFile=..., around=...)` tool call.

## Driving it with verify-tape.mjs

Preconditions:

- Fresh run launched with `HELPER=.pi/skills/verify-pi-tape/scripts/verify-tape.mjs; $HELPER launch --run-id search-1` and `doctor` reports `"ok": true`.
- `RUN=/tmp/pi-tape-verify-run-search-1` and `ACTIVE` / `ARCHIVED` set from `$RUN/run.json` (`sessions.activeFile`, `sessions.archivedFile`).

- **Verify active-context exclusion.** Search the current branch for a marker still in context (`alpha-marker-101`). Run `$HELPER rpc --run-dir "$RUN" --session "$ACTIVE" --prompt '[TOOL:tape:{"action":"search","query":"alpha-marker-101","scope":"branch"}]' --capture search-active-excluded.json`. Tool result text is `No matching entries.` even though `act-u1` is in `activeFile`.
- **Search same-cwd archived session.** Run `$HELPER rpc --run-dir "$RUN" --session "$ACTIVE" --prompt '[TOOL:tape:{"action":"search","query":"staging-alpha 9443","scope":"cwd"}]' --capture search-cwd.json`. Tool result returns `arch-u1` and `arch-a1` newest first, each with a `sessionFile:` line pointing to `2026-12-01_archived.jsonl`.
- **Search across all projects with OR query.** Run `$HELPER rpc --run-dir "$RUN" --session "$ACTIVE" --prompt '[TOOL:tape:{"action":"search","query":"nebula-quota-42 | canary-token-77","scope":"all"}]' --capture search-all-or.json`. Tool result includes `other-u1`/`other-a1` (from `2026-12-02_other.jsonl`) and `arch-a1`.
- **View exact entry and surrounding turns.** Run `$HELPER rpc --run-dir "$RUN" --session "$ACTIVE" --prompt "[TOOL:tape:{\"action\":\"view\",\"entryId\":\"arch-a1\",\"sessionFile\":\"$ARCHIVED\",\"around\":1}]" --capture view-around.json`. Tool result lists `arch-u1`, `arch-a1`, and `arch-u2` oldest first without `tape` tool entries.
- **Reject unmanaged external JSONL.** Create `$RUN/outside.jsonl` containing a session header and message, then run `$HELPER rpc --run-dir "$RUN" --session "$ACTIVE" --prompt "[TOOL:tape:{\"action\":\"view\",\"entryId\":\"x1\",\"sessionFile\":\"$RUN/outside.jsonl\"}]" --capture view-unmanaged.json`. Tool execution ends with `isError: true` and an error stating `sessionFile` must be within configured session directories.
- **Proof.** Run `$HELPER inspect --run-dir "$RUN" --requests` and verify the captured JSON files in `evidenceDir` contain both the `tape` tool calls in `llmRequests` and exact `toolExecutions` outputs.

## Gotchas

- `scope: "branch"` hides every entry still inside the current context window; compact or rewind first before expecting current-session messages to appear in `branch` search.
- `pi-tape` intentionally excludes its own `tape` tool calls and results from search and `around` listings.
- `sessionFile` printed by cross-session search may use `~/` relative to the run's isolated `HOME`; `tape(action='view')` accepts both absolute and `~/`-prefixed paths within managed session dirs.
