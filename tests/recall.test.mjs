import "./isolated.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { anchorEntry, EMPTY_EXCLUSIONS, loadExtension, makeAgentDir, makeCtx, messageEntry, textMessage } from "./harness.mjs";
const { executeHistory } = await loadExtension("history");

const agentDir = makeAgentDir();
const cwd = "/tmp/pi-tape-custom-session-project";
const customSessionDir = path.join(agentDir, "custom-sessions");
const externalSessionFile = path.join(agentDir, "external", "current.jsonl");
fs.mkdirSync(customSessionDir, { recursive: true });

const userEntry = (id, text, timestamp, parentId = null) => messageEntry(id, textMessage("user", text, Date.parse(timestamp)), timestamp, parentId);
const writeLines = (file, lines) => {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, lines.map((line) => (typeof line === "string" ? line : JSON.stringify(line))).join("\n"));
};
const run = (params, context = ctx) => executeHistory(params, undefined, context, EMPTY_EXCLUSIONS);

const duplicated = userEntry("duplicate-entry-id", "fork duplicated marker", "2026-08-01T10:00:00.000Z");
const closedSessionFile = path.join(customSessionDir, "fork.jsonl");
writeLines(closedSessionFile, [
	{ type: "session", cwd },
	duplicated,
	userEntry("closed-entry-id", "closed custom marker", "2026-08-01T10:01:00.000Z", duplicated.id),
]);

const currentEntries = [
	duplicated,
	userEntry("live-entry-id", "live external marker", "2026-08-01T10:02:00.000Z", duplicated.id),
	anchorEntry({
		id: "live-anchor-id",
		name: "live-external-anchor",
		summary: "Current external session anchor.",
		cwd,
		createdAt: "2026-08-01T10:03:00.000Z",
	}),
];
const ctx = makeCtx({
	cwd,
	sessionFile: externalSessionFile,
	sessionDir: customSessionDir,
	branch: currentEntries,
	entries: currentEntries,
});

test("custom session dir scans closed sessions and always includes the external current session", async () => {
	const closed = await run({ action: "search", query: "closed custom", scope: "cwd" });
	assert.equal(closed.details.results[0].sessionFile, fs.realpathSync(closedSessionFile));

	const live = await run({ action: "search", query: "live external", scope: "all" });
	assert.equal(live.details.results[0].sessionFile, externalSessionFile);

	const records = await run({ action: "search", kinds: ["compaction"], scope: "all" });
	assert.match(records.content[0].text, /Current external session anchor/);
});

test("cross-session search body returns a complete sessionFile usable by view for duplicated fork IDs", async () => {
	const search = await run({ action: "search", query: "fork duplicated", scope: "all" });
	assert.equal(search.details.total, 1);
	const result = search.details.results[0];
	assert.equal(result.sessionFile, externalSessionFile, "the live current copy is the stable preferred result");
	assert.ok(path.isAbsolute(result.sessionFile));
	assert.ok(search.content[0].text.includes(`sessionFile: ${result.sessionFile}`));

	const view = await run({ action: "view", entryId: duplicated.id, sessionFile: result.sessionFile });
	assert.match(view.content[0].text, /fork duplicated marker/);
	assert.equal(view.details.sessionFile, externalSessionFile);
});

test("view rejects session-shaped JSONL outside managed session locations", async () => {
	const untrustedFile = path.join(agentDir, "outside", "untrusted.jsonl");
	writeLines(untrustedFile, [
		{ type: "session", cwd },
		userEntry("untrusted-entry-id", "untrusted marker", "2026-08-01T10:04:00.000Z"),
	]);

	await assert.rejects(
		run({ action: "view", entryId: "untrusted-entry-id", sessionFile: untrustedFile }),
		/configured session directories/,
	);
});

test("view accepts the home-relative sessionFile printed by search", async () => {
	const homeFile = path.join(os.homedir(), "pi-tape-history-test", "current.jsonl");
	const context = makeCtx({ cwd, sessionFile: homeFile, branch: [duplicated] });
	const search = await run({ action: "search", query: "fork", scope: "all" }, context);
	const printedFile = search.content[0].text.match(/sessionFile: (.+)/)[1];
	assert.equal(printedFile, "~/pi-tape-history-test/current.jsonl");
	const view = await run({ action: "view", entryId: duplicated.id, sessionFile: printedFile }, context);
	assert.match(view.content[0].text, /fork duplicated marker/);
});

test("scope=cwd skips full parse on mismatched header and keeps corrupt-first-line fallback", async (t) => {
	const otherCwdFile = path.join(customSessionDir, "other-cwd.jsonl");
	const corruptFallbackFile = path.join(customSessionDir, "corrupt-first-line.jsonl");
	const corruptOnlyFile = path.join(customSessionDir, "corrupt-only.jsonl");
	writeLines(otherCwdFile, [
		{ type: "session", cwd: "/tmp/pi-tape-other-project" },
		userEntry("other-cwd-entry", "cwd-header-marker other", "2026-08-01T10:05:00.000Z"),
	]);
	writeLines(corruptFallbackFile, [
		"{not valid json",
		{ type: "session", cwd },
		userEntry("corrupt-fallback-entry", "cwd-header-marker fallback", "2026-08-01T10:06:00.000Z"),
	]);
	writeLines(corruptOnlyFile, [
		"{not valid json",
		userEntry("corrupt-only-entry", "cwd-header-marker headless", "2026-08-01T10:07:00.000Z"),
	]);
	try {
		const parseMock = t.mock.method(JSON, "parse");
		const cwdSearch = await run({ action: "search", query: "cwd-header-marker", scope: "cwd" });
		assert.deepEqual(cwdSearch.details.results.map(r => r.entryId), ["corrupt-fallback-entry"]);
		const parsedInputs = parseMock.mock.calls.map(call => String(call.arguments[0]));
		assert.ok(parsedInputs.some(line => line.includes("cwd-header-marker fallback")), "corrupt first line should fall back to full parse");
		assert.ok(!parsedInputs.some(line => line.includes("cwd-header-marker other")), "mismatched cwd session should skip full parse");

		const allSearch = await run({ action: "search", query: "cwd-header-marker", scope: "all" });
		assert.deepEqual(allSearch.details.results.map(r => r.entryId), ["corrupt-only-entry", "corrupt-fallback-entry", "other-cwd-entry"]);
	} finally {
		for (const file of [otherCwdFile, corruptFallbackFile, corruptOnlyFile]) fs.rmSync(file, { force: true });
	}
});

test("scan resolves currentFile once per search instead of per entry", async (t) => {
	const manyEntries = Array.from({ length: 20 }, (_, i) =>
		userEntry(`batch-entry-${i}`, `batch-realpath-marker ${i}`, new Date(Date.parse("2026-08-01T11:00:00.000Z") + i * 1000).toISOString()));
	const manyCtx = makeCtx({ cwd, sessionFile: closedSessionFile, sessionDir: customSessionDir, branch: manyEntries, entries: manyEntries });
	const realpathMock = t.mock.method(fs.realpathSync, "native");
	const search = await run({ action: "search", query: "batch-realpath-marker", scope: "tree" }, manyCtx);
	assert.equal(search.details.total, 20);
	assert.equal(realpathMock.mock.calls.length, 1);
});

test("invalid entry timestamps degrade safely without breaking cross-session search", async () => {
	const badTimestampFile = path.join(customSessionDir, "bad-timestamp.jsonl");
	writeLines(badTimestampFile, [
		{ type: "session", cwd },
		messageEntry("bad-ts-entry", textMessage("user", "bad-ts-marker broken"), "not-a-date"),
		userEntry("good-ts-entry", "bad-ts-marker valid", "2026-08-01T12:00:00.000Z"),
	]);
	try {
		const search = await run({ action: "search", query: "bad-ts-marker", scope: "all" });
		assert.deepEqual(search.details.results.map(r => r.entryId), ["good-ts-entry", "bad-ts-entry"]);
		// No invented time: none in the details or the row, and none matches a time range.
		assert.equal(search.details.results[1].timestamp, undefined);
		assert.match(search.content[0].text, /^bad-ts-entry  user\n/m);
		const ranged = await run({ action: "search", query: "bad-ts-marker", scope: "all", end: "2026-12-31" });
		assert.deepEqual(ranged.details.results.map(r => r.entryId), ["good-ts-entry"]);
	} finally {
		fs.rmSync(badTimestampFile, { force: true });
	}
});

test("opened session outside the default store keeps its sibling sessions searchable and viewable", async () => {
	const openedDir = path.join(agentDir, "opened");
	const persist = (text) => {
		const session = SessionManager.create(cwd, openedDir);
		session.appendMessage(textMessage("user", text));
		session.appendMessage({ ...textMessage("assistant", "ok"), stopReason: "stop" });
		return session.getSessionFile();
	};
	const siblingFile = persist("opened sibling marker");
	const opened = SessionManager.open(persist("opened current marker"));
	const openedCtx = { cwd, sessionManager: opened };
	const search = await run({ action: "search", query: "opened sibling", scope: "cwd" }, openedCtx);
	assert.equal(search.details.results[0]?.sessionFile, fs.realpathSync(siblingFile));
	const view = await run({ action: "view", entryId: search.details.results[0].entryId, sessionFile: siblingFile }, openedCtx);
	assert.match(view.content[0].text, /opened sibling marker/);
});

test("search defaults to the current branch; tree takes in every branch of the Session", async () => {
	const root = userEntry("root", "branch-scope marker on both", "2026-08-01T00:00:00Z");
	const kept = userEntry("kept", "branch-scope marker kept", "2026-08-01T00:00:00Z", "root");
	const left = userEntry("left", "branch-scope marker abandoned", "2026-08-01T00:00:00Z", "root");
	const branchCtx = makeCtx({ cwd: "/work", branch: [root, kept], entries: [root, left, kept] });
	const ids = async (scope) => (await run({ action: "search", query: "branch-scope marker", scope }, branchCtx)).details.results.map((item) => item.entryId).sort();
	assert.deepEqual(await ids(undefined), ["kept", "root"]);
	assert.deepEqual(await ids("tree"), ["kept", "left", "root"]);
	await assert.rejects(ids("session"), /`scope` must be branch, tree, cwd, or all\./);
});

test.after(() => fs.rmSync(agentDir, { recursive: true, force: true }));
