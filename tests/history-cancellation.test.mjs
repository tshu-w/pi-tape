import "./isolated.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { createJiti } from "jiti";
import { makeAgentDir, makeCtx, textMessage } from "./harness.mjs";

const { executeHistory } = await createJiti(import.meta.url).import("../extensions/history.ts");
const emptyExclusions = { entryIds: new Set(), entries: [] };

function makeEntry(index, text = `entry payload ${index}`) {
	const timestamp = new Date(Date.UTC(2026, 7, 1, 0, 0, index)).toISOString();
	return {
		type: "message",
		id: `entry-${index}`,
		parentId: index > 0 ? `entry-${index - 1}` : null,
		timestamp,
		message: textMessage("user", text, Date.parse(timestamp)),
	};
}

test("aborts mid-parse on a large JSONL session before parsing all entries", async () => {
	const agentDir = makeAgentDir();
	const cwd = "/tmp/pi-tape-cancel-parse";
	const sessionDir = path.join(agentDir, "sessions", "parse-cancel");
	fs.mkdirSync(sessionDir, { recursive: true });
	const totalEntries = 2000;
	const lines = [JSON.stringify({ type: "session", cwd })];
	for (let i = 0; i < totalEntries; i++) lines.push(JSON.stringify(makeEntry(i)));
	const file = path.join(sessionDir, "large.jsonl");
	fs.writeFileSync(file, lines.join("\n"));

	const ctx = makeCtx({ cwd, sessionFile: path.join(sessionDir, "current.jsonl"), sessionDir, branch: [], entries: [] });
	const controller = new AbortController();
	const originalParse = JSON.parse;
	let parsedEntries = 0;
	let abortScheduled = false;
	JSON.parse = function (text, reviver) {
		const value = originalParse.call(this, text, reviver);
		if (value?.type === "message" && typeof value.id === "string" && value.id.startsWith("entry-")) {
			parsedEntries++;
			if (!abortScheduled) {
				abortScheduled = true;
				setImmediate(() => controller.abort());
			}
		}
		return value;
	};
	try {
		await assert.rejects(
			executeHistory({ action: "view", entryId: `entry-${totalEntries - 1}`, sessionFile: file }, controller.signal, ctx, emptyExclusions),
			{ message: "Operation cancelled." },
		);
	} finally {
		JSON.parse = originalParse;
	}
	assert.ok(parsedEntries > 0, "expected parsing to start before abort");
	assert.ok(parsedEntries < totalEntries, `expected abort before parsing all ${totalEntries} entries, parsed ${parsedEntries}`);
});

test("aborts mid-scan on in-memory tree search before scanning all entries", async () => {
	const cwd = "/tmp/pi-tape-cancel-scan";
	const totalEntries = 2000;
	const rawEntries = Array.from({ length: totalEntries }, (_, i) => makeEntry(i));
	let scanned = 0;
	const entries = new Proxy(rawEntries, {
		get(target, prop, receiver) {
			if (typeof prop === "string" && /^\d+$/.test(prop)) scanned++;
			return Reflect.get(target, prop, receiver);
		},
	});
	const ctx = makeCtx({ cwd, sessionFile: "/tmp/pi-tape-cancel-scan/current.jsonl", branch: [], entries });
	const controller = new AbortController();
	const pending = executeHistory({ action: "search", query: "no-such-term", scope: "tree" }, controller.signal, ctx, emptyExclusions);
	setImmediate(() => controller.abort());

	await assert.rejects(pending, { message: "Operation cancelled." });
	assert.ok(scanned > 0, "expected scan to start before abort");
	assert.ok(scanned < totalEntries, `expected abort before scanning all ${totalEntries} entries, scanned ${scanned}`);
});

test("disk search and view handle Unicode, blank lines, malformed JSON, CRLF, and final line without trailing newline", async () => {
	const agentDir = makeAgentDir();
	const cwd = "/tmp/pi-tape-parse-compat";
	const sessionDir = path.join(agentDir, "sessions", "compat");
	fs.mkdirSync(sessionDir, { recursive: true });
	const file = path.join(sessionDir, "mixed.jsonl");
	const unicodeEntry = makeEntry(0, "你好世界 🚀 CRLF-marker");
	const middleEntry = makeEntry(1, "middle-lf-marker");
	const finalEntry = makeEntry(2, "末尾无换行 final-no-newline-marker");
	const raw = [
		JSON.stringify({ type: "session", cwd }) + "\r\n",
		"\r\n",
		"   \n",
		"{malformed json line\r\n",
		JSON.stringify(unicodeEntry) + "\r\n",
		"\n",
		JSON.stringify(middleEntry) + "\n",
		"not-json-either\n",
		JSON.stringify(finalEntry),
	].join("");
	assert.ok(!raw.endsWith("\n"), "fixture must omit trailing newline");
	fs.writeFileSync(file, raw, "utf8");

	const ctx = makeCtx({ cwd, sessionFile: path.join(sessionDir, "current.jsonl"), sessionDir, branch: [], entries: [] });

	const byCwd = await executeHistory({ action: "search", query: "你好世界", scope: "cwd" }, undefined, ctx, emptyExclusions);
	assert.equal(byCwd.details.total, 1);
	assert.equal(byCwd.details.results[0].entryId, unicodeEntry.id);

	const byAll = await executeHistory({ action: "search", query: "marker", scope: "all" }, undefined, ctx, emptyExclusions);
	assert.equal(byAll.details.total, 3);
	assert.deepEqual(
		byAll.details.results.map((item) => item.entryId).sort(),
		[unicodeEntry.id, middleEntry.id, finalEntry.id],
	);

	const viewUnicode = await executeHistory({ action: "view", entryId: unicodeEntry.id, sessionFile: file }, undefined, ctx, emptyExclusions);
	assert.match(viewUnicode.content[0].text, /你好世界 🚀 CRLF-marker/);

	const viewFinal = await executeHistory({ action: "view", entryId: finalEntry.id, sessionFile: file }, undefined, ctx, emptyExclusions);
	assert.match(viewFinal.content[0].text, /末尾无换行 final-no-newline-marker/);
});
