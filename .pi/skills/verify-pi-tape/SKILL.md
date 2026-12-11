---
name: verify-pi-tape
description: "Verify pi-tape end-to-end against real Pi sessions, memory files, compaction/rewind boundaries, and background Dream runs in an isolated temp agent directory. Use when proving pi-tape extension behavior before shipping or after changes."
---

# Verify pi-tape

Drive `pi-tape` through the real Pi runtime (`node_modules/.bin/pi` and `@earendil-works/pi-coding-agent`) against disposable session, memory, and dream directories. Only the external LLM HTTP boundary is mocked via Pi's native `models.json` pointing to a per-run loopback server (`127.0.0.1:<ephemeral-port>`).

Read [features/README.md](./features/README.md) before driving a feature.

## Surface and isolation

- **Primary surface:** Pi extension (`./extensions`) loaded by real `pi` (`--mode rpc`, interactive TUI via PTY, and Dream's spawned `pi -p`).
- **User/model touchpoints:** `tape` tool (`compact`, `search`, `view`), `memory` tool (`list`, `read`, `write`, `edit`), `MEMORY.md` system prompt / context updates, `/compact` and `/tree` rewind boundaries, and background Dream consolidation + TUI notice.
- **Isolation:** Every run creates `/tmp/pi-tape-verify-run-<run-id>/` with its own `HOME`, `PI_CODING_AGENT_DIR`, `TMPDIR`, `PI_OFFLINE=1`, ephemeral mock port, and seeded session/memory dirs. Concurrent runs do not collide and never read or mutate the user's `~/.config/pi` or live daemons.

## Launch

Run `npm run typecheck` once if TypeScript files changed, then launch an isolated run:

```bash
HELPER=.pi/skills/verify-pi-tape/scripts/verify-tape.mjs
$HELPER launch --run-id demo-1
```

`launch` creates `/tmp/pi-tape-verify-run-demo-1/`, seeds three JSONL sessions (`archivedFile`, `otherFile`, `activeFile`) and two memory files (`MEMORY.md`, `project-notes.md`), configures `agent/settings.json` to load only `./extensions` with `compaction.keepRecentTokens=60`, starts the local OpenAI-compatible mock server, and polls `GET /health` until ready.

Ready means `launch` exits `0` and prints `run.json` containing `runDir`, `agentDir`, `evidenceDir`, `mockUrl`, `mockPid`, `sessions`, and `memoryDir`. Optional flags: `--keep-recent-tokens <n>`, `--compact-at <n>`, `--dream`, `--evidence-dir <dir>`.

## Doctor

Run this read-only check before driving any feature or whenever output looks unexpected:

```bash
$HELPER doctor --run-dir /tmp/pi-tape-verify-run-demo-1
```

`doctor` verifies without mutating state:
- `pi --version` succeeds via `node_modules/.bin/pi`.
- The mock server PID from `run.json` is alive and its `/health` matches `runId` and `pid`.
- `PI_CODING_AGENT_DIR` resolves outside real `$HOME`, `settings.json` exists, and seeded sessions + `MEMORY.md` exist.
- A read-only `pi --mode rpc --no-session --offline` `get_state` probe boots cleanly with `verify-mock/tape-verify`.

Do not drive a run whose `doctor` output has `"ok": false`.

## Drive

Set `RUN=/tmp/pi-tape-verify-run-demo-1` and `ACTIVE=$RUN/agent/sessions/--tmp-pi-tape-verify-run-demo-1-workspace--/2026-12-10_active.jsonl` (or read exact paths from `run.json`).

The mock LLM recognizes deterministic directives in prompts so real Pi executes the requested tool calls and records every HTTP request in `$RUN/mock/requests.jsonl`:
- `[TOOL:<name>:<json>]` — instructs the mock model to emit a real tool call (`tape` or `memory`), then reply after Pi returns the tool result.
- `[USAGE:prompt=<n>]` — sets `prompt_tokens` to test `compactAt` thresholds.
- `# Context compaction`, `# Branch summary`, and `Memory maintenance, run unattended` (Dream) are handled automatically by the mock server.

Core drive commands:
- **RPC turns & `/compact`:** `$HELPER rpc --run-dir "$RUN" --session "$ACTIVE" --prompt '<text>' [--compact '<instructions>'] [--after-prompt '<text>'] --capture <file.json>`
- **Tree rewind (`/tree`):** `$HELPER rewind --run-dir "$RUN" --session "$ACTIVE" --target-id act-a1 --summarize --instructions 'Keep markers' --capture rewind.json`
- **Dream workflow:** `$HELPER dream --run-dir "$RUN" --session "$ACTIVE" --trigger --notice --capture dream.json`
- **Inspect state (read-only):** `$HELPER inspect --run-dir "$RUN" --requests --memory --dream --session "$ACTIVE"`

Follow the recipes in `features/` for exact assertions per feature.

## Evidence

Proof artifacts go to `evidenceDir` (default `/tmp/pi-tape-verify-evidence/<run-id>/`), outside `runDir`, so cleanup never deletes them and the repository working tree stays clean.

Proof standards:
- Drive real `pi` tool calls, RPC commands, SDK `navigateTree`, and PTY TUI sessions; never call internal `extensions/*.ts` helpers directly as proof.
- Capture both the action and resulting state: tool output / RPC events, the recorded LLM HTTP requests (`llmRequests`), and on-disk side effects (session JSONL entries, `MEMORY.md`, `tape/dream/<id>.md`, backups, `state.json`).
- Verify `evidenceDir` files remain readable after `cleanup`.

## Cleanup

Tear down every run — including failed attempts:

```bash
$HELPER cleanup --run-dir /tmp/pi-tape-verify-run-demo-1
```

`cleanup` stops only PIDs explicitly recorded by this run (`mockPid` in `run.json` and any still-running Dream child PID in `tape/dream/state.json`, verified by command line and strictly `pid > 1`), never kills by process name, deletes `runDir`, and leaves `evidenceDir` intact. Confirm `evidenceExists: true` and non-empty `evidenceFiles` in the output.

## Helpers

- [scripts/verify-tape.mjs](./scripts/verify-tape.mjs) — executable Node.js harness (zero external deps beyond `node` and repo `pi`):
  - `launch [--run-id <id>] [--run-dir <dir>] [--evidence-dir <dir>] [--keep-recent-tokens <n>] [--compact-at <n>] [--dream]`
  - `doctor --run-dir <dir>`
  - `rpc --run-dir <dir> [--session <path>] [--prompt <text>]... [--compact [instructions]] [--after-prompt <text>] [--capture <file>]`
  - `rewind --run-dir <dir> --session <path> --target-id <id> [--summarize] [--instructions <text>] [--capture <file>]`
  - `dream --run-dir <dir> [--session <path>] [--min-hours <n>] [--min-messages <n>] [--trigger] [--notice] [--wait-ms <ms>] [--capture <file>]`
  - `inspect --run-dir <dir> [--requests] [--memory] [--dream] [--session <path>]`
  - `cleanup --run-dir <dir>`
