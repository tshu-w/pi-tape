import "./isolated.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { createJiti } from "jiti";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { anchorEntry, makeAgentDir, makeCtx, textMessage } from "./harness.mjs";
const { executeHistory } = await createJiti(import.meta.url).import("../extensions/history.ts");

const agentDir = makeAgentDir();
const cwd = "/tmp/pi-tape-custom-session-project";
const customSessionDir = path.join(agentDir, "custom-sessions");
const externalSessionFile = path.join(agentDir, "external", "current.jsonl");
fs.mkdirSync(customSessionDir, { recursive: true });

const duplicated = {
	type: "message",
	id: "duplicate-entry-id",
	parentId: null,
	timestamp: "2026-08-01T10:00:00.000Z",
	message: textMessage("user", "fork duplicated marker", Date.parse("2026-08-01T10:00:00.000Z")),
};
const closedSessionFile = path.join(customSessionDir, "fork.jsonl");
fs.writeFileSync(closedSessionFile, [
	JSON.stringify({ type: "session", cwd }),
	JSON.stringify(duplicated),
	JSON.stringify({
		type: "message",
		id: "closed-entry-id",
		parentId: duplicated.id,
		timestamp: "2026-08-01T10:01:00.000Z",
		message: textMessage("user", "closed custom marker", Date.parse("2026-08-01T10:01:00.000Z")),
	}),
].join("\n"));

const currentEntries = [
	duplicated,
	{
		type: "message",
		id: "live-entry-id",
		parentId: duplicated.id,
		timestamp: "2026-08-01T10:02:00.000Z",
		message: textMessage("user", "live external marker", Date.parse("2026-08-01T10:02:00.000Z")),
	},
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
const tools = { tape: { execute: (_id, params, signal, _update, context) => executeHistory(params, signal, context, { entryIds: new Set(), entries: [] }) } };

test("custom session dir scans closed sessions and always includes the external current session", async () => {
	const closed = await tools.tape.execute("s1", { action: "search", query: "closed custom", scope: "cwd" }, undefined, undefined, ctx);
	assert.equal(closed.details.results[0].sessionFile, fs.realpathSync(closedSessionFile));

	const live = await tools.tape.execute("s2", { action: "search", query: "live external", scope: "all" }, undefined, undefined, ctx);
	assert.equal(live.details.results[0].sessionFile, externalSessionFile);

	const records = await tools.tape.execute("v1", { action: "search", kinds: ["compaction"], scope: "all" }, undefined, undefined, ctx);
	assert.match(records.content[0].text, /Current external session anchor/);
});

test("cross-session search body returns a complete sessionFile usable by view for duplicated fork IDs", async () => {
	const search = await tools.tape.execute("s3", { action: "search", query: "fork duplicated", scope: "all" }, undefined, undefined, ctx);
	assert.equal(search.details.total, 1);
	const result = search.details.results[0];
	assert.equal(result.sessionFile, externalSessionFile, "the live current copy is the stable preferred result");
	assert.ok(path.isAbsolute(result.sessionFile));
	assert.ok(search.content[0].text.includes(`sessionFile: ${result.sessionFile}`));

	const view = await tools.tape.execute("v2", { action: "view", entryId: duplicated.id, sessionFile: result.sessionFile }, undefined, undefined, ctx);
	assert.match(view.content[0].text, /fork duplicated marker/);
	assert.equal(view.details.sessionFile, externalSessionFile);
});

test("view rejects session-shaped JSONL outside managed session locations", async () => {
	const untrustedFile = path.join(agentDir, "outside", "untrusted.jsonl");
	fs.mkdirSync(path.dirname(untrustedFile), { recursive: true });
	fs.writeFileSync(untrustedFile, [
		JSON.stringify({ type: "session", cwd }),
		JSON.stringify({
			type: "message",
			id: "untrusted-entry-id",
			timestamp: "2026-08-01T10:04:00.000Z",
			message: textMessage("user", "untrusted marker"),
		}),
	].join("\n"));

	await assert.rejects(
		tools.tape.execute("v3", { action: "view", entryId: "untrusted-entry-id", sessionFile: untrustedFile }, undefined, undefined, ctx),
		/configured session directories/,
	);
});

test("view accepts the home-relative sessionFile printed by search", async () => {
	const homeFile = path.join(os.homedir(), "pi-tape-history-test", "current.jsonl");
	const context = makeCtx({ cwd, sessionFile: homeFile, branch: [duplicated] });
	const search = await executeHistory({ action: "search", query: "fork", scope: "all" }, undefined, context, { entryIds: new Set(), entries: [] });
	const printedFile = search.content[0].text.match(/sessionFile: (.+)/)[1];
	assert.equal(printedFile, "~/pi-tape-history-test/current.jsonl");
	const view = await executeHistory({ action: "view", entryId: duplicated.id, sessionFile: printedFile }, undefined, context, { entryIds: new Set(), entries: [] });
	assert.match(view.content[0].text, /fork duplicated marker/);
});

test("scope=cwd skips full parse on mismatched header and keeps corrupt-first-line fallback", async (t) => {
	const otherCwdFile = path.join(customSessionDir, "other-cwd.jsonl");
	const corruptFallbackFile = path.join(customSessionDir, "corrupt-first-line.jsonl");
	const corruptOnlyFile = path.join(customSessionDir, "corrupt-only.jsonl");
	fs.writeFileSync(otherCwdFile, [
		JSON.stringify({ type: "session", cwd: "/tmp/pi-tape-other-project" }),
		JSON.stringify({ type: "message", id: "other-cwd-entry", timestamp: "2026-08-01T10:05:00.000Z", message: textMessage("user", "cwd-header-marker other") }),
	].join("\n"));
	fs.writeFileSync(corruptFallbackFile, [
		"{not valid json",
		JSON.stringify({ type: "session", cwd }),
		JSON.stringify({ type: "message", id: "corrupt-fallback-entry", timestamp: "2026-08-01T10:06:00.000Z", message: textMessage("user", "cwd-header-marker fallback") }),
	].join("\n"));
	fs.writeFileSync(corruptOnlyFile, [
		"{not valid json",
		JSON.stringify({ type: "message", id: "corrupt-only-entry", timestamp: "2026-08-01T10:07:00.000Z", message: textMessage("user", "cwd-header-marker headless") }),
	].join("\n"));
	try {
		const parseMock = t.mock.method(JSON, "parse");
		const cwdSearch = await executeHistory({ action: "search", query: "cwd-header-marker", scope: "cwd" }, undefined, ctx, { entryIds: new Set(), entries: [] });
		assert.deepEqual(cwdSearch.details.results.map(r => r.entryId), ["corrupt-fallback-entry"]);
		const parsedInputs = parseMock.mock.calls.map(call => String(call.arguments[0]));
		assert.ok(parsedInputs.some(line => line.includes("cwd-header-marker fallback")), "corrupt first line should fall back to full parse");
		assert.ok(!parsedInputs.some(line => line.includes("cwd-header-marker other")), "mismatched cwd session should skip full parse");

		const allSearch = await executeHistory({ action: "search", query: "cwd-header-marker", scope: "all" }, undefined, ctx, { entryIds: new Set(), entries: [] });
		assert.deepEqual(allSearch.details.results.map(r => r.entryId), ["corrupt-only-entry", "corrupt-fallback-entry", "other-cwd-entry"]);
	} finally {
		for (const file of [otherCwdFile, corruptFallbackFile, corruptOnlyFile]) fs.rmSync(file, { force: true });
	}
});

test("scan resolves currentFile once per search instead of per entry", async (t) => {
	const manyEntries = Array.from({ length: 20 }, (_, i) => ({
		type: "message",
		id: `batch-entry-${i}`,
		timestamp: new Date(Date.parse("2026-08-01T11:00:00.000Z") + i * 1000).toISOString(),
		message: textMessage("user", `batch-realpath-marker ${i}`),
	}));
	const manyCtx = makeCtx({ cwd, sessionFile: closedSessionFile, sessionDir: customSessionDir, branch: manyEntries, entries: manyEntries });
	const realpathMock = t.mock.method(fs.realpathSync, "native");
	const search = await executeHistory({ action: "search", query: "batch-realpath-marker", scope: "tree" }, undefined, manyCtx, { entryIds: new Set(), entries: [] });
	assert.equal(search.details.total, 20);
	assert.equal(realpathMock.mock.calls.length, 1);
});

test("invalid entry timestamps degrade safely without breaking cross-session search", async () => {
	const badTimestampFile = path.join(customSessionDir, "bad-timestamp.jsonl");
	fs.writeFileSync(badTimestampFile, [
		JSON.stringify({ type: "session", cwd }),
		JSON.stringify({ type: "message", id: "bad-ts-entry", timestamp: "not-a-date", message: textMessage("user", "bad-ts-marker broken") }),
		JSON.stringify({ type: "message", id: "good-ts-entry", timestamp: "2026-08-01T12:00:00.000Z", message: textMessage("user", "bad-ts-marker valid") }),
	].join("\n"));
	try {
		const search = await executeHistory({ action: "search", query: "bad-ts-marker", scope: "all" }, undefined, ctx, { entryIds: new Set(), entries: [] });
		assert.deepEqual(search.details.results.map(r => r.entryId), ["good-ts-entry", "bad-ts-entry"]);
		// No invented time: none in the details or the row, and none matches a time range.
		assert.equal(search.details.results[1].timestamp, undefined);
		assert.match(search.content[0].text, /^bad-ts-entry  user\n/m);
		const ranged = await executeHistory({ action: "search", query: "bad-ts-marker", scope: "all", end: "2026-12-31" }, undefined, ctx, { entryIds: new Set(), entries: [] });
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
	const search = await tools.tape.execute("o1", { action: "search", query: "opened sibling", scope: "cwd" }, undefined, undefined, openedCtx);
	assert.equal(search.details.results[0]?.sessionFile, fs.realpathSync(siblingFile));
	const view = await tools.tape.execute("o2", { action: "view", entryId: search.details.results[0].entryId, sessionFile: siblingFile }, undefined, undefined, openedCtx);
	assert.match(view.content[0].text, /opened sibling marker/);
});

test.after(() => fs.rmSync(agentDir, { recursive: true, force: true }));

test("search defaults to the current branch; tree takes in every branch of the Session", async () => {
	const at = (id, text, parentId = null) => ({ type: "message", id, parentId, timestamp: "2026-08-01T00:00:00Z", message: { role: "user", content: [{ type: "text", text }], timestamp: 1 } });
	const root = at("root", "branch-scope marker on both"), kept = at("kept", "branch-scope marker kept", "root"), left = at("left", "branch-scope marker abandoned", "root");
	const ctx = makeCtx({ cwd: "/work", branch: [root, kept], entries: [root, left, kept] });
	const ids = async (scope) => (await executeHistory({ action: "search", query: "branch-scope marker", scope }, undefined, ctx, { entryIds: new Set(), entries: [] })).details.results.map((item) => item.entryId).sort();
	assert.deepEqual(await ids(undefined), ["kept", "root"]);
	assert.deepEqual(await ids("tree"), ["kept", "left", "root"]);
	await assert.rejects(ids("session"), /`scope` must be branch, tree, cwd, or all\./);
});
