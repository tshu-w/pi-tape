import "./isolated.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import * as path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { loadExtension, makeAgentDir } from "./harness.mjs";

const agentDir = makeAgentDir();
const dream = await loadExtension("dream");
const dreamDir = path.join(agentDir, "tape", "dream");

test("a dream child's stderr, such as an extension's error, goes to the run's log, not its report", async () => {
	fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({ "pi-tape": { dream: { enabled: true, minMessages: 0 } } }));
	const argv1 = process.argv[1];
	process.argv[1] = fileURLToPath(new URL("./fixtures/dream-child.mjs", import.meta.url));
	let exited;
	const done = new Promise((resolve) => { exited = resolve; });
	try {
		assert.equal(await dream.maybeStartDream("tui", Date.now(), exited), "started");
		await done;
	} finally {
		process.argv[1] = argv1;
	}
	const { id } = JSON.parse(fs.readFileSync(path.join(dreamDir, "state.json"), "utf-8")).lastRun;
	assert.equal(fs.readFileSync(path.join(dreamDir, `${id}.md`), "utf-8"), "## Changes\nNo changes\n## Suggestions\n");
	assert.match(fs.readFileSync(path.join(dreamDir, `${id}.log`), "utf-8"), /^Extension error \(\/ext\/index\.ts\): /);
});

test.after(() => fs.rmSync(agentDir, { recursive: true, force: true }));
