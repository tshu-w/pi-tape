# Compaction and rewind boundary

Compaction replaces older active-branch messages with a summary while preserving older entries for `tape` search, and `/tree` rewind moves the active leaf to an earlier entry with an optional branch summary while keeping the abandoned branch searchable in `scope='tree'`.

## Sub-features

- `compact-tool` compacts at turn end after `tape(action='compact')` and writes a `compaction` entry with `firstKeptEntryId`.
- `compact-manual` runs `/compact` (RPC `compact`) with `Additional focus:` instructions via `# Context compaction`.
- `compact-threshold` triggers end-of-turn compaction automatically when reported tokens reach `pi-tape.compactAt`.
- `compact-boundary-search` moves pre-compaction entries out of active context so `tape(action='search', scope='branch')` returns them.
- `rewind-branch-summary` rewinds via `/tree` (`navigateTree`) with `summarize: true`, writing a `branch_summary` entry and shifting active context while keeping abandoned entries searchable under `scope='tree'`.

## How to get to it (user POV)

- Ask the model to compact context, triggering `tape(action='compact')`.
- Run `/compact [instructions]` in Pi (or send RPC `{"type":"compact","customInstructions":"..."}`).
- Configure `"pi-tape": { "compactAt": <tokens> }` in `settings.json` and end a turn at or above the threshold.
- Run `/tree` in Pi and select an earlier entry with branch summary enabled (`session.navigateTree(targetId, { summarize: true })`).

## Driving it with verify-tape.mjs

Preconditions:

- Fresh run launched with `HELPER=.pi/skills/verify-pi-tape/scripts/verify-tape.mjs; $HELPER launch --run-id compact-1 --keep-recent-tokens 60` and `doctor` reports `"ok": true`.
- `RUN=/tmp/pi-tape-verify-run-compact-1` and `ACTIVE` set from `$RUN/run.json` (`sessions.activeFile`).

- **Compact via `tape(action='compact')` and verify search boundary.** Run `$HELPER rpc --run-dir "$RUN" --session "$ACTIVE" --prompt '[TOOL:tape:{"action":"compact"}]' --after-prompt '[TOOL:tape:{"action":"search","query":"alpha-marker-101","scope":"branch"}]' --capture compact-tool.json`. First tool returns `Compacting the context after this turn.`, `llmRequests` contains `# Context compaction`, a `compaction` entry with `firstKeptEntryId` is appended to `$ACTIVE`, and the follow-up `tape(action='search')` now returns `act-u1` (`alpha-marker-101`).
- **Manual `/compact` with focus instructions.** On a fresh run, run `$HELPER rpc --run-dir "$RUN" --session "$ACTIVE" --compact 'Keep milestone IDs' --capture compact-manual.json`. `compact` response has `success: true`, `llmRequests` includes `Additional focus: Keep milestone IDs`, and `$ACTIVE` contains the new `compaction` entry.
- **Turn-end `compactAt` threshold.** Launch with `--compact-at 1000 --keep-recent-tokens 60`, then run `$HELPER rpc --run-dir "$RUN" --session "$ACTIVE" --prompt 'Trigger threshold compaction [USAGE:prompt=1500]' --capture compact-threshold.json`. `llmRequests` shows the turn request followed immediately by `# Context compaction`, and `$ACTIVE` gains a `compaction` entry without calling `tape(action='compact')`.
- **Rewind via `/tree` with branch summary.** On a fresh run, run `$HELPER rewind --run-dir "$RUN" --session "$ACTIVE" --target-id act-a1 --summarize --instructions 'Preserve beta marker' --capture rewind-tree.json`. `llmRequests` contains `# Branch summary` quoting `from the user's message that begins "Second milestone: beta-marker-202` and `Additional focus: Preserve beta marker`; `afterBranchIds` ends at a new `branch_summary` entry parented to `act-a1`, excluding `act-u2`..`act-a3`.
- **Confirm abandoned branch stays searchable in `tree` scope.** After rewind, run `$HELPER rpc --run-dir "$RUN" --session "$ACTIVE" --prompt '[TOOL:tape:{"action":"search","query":"beta-marker-202","scope":"tree"}]' --capture rewind-search.json`. Tool result returns `act-u2` and `act-a2` even though they are off the active branch.
- **Proof.** Run `$HELPER inspect --run-dir "$RUN" --session "$ACTIVE"` to confirm persisted `compaction` and `branch_summary` entries in the real JSONL session file alongside captured `evidenceDir` JSON files.

## Gotchas

- Default Pi `compaction.keepRecentTokens` (20000) is larger than short verification sessions and causes `tape(action='compact')` to return `Nothing to compact.`; keep `--keep-recent-tokens 60` (or seed larger turns).
- `navigateTree` (`rewind`) delegates to Pi's own summary when the left segment already contains a `compaction` entry; run the rewind journey on an uncompacted branch (fresh `launch`).
- Do not assert only `Compacting the context after this turn.` — compaction runs at `turn_end`, so verify the `# Context compaction` LLM request and the persisted `compaction` entry in `$ACTIVE`.
