# Memory

Pi's memory in Pi Roam: the same memory files as Pi's pi-tape, in `<agent-dir>/tape/memory/` (`PI_CODING_AGENT_DIR`, else `~/.config/pi`). `MEMORY.md` is the index loaded into every conversation, as the conversation's context first showed it; other files hold details the model reads when needed. The model reads and maintains them with the `memory` tool (`list`, `read`, `write`, `edit`), which holds the lock `<agent-dir>/tape/memory.lock` that Pi's `memory` tool takes too, and replaces each file whole.

## Dream

With `pi-tape.dream.enabled` in `<agent-dir>/settings.json` (the same settings as Pi's), a session reviews its own conversations at its worker's start and at the end of each run, once `minHours` passed since its last attempt and its people sent at least `minMessages` inputs since. Only a session in use is reviewed: Pi Roam starts no worker for it. The review runs in a conversation of its own, in no list, with only the `memory` tool, and leaves a one-line notice in the session's main conversation. Pi's Dream lock (`<agent-dir>/tape/dream/lock`) keeps one Dream at a time across Pi and Pi Roam. Reports, backups of the files a run changed, and each session's cursors are in `<agent-dir>/tape/dream-roam/`; the last 30 runs are kept.

## Rules

How this differs from pi-tape in Pi:

- A conversation keeps the `MEMORY.md` it first showed until its context starts over (a compaction or handoff): a change made elsewhere, by another conversation, session, or Pi, shows in a new conversation. Its own `memory` tool calls show the change in their results.
- Dream reviews only the session that triggered it, never other sessions; each session is reviewed while it is in use.
- A run uses the session's default model, or `pi-tape.dream.model` (`<provider>/<model>`) when exactly one model provider of the session, named by its name (`claude-code` for Claude Code) or its type, offers that model; a value that matches none or several is reported, and the run uses the session's model. With it set, Dream waits for a run's end, not the worker's start, to choose.
