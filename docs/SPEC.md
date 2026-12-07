# pi-tape specification

pi-tape compacts the model's context, keeps history searchable, and stores agent memory across sessions. The tape is an append-only record of the agent's work stored in Pi session files.

References:
- [tape.systems](https://tape.systems/): history is append-only, derivatives never replace original facts, and context is assembled.
- [Effective context engineering for AI agents](https://www.anthropic.com/research/effective-context-engineering-for-ai-agents): compaction and structured note-taking.
- [The components of agent memory](https://www.anthropic.com/research/components-of-agent-memory): a small injected index, dreaming that checks notes against transcripts, and transcript search.

## 1. Semantic model

The **tape** is a chronological sequence of entries.

A **compaction** replaces the older part of the conversation with a **summary**, as Pi's compaction does. Each summary replaces the previous one.

Each request's context runs from the most stable part to the most recent:

```
[system prompt, AGENTS.md, skills, tools]
[MEMORY.md]
[summary]
[the recent entries, raw]
```

## 2. Compaction

Between compactions, the context only grows at its end.

A compaction runs on any of these triggers:
- The model requests one with `tape(action='compact')` (§3).
- A turn ends with context at or above `compactAt` tokens (§6).
- The context passes Pi's threshold during a turn (§6).
- Context overflow occurs.
- The user runs `/compact`.

Except on overflow, compaction appends the summarize task to the conversation to reuse the prompt cache, with `disableContinuation: true` so it does not reuse the active continuation. pi-tape retries a failed request or a reply that calls a tool under Pi's `retry` settings. After those attempts fail, Pi's default compaction gets one attempt, including its own retries. Cancellation and a missing model do not trigger this fallback. On overflow, Pi runs its default compaction and recovery flow directly.

For `/compact` and Pi's threshold trigger, pi-tape yields within the existing compaction flow. A turn-end failure records one fallback for the current session and branch, and pi-tape does not retry the appended summary while it is pending. A naturally triggered compaction consumes it first. Otherwise, pi-tape waits until `agent_settled` is uncancelled, idle, and has no pending messages, then requests Pi's default compaction once and waits for its completion callback. Queued messages may run before this handoff. Completion, failure, cancellation, session or branch changes, and an intervening compaction clear the pending fallback. Another extension can still cancel or replace Pi's default compaction. A default-compaction failure does not trigger another fallback.

Pi's default compaction can resolve summary-format or input-size failures. Authentication, quota, and network failures may persist and incur another request. Pi owns the fallback failure notification. This handoff requires Pi 1.1.0 or later for `agent_settled.aborted`.

The summarize task is a system message followed by the user message `Write the summary now.`; for models that take no system message mid-conversation, both are one user message:

```text
# Context compaction

The conversation above is about to be replaced by a summary you write now. The system prompt will remain. If the conversation starts with an earlier summary, it will be replaced too, so carry over what still matters from it.

Write it so you can keep working as if you remembered everything. Keep the user's requests, constraints, decisions, and corrections, in their words where it matters. Copy names, paths, ids, and numbers exactly. Say what is done and what is still open, and mark what the user has not confirmed as tentative.

Output only the summary. Do not continue the work or call tools.
```

Instructions given with `/compact`, or by an extension that requests a compaction, follow the task as `Additional focus: <instructions>`, as in Pi's own compaction.

## 3. Model-facing tool

### `tape`

#### `description`

Compact the context and search history. `compact` replaces the conversation so far with a summary; `search` finds entries by text, kind, or time; `view` displays an entry, or the entries around it.

#### `promptSnippet`

Compact context and search history

#### `promptGuidelines`

- Use tape(action='compact') when a piece of work is finished or its details no longer need to stay in context.
- Use tape(action='search', query=...) to find what memory and the summary leave out.

#### `parameters`

- `action`: Action to perform
- `query`: Case-insensitive substring query for search; spaces mean AND, | means OR. Optional when kinds, start, or end is set.
- `kinds`: Entry kinds for search: message, tool_result, tool_call, compaction, branch_summary, or custom (default: message, tool_call, and tool_result).
- `start`: Inclusive start time for search: ISO timestamp or YYYY-MM-DD.
- `end`: Inclusive end time for search: ISO timestamp or YYYY-MM-DD.
- `scope`: Scope for search (default: branch). branch uses the current branch; tree uses the current Session's whole tree; cwd uses Sessions in the current working directory; all uses all Sessions.
- `entryId`: Entry ID for view.
- `sessionFile`: Session file of the entry for view (default: the current Session).
- `around`: Entries to list on each side of the entry for view (default: 0, max: 20).
- `limit`: Maximum results for search, or lines to read for view (default: 10 results, all lines).
- `offset`: Number of search results to skip (default: 0), or the line to start from for view (1-indexed, default: 1).

#### Results

`compact` returns at once, and the compaction runs when the turn ends:

```text
Compacting the context after this turn.
```

`search` returns matches newest first. In the current session, it leaves out entries that are still in context:

```text
<entryId>  <label>  YYYY-MM-DD HH:MM
  <preview>
  sessionFile: ~/<file>
```

`<label>` names the entry: `user` or `assistant` for a message, `tool_call <tool>` or `tool_result <tool>` for a tool step, and otherwise its kind. `<preview>` is one line of up to 200 characters, with each run of whitespace (including newlines) collapsed to one space. It is taken near the match, or from the start when there is no query, and shows `…` at a cut end. `sessionFile` appears for scope `cwd` and `all`. An entry with no valid recorded time shows none, sorts as the oldest, and is left out when `start` or `end` is given.

When more results remain, `search` appends:

```text
[<N> more results. Use offset=<X> to continue.]
```

When nothing matches, `search` returns:

```text
No matching entries.
```

`view` shows the entry's header line and its text, truncated as Pi's `read` truncates a file:

```text
<entryId>  <label>  YYYY-MM-DD HH:MM
<text>

[Showing lines <a>-<b> of <N>. Use offset=<X> to continue.]
```

With `around`, `view` lists the entry and, on each side of it on its branch, user messages and completed assistant replies without tool calls, oldest first, in the format of search results:

```text
<entryId>  <label>  YYYY-MM-DD HH:MM
  <preview>
```

pi-tape does not index or list its own tool calls and results.

#### Errors

```text
Nothing to compact.
```

```text
`query`, `kinds`, `start`, or `end` is required for search.
```

```text
`entryId` is required for view.
```

```text
No entry <entryId> in this Session.
No entry <entryId> in <sessionFile>.
```

A cancelled call fails with Pi's `Operation aborted`. Invalid parameters fail with a message naming the parameter, such as `` `around` requires `entryId`. ``.

## 4. Memory

Memory is knowledge the agent gains from past sessions and keeps at hand for future ones. pi-tape stores memory in `<agent-dir>/tape/memory/`. `MEMORY.md` is the index loaded into every session as the system prompt's `memory` section, and other files in that directory contain details read when needed. The model reads and maintains these files with the `memory` tool, which works on this machine even when pi-exec runs other tools elsewhere. Without `MEMORY.md`, the index is empty.

The `memory` section:

```text
Memory from past sessions: what you learned and should know without searching for it, such as the user's preferences and corrections, lasting facts and decisions, and where things live. It is shared by all sessions, in every project and environment.
Read a file in the memory directory when its index line matches the task. Update memory when you learn something worth keeping.
AGENTS.md takes precedence over memory.

<memory path="MEMORY.md">
<MEMORY.md, without trailing blank lines>
</memory>
```

pi-tape loads only the first 100 lines or 10 KB of `MEMORY.md`. Past that cap, the index ends with:

```text
[MEMORY.md is cut at 100 lines/10KB; the rest is not loaded. Move details to other files.]
```

pi-tape reads `MEMORY.md` for each request. A change reaches context as an update at the end, and moves into the system prompt at the next compaction. A write or edit that leaves `MEMORY.md` at 90% or more of either limit ends its result text with a blank line and:

```text
[MEMORY.md is at <lines>/100 lines, <size>/10KB. Tidy it: move details to other files.]
```

### `memory`

#### `description`

Read and update memory files. `list` lists them; `read` reads one; `write` creates or overwrites one; `edit` replaces exact text in one.

#### `promptSnippet`

Read and update memory files

#### `parameters`

- `action`: Action to perform: `list`, `read`, `write`, or `edit`.
- `path`: Path to the file for read, write, and edit, relative to the memory directory
- `offset`, `limit`: as in Pi's `read`, for `read`.
- `content`: as in Pi's `write`, for `write`.
- `edits`: as in Pi's `edit`, for `edit`.

A parameter given for another action fails with ``` `<name>` is only valid for <actions>. ```, and a missing one with ``` `<name>` is required for <action>. ```

#### Results

`list` gives one line per file, `<path>  <lines> lines  <size>  YYYY-MM-DD HH:MM`, or `No memory files.` `read`, `write`, and `edit` give Pi's results for the file, but a first line too long to read points to the next line (`Use offset=<n> to continue.`) instead of bash. A path outside the memory directory fails with ``` `path` must be a file in the memory directory. ```, and one through a symbolic link with ``` `path` must not go through a symbolic link: <path> ```. A `MEMORY.md` past either limit is not written: ``` MEMORY.md would be <lines>/100 lines, <size>/10KB. Keep it within the limit: move details to other files. ```

Past 5 files for `list` or 15 lines for `read`, the result is collapsed until expanded.

## 5. Dream

Dream maintains memory in the background. An interactive session checks at startup and whenever it goes idle, at most once an hour. A run starts when both conditions hold: `minHours` have passed since the last run started, and the user has written `minMessages` messages since the last successful run (§6). User messages are entries with the `user` role; inputs from other Agents are custom messages and do not count. Dream runs one process at a time via `pi -p`, using `model` or Pi's default model. The prompt below is that process's `dream` section.

Dream reads entries recorded since the last successful run started, oldest first, tagging each item with its `entryId` and `sessionFile`. From each session in the window, Dream includes:
- The latest summary in the window.
- Every user message in full.
- After that summary, assistant text up to 600 bytes and one line per tool call.

The items fill at most 200 KiB, the newest kept and sent oldest first; a single item past it is cut. When items are left out, the input header says:

```text
Omitted: the <n> oldest items, past the input limit; find them with tape(action='search', scope='all', end='<time of the oldest item kept>').
```

Dream uses only `read`, `write`, `edit`, and `tape`, edits only the memory directory, and backs up each file before its first edit. Changes proposed for other files go into the report as suggestions. Dream's final answer is saved as the report. A run stops after 50 tool rounds and fails with `the run ended turn_limit`. A failed run's report starts with `Failed: <error>`, a line on what it changed, and `Memory before the run: <backup directory>` when it changed something, then its answer. The first interactive session that goes idle after the run shows the notice (§7). Only a run that settles with a normal stop and a nonempty report counts as successful; otherwise it fails with `the run ended without a complete report`, or `the run ended without an answer` when there is no reply.

Dream stores reports and backups for the last 30 runs in `<agent-dir>/tape/dream/`. A lock prevents a second run from starting; Dream ignores locks older than two hours.

```text
Memory maintenance, run unattended: no one will answer questions, and your final answer is saved as the report.
Memory is what past sessions learned and future ones should know without searching for it. It lives in <memory> (<files>); `MEMORY.md` is its index, loaded into every session up to 100 lines and 10KB.
Edit only the memory directory. Keep memory true, current, and small. Use absolute dates. Link every file from `MEMORY.md`, and drop lines that point to missing files.
<input> lists, from <since> to <until>, each session's latest summary, the user's messages, and the entries after that summary, each with its entryId and sessionFile. The user's messages are the ground truth to check memory against.

Write the report in the user's language, with these sections:
- `## Changes`: one line per changed file, `- <file>: <reason>`, with <file> relative to the memory directory; then each change with before → after and the evidence entryIds. Write `No changes` if there are none.
- `## Suggestions`: changes to AGENTS.md, skills, or other files that you did not make, with evidence.
```

## 6. Configuration

Settings are under `"pi-tape"` in the global `settings.json`:

```json
{
  "pi-tape": {
    "dream": { "enabled": false, "minHours": 24, "minMessages": 30, "model": null }
  }
}
```

- `compactAt`: optional context tokens at which a compaction runs when a turn ends (§2). A positive integer, with no default. When absent, the remaining triggers in §2 still apply.
- `dream.enabled`: whether Dream runs (§5).
- `dream.minHours`, `dream.minMessages`: when Dream runs (§5). A positive number and a non-negative integer.
- `dream.model`: Dream's model as `provider/modelId`. `null` uses Pi's default model.

Pi's compaction settings also apply:
- `compaction.keepRecentTokens`: the latest messages kept at a compaction.
- `compaction.reserveTokens`: room kept for the summary request. Pi also compacts when the context passes its window minus this, so on a small window a compaction can happen below `compactAt`.
- `compaction.enabled`: when false, no compaction runs at `compactAt` or on overflow; `tape(action='compact')` and `/compact` still compact.

Invalid settings produce a startup warning. An invalid `compactAt` disables the turn-end threshold; other invalid settings use their defaults.

## 7. Human interface

A compaction shows as Pi's compaction message; expanded, it shows the summary. Pi shows its compaction indicator for its own triggers and `/compact`. For a compaction at the end of a turn, the working indicator reads `Compacting context... (<interrupt key> to cancel)`, as Pi's does. Pressing the configured interrupt key cancels the compaction. A failed compaction shows its error.

The Dream notice is a one-line entry outside the model's context:

```text
Dream: <summary> · report: <path>
```

`Dream` is bold. `<summary>` is `<n> files changed`, or `No changes`, then ` · <n> suggestions` when the report suggests changes to other files; a count of one is singular, as in `1 file changed · 1 suggestion`. A failed run shows `Failed: <error>` before the summary of what it changed, without suggestions.
