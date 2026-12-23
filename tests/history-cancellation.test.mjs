import "./isolated.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { EMPTY_EXCLUSIONS, loadExtension, makeAgentDir, makeCtx, messageEntry, textMessage, writeSession } from "./harness.mjs";

const { executeHistory } = await loadExtension("history");

function makeEntry(index, text = `entry payload ${index}`) {
	const timestamp = new Date(Date.UTC(2026, 7, 1, 0, 0, index)).toISOString();
	return messageEntry(`entry-${index}`, textMessage("user", text, Date.parse(timestamp)), timestamp, index > 0 ? `entry-${index - 1}` : null);
}

test("aborts mid-parse on a large JSONL session before parsing all entries", async () => {
	const agentDir = makeAgentDir();
	const cwd = "/tmp/pi-tape-cancel-parse";
	const totalEntries = 2000;
	const file = writeSession(agentDir, "parse-cancel", "large.jsonl", cwd, Array.from({ length: totalEntries }, (_, i) => makeEntry(i)));
	const sessionDir = path.dirname(file);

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
			executeHistory({ action: "view", entryId: `entry-${totalEntries - 1}`, sessionFile: file }, controller.signal, ctx, EMPTY_EXCLUSIONS),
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
	const pending = executeHistory({ action: "search", query: "no-such-term", scope: "tree" }, controller.signal, ctx, EMPTY_EXCLUSIONS);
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
	const run = (params) => executeHistory(params, undefined, ctx, EMPTY_EXCLUSIONS);

	const byCwd = await run({ action: "search", query: "你好世界", scope: "cwd" });
	assert.equal(byCwd.details.total, 1);
	assert.equal(byCwd.details.results[0].entryId, unicodeEntry.id);

	const byAll = await run({ action: "search", query: "marker", scope: "all" });
	assert.equal(byAll.details.total, 3);
	assert.deepEqual(
		byAll.details.results.map((item) => item.entryId).sort(),
		[unicodeEntry.id, middleEntry.id, finalEntry.id],
	);

	assert.match((await run({ action: "view", entryId: unicodeEntry.id, sessionFile: file })).content[0].text, /你好世界 🚀 CRLF-marker/);
	assert.match((await run({ action: "view", entryId: finalEntry.id, sessionFile: file })).content[0].text, /末尾无换行 final-no-newline-marker/);
});

test("disk search prefilter skips ANSI escapes while matching unicode escapes, case-folded chars, and multi-term queries", async () => {
	const agentDir = makeAgentDir();
	const cwd = "/tmp/pi-tape-prefilter-alpha";
	const sessionDir = path.join(agentDir, "sessions", "prefilter");
	fs.mkdirSync(sessionDir, { recursive: true });
	const ansiFile = path.join(sessionDir, "ansi.jsonl");
	const unicodeFile = path.join(sessionDir, "unicode.jsonl");

	const ansiEntry = makeEntry(0, "\x1b[32mPASS\x1b[0m alpha and beta");
	fs.writeFileSync(ansiFile, [
		JSON.stringify({ type: "session", cwd }),
		JSON.stringify(ansiEntry),
	].join("\n") + "\n", "utf8");

	const escapedEntry = makeEntry(1, "PLACEHOLDER_ZH");
	const foldedEntry = makeEntry(2, "f\u0130 \u212aelvin");
	const ctrlEscEntry = { type: "custom", id: "entry-3", parentId: "entry-2", timestamp: "2026-08-01T00:00:03.000Z", customType: "note", data: "PLACEHOLDER_NL" };
	fs.writeFileSync(unicodeFile, [
		JSON.stringify({ type: "session", cwd }),
		JSON.stringify(escapedEntry).replace("PLACEHOLDER_ZH", "\\u4e2d\\u6587"),
		JSON.stringify(foldedEntry),
		JSON.stringify(ctrlEscEntry).replace("PLACEHOLDER_NL", "\\u000afoo"),
	].join("\n") + "\n", "utf8");

	const ctx = makeCtx({ cwd, sessionFile: path.join(sessionDir, "current.jsonl"), sessionDir, branch: [], entries: [] });
	const run = (params) => executeHistory(params, undefined, ctx, EMPTY_EXCLUSIONS);

	assert.equal((await run({ action: "search", query: "no_such_term", scope: "all" })).details.total, 0);
	assert.equal((await run({ action: "search", query: "alpha beta | missing", scope: "cwd" })).details.results[0].entryId, ansiEntry.id);
	assert.equal((await run({ action: "search", query: "中文", scope: "all" })).details.results[0].entryId, escapedEntry.id);
	assert.equal((await run({ action: "search", query: "fi", scope: "all" })).details.results[0].entryId, foldedEntry.id);
	assert.equal((await run({ action: "search", query: "\u0307", scope: "all" })).details.results[0].entryId, foldedEntry.id);
	assert.equal((await run({ action: "search", query: "kelvin", scope: "all" })).details.results[0].entryId, foldedEntry.id);
	assert.equal((await run({ action: "search", query: "nfoo", kinds: ["custom"], scope: "all" })).details.results[0].entryId, ctrlEscEntry.id);
});
