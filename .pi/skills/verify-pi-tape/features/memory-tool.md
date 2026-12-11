# Memory tool and prompt injection

The `memory` tool lets the model list, read, write, and edit files under `<agent-dir>/tape/memory/`, while `MEMORY.md` is injected into the system prompt at session start, delivered as a context update after mid-session edits, promoted into the system prompt after compaction, and guarded against oversized writes, path traversal, and symlinks.

## Sub-features

- `memory-list-read` lists memory files with line/size/mtime metadata and reads file content with `offset`/`limit`.
- `memory-write-edit` creates new memory files and applies exact edits to existing files including `MEMORY.md`.
- `memory-prompt-lifecycle` injects `MEMORY.md` in the system prompt at start, appends an in-context update after mid-session edits without mutating the cached system prompt, and promotes the update into the system prompt after compaction.
- `memory-index-limits` warns at >=90% of 100 lines / 10 KB and rejects writes exceeding either cap.
- `memory-path-guards` rejects paths outside `<agent-dir>/tape/memory/` (`../`) and paths traversing symlinks.

## How to get to it (user POV)

- Start any Pi session with `pi-tape` loaded so `MEMORY.md` enters the system prompt automatically.
- Ask the agent to inspect or update memory, invoking `memory(action='list' | 'read' | 'write' | 'edit', ...)`.

## Driving it with verify-tape.mjs

Preconditions:

- Fresh run launched with `HELPER=.pi/skills/verify-pi-tape/scripts/verify-tape.mjs; $HELPER launch --run-id mem-1 --keep-recent-tokens 60` and `doctor` reports `"ok": true`.
- `RUN=/tmp/pi-tape-verify-run-mem-1` and `ACTIVE` set from `$RUN/run.json` (`sessions.activeFile`).

- **List and read baseline memory.** Run `$HELPER rpc --run-dir "$RUN" --session "$ACTIVE" --prompt '[TOOL:memory:{"action":"list"}]' --prompt '[TOOL:memory:{"action":"read","path":"MEMORY.md"}]' --capture mem-list-read.json`. `list` returns `MEMORY.md` and `project-notes.md` with line counts and sizes; `read` returns `# Memory Index` and `- Project codename: tape-atlas`; `llmRequests[0].messages[0]` (system prompt) contains `<memory path="MEMORY.md">` with `tape-atlas`.
- **Write detail file and edit `MEMORY.md`, then verify mid-session update & post-compaction promotion.** Run `$HELPER rpc --run-dir "$RUN" --session "$ACTIVE" --prompt '[TOOL:memory:{"action":"write","path":"ops.md","content":"# Ops\n- Deploy window: Tuesday 02:00 UTC\n"}]' --prompt '[TOOL:memory:{"action":"edit","path":"MEMORY.md","edits":[{"oldText":"- Details in project-notes.md","newText":"- Details in project-notes.md and ops.md"}]}]' --compact 'Carry memory index' --after-prompt 'Confirm memory updated' --capture mem-lifecycle.json`. On the turn right after edit, `llmRequests` keeps the original `messages[0]` system prompt and appends the updated `<memory path="MEMORY.md">` (containing `ops.md`) at the end of `messages`; on the turn after `--compact`, `messages[0]` itself contains `ops.md`.
- **Verify near-limit warning and over-limit rejection.** Generate a 92-line `MEMORY.md` via `memory(action='write')` and observe `[MEMORY.md is at 92/100 lines, ... Tidy it: move details to other files.]` in the tool output; then attempt a 105-line `MEMORY.md` write and confirm `isError: true` with `MEMORY.md would be 105/100 lines` and that the 92-line file on disk is unchanged.
- **Verify traversal and symlink guards.** Create symlink `ln -s "$RUN/run.json" "$RUN/agent/tape/memory/escape-link.md"`, then run `$HELPER rpc --run-dir "$RUN" --session "$ACTIVE" --prompt '[TOOL:memory:{"action":"read","path":"../settings.json"}]' --prompt '[TOOL:memory:{"action":"read","path":"escape-link.md"}]' --capture mem-guards.json`. Both tool executions return `isError: true` with `` `path` must be a file in the memory directory. `` and `` `path` must not go through a symbolic link: escape-link.md ``.
- **Proof.** Run `$HELPER inspect --run-dir "$RUN" --memory` to verify `ops.md` and updated `MEMORY.md` on disk match the second read-only view, alongside captured JSON files in `evidenceDir`.

## Gotchas

- `memory(action='edit')` uses Pi's `edits` array (`[{"oldText":"...","newText":"..."}]`), not top-level `oldText`/`newText`.
- A `MEMORY.md` edit does not appear in `messages[0]` until a compaction happens; checking `messages[0]` immediately after an edit will falsely look stale—check the appended update message before compaction and `messages[0]` after compaction.
- Clean up any temporary symlink inside `tape/memory/` (or rely on `cleanup` removing `runDir`) before running Dream on the same run.
