import "./isolated.mjs";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { loadExtension, makeAgentDir } from "./harness.mjs";

const dir = makeAgentDir();
const core = await loadExtension("../core/dream");
const { agentDir } = await loadExtension("../core/agent-dir");

test("the agent directory is Pi's getAgentDir for PI_CODING_AGENT_DIR, else the fallback", async () => {
	const { getAgentDir } = await import("@earendil-works/pi-coding-agent");
	const saved = process.env.PI_CODING_AGENT_DIR;
	try {
		for (const value of ["~", "~/x", "rel/dir/", "/abs/dir/", "file:///tmp/a%20b"]) {
			process.env.PI_CODING_AGENT_DIR = value;
			assert.equal(agentDir(), getAgentDir(), value);
		}
		process.env.PI_CODING_AGENT_DIR = "~/x";
		assert.equal(agentDir(), path.join(os.homedir(), "x"));
		delete process.env.PI_CODING_AGENT_DIR;
		assert.equal(agentDir("/fallback"), "/fallback");
	} finally { process.env.PI_CODING_AGENT_DIR = saved; }
});

test("dream settings warn about each invalid value and keep the defaults for it", () => {
	fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify({ "pi-tape": { dream: { enabled: true, minHours: -1 } } }));
	assert.deepEqual(core.parseDreamSettings(dir), { settings: { enabled: true, minHours: 24, minMessages: 30, model: undefined }, warnings: ["Invalid pi-tape.dream.minHours; using default."] });
});

test("a batch takes sources oldest first under their headings and moves each cursor to its last entry taken", () => {
	const item = (id, at) => ({ id, at, order: at, text: `[User]: ${id}` });
	const { content, advance, more } = core.dreamBatch([
		{ key: "b", heading: "## conversation=b", last: "b2", items: [item("b1", 2), item("b2", 4)] },
		{ key: "a", heading: "## conversation=a", last: "a1", items: [item("a1", 1)] },
		{ key: "c", heading: "## conversation=c", last: "c9", items: [] },
	]);
	assert.equal(content, `# Dream input\nRange: ${new Date(1).toISOString()} → ${new Date(4).toISOString()}\n\n## conversation=a\n\n### entryId=a1 · ${new Date(1).toISOString()}\n[User]: a1\n\n## conversation=b\n\n### entryId=b1 · ${new Date(2).toISOString()}\n[User]: b1\n\n### entryId=b2 · ${new Date(4).toISOString()}\n[User]: b2`);
	assert.deepEqual(advance, { c: "c9", b: "b2", a: "a1" });
	assert.equal(more, false);
});

test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
