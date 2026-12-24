# pi-tape

pi-tape provides context compaction, searchable history, and memory across sessions for [Pi](https://pi.dev).

- **Compaction** keeps a summary and recent messages in context. Older history stays searchable.
- **Recall** searches messages and tool results across sessions and reads entries with nearby conversation.
- **Memory** stores preferences, lasting facts, and references across sessions. The model updates memory as it works. Optional Dream runs review and consolidate it in the background.

## Install

```bash
pi install git:github.com/tshu-w/pi-tape
```

Requires Pi 1.1.0 or later.

## Compaction

Context compacts automatically. The model can also request compaction with `tape(action='compact')`, or you can run `/compact`.

You can set an end-of-turn token threshold in the global `settings.json`:

```json
"pi-tape": { "compactAt": 200000 }
```

Pi's compaction and retry settings also apply.

A `/tree` branch summary is asked for the same way, as the next request of the branch it leaves, with Pi's own summary as the fallback.

## Memory

pi-tape stores memory in `<agent-dir>/tape/memory/`. `MEMORY.md` is the index loaded into every session. Other files contain details that the model reads when needed. The model reads and maintains these files with the `memory` tool, which works on this machine even when [pi-exec](https://github.com/tshu-w/pi-exec) runs other tools elsewhere. Each `write` and `edit` of the `memory` tool holds a lock on the directory, `<agent-dir>/tape/memory.lock`, which every `memory` tool takes, in any process, and replaces the file whole through a temporary file beside it, so its edits lose no other `memory` tool's update and a reader never sees a partial file from it. A Dream run changes memory with the `memory` tool too.

### Dream

Dream reviews memory against past sessions and consolidates it in the background. Dream is off by default. Enable it in the global `settings.json`:

```json
"pi-tape": { "dream": { "enabled": true, "minHours": 24, "minMessages": 30, "model": null } }
```

Dream runs when both conditions are met: `minHours` since the last runs started, and `minMessages` user messages no run reviewed. `model` selects a provider/modelId. `null` uses Pi's default model. A run reviews each session's entries no run reviewed, as Pi's compaction writes them, up to 200 KiB; while entries remain, the next run starts at once. A run uses only the `memory` and `tape` tools and stops as failed after 50 tool rounds. See [docs/SPEC.md](docs/SPEC.md#dream-input) for what the input keeps.

The notice is one line: how many runs, if more than one, how many memory files changed (or `no changes`), how many suggestions for other files such as `AGENTS.md` and skills the reports have, if any, and where the reports are; a failed run's starts `Dream failed: <error>`. Dream stores reports, backups, and each run's stderr (`<id>.log`, such as an extension's error) in `<agent-dir>/tape/dream/`. The prompt is [`extensions/dream.md`](extensions/dream.md).

See the [specification](docs/SPEC.md) for the full behavior and configuration.

## Development

```bash
npm install && npm test && npm run test:min-pi
```

`npm run test:min-pi` runs the tests again against the lowest Pi that `peerDependencies` allow, in a temporary copy, leaving `node_modules` and the lock file as they are; the type check runs against the latest Pi only, as Pi loads extensions without one. A change passes when both runs pass.

## License

[AGPL-3.0](LICENSE)
