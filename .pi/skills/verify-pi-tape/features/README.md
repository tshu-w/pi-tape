# pi-tape verification map

This directory is the maintained source for verifying the user-facing behavior of `pi-tape`. Read this index before driving the extension, then follow the matching feature file.

## Baseline preconditions

- Launch an isolated run with `.pi/skills/verify-pi-tape/scripts/verify-tape.mjs launch --run-id <id>`.
- Run `verify-tape.mjs doctor --run-dir <runDir>` and require `"ok": true` before driving.
- Use the seeded sessions (`archivedFile`, `otherFile`, `activeFile`) and memory files (`MEMORY.md`, `project-notes.md`) created by `launch`.
- Never point `PI_CODING_AGENT_DIR` or `--session` at the user's real `~/.config/pi` or `~/.local/state/pi`.

## Driving conventions

- Start each feature from a fresh `launch` run (or restore seeded files) so mutations do not bleed across features.
- Drive through `verify-tape.mjs` (`rpc`, `rewind`, `dream`, `inspect`) so every action executes inside real Pi with `./extensions` loaded.
- Capture proof into `evidenceDir` via `--capture <name>.json`.
- Always run `verify-tape.mjs cleanup --run-dir <runDir>` after the run; never delete `evidenceDir` during cleanup.

## Proof and skip reporting

- Capture the triggering action, the tool/event response, the recorded LLM request payload, and the resulting on-disk state (session JSONL, memory files, or dream artifacts).
- For mutations (memory edits, compaction, rewind, dream), include a second read-only view (`inspect` or a follow-up `tape`/`memory` read) confirming persistence.
- Record the feature and sub-feature IDs alongside each evidence file.
- If a precondition is unmet, report the exact failure and command; never weaken assertions or substitute a different entry point.

## Feature entry contract

Each feature file starts with an H1 title and one paragraph describing the user-visible behavior, followed by exactly four H2 sections in order:

1. `Sub-features` — short IDs with one line per behavior.
2. `How to get to it (user POV)` — every user or model entry point.
3. `Driving it with verify-tape.mjs` — `Preconditions:` plus labeled bullets pairing each action with an exact command and observable result.
4. `Gotchas` — traps that can invalidate or confuse a verification run.

## Features

- [Session log search and view](./session-search.md) covers `tape(action='search')` and `tape(action='view')` across branch, tree, cwd, and all scopes with active-context exclusion and path safety.
- [Compaction and rewind boundary](./compaction-rewind.md) covers `tape(action='compact')`, `/compact`, `compactAt` threshold compaction, and `/tree` branch rewind with summary and search boundary shifts.
- [Memory tool and prompt injection](./memory-tool.md) covers `memory` (`list`, `read`, `write`, `edit`), `MEMORY.md` system prompt and mid-session update injection, cap enforcement, and symlink/traversal guards.
- [Background Dream workflow](./dream-workflow.md) covers interactive TUI trigger, real detached `pi -p` consolidation, tool/path guards, backups, reports, cursor advancement, and one-shot TUI notice.
