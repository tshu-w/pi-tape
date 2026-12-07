import assert from "node:assert/strict";
import childProcess from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as path from "node:path";
import test from "node:test";
import { initTheme } from "@earendil-works/pi-coding-agent";
import { loadDreamModule, loadTape, makeAgentDir, textMessage, writeSession } from "./harness.mjs";

const agentDir = makeAgentDir();
const spawned = [];
childProcess.spawn = (command, args, options) => {
	const listeners = {};
	spawned.push({ command, args, options, listeners });
	return { pid: 999999, on(event, listener) { listeners[event] = listener; }, unref() {} };
};
let beforeUnlink;
const unlink = fs.unlinkSync;
fs.unlinkSync = (file) => {
	beforeUnlink?.(file);
	return unlink(file);
};
let beforeStat;
const stat = fs.statSync;
fs.statSync = (file, ...rest) => {
	beforeStat?.(file);
	return stat(file, ...rest);
};
syncBuiltinESMExports();

const dream = await loadDreamModule();
const { handlers, appended, entryRenderers } = await loadTape();
const dreamDir = path.join(agentDir, "tape", "dream");
const iso = (ms) => new Date(ms).toISOString();
const entry = (id, time, message) => ({ type: "message", id, timestamp: iso(time), message });
const tui = { mode: "tui", isIdle: () => true };
const writeSettings = (settings) => fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({ "pi-tape": { dream: settings } }));

test("dream starts only when due, after enough messages the user typed", async () => {
	const hour = 60 * 60_000;
	// In the past, so the hourly check gate leaves later tests free to start a run.
	const now = Date.now() - 3 * hour;
	writeSettings({ enabled: false, minMessages: 2 });
	assert.equal(await dream.maybeStartDream("tui", now), "disabled");

	writeSettings({ enabled: true, minMessages: 2 });
	assert.equal(await dream.maybeStartDream("print", now), "skip");
	process.env.PI_TAPE_DREAM = "1";
	assert.equal(await dream.maybeStartDream("tui", now), "skip");
	delete process.env.PI_TAPE_DREAM;

	const typed = entry("typed-1", now - 2 * 60_000, textMessage("user", "first"));
	const relayed = { type: "custom_message", id: "relayed", timestamp: iso(now - 90_000), content: '<agent-message name="main">relay</agent-message>' };
	const file = writeSession(agentDir, "--work--", "work.jsonl", "/work", [typed, relayed]);
	assert.equal(await dream.maybeStartDream("tui", now), "too-few-messages");
	assert.equal(await dream.maybeStartDream("tui", now + 60_000), "checked-recently");

	fs.appendFileSync(file, `\n${JSON.stringify(entry("typed-2", now - 60_000, textMessage("user", "second")))}\n`);
	assert.equal(await dream.maybeStartDream("tui", now + hour), "started");
	assert.equal(spawned.length, 1);
	assert.equal(spawned[0].options.env.PI_TAPE_DREAM, "1");
	assert.equal(spawned[0].options.detached, true);
	assert.ok(["-p", "--no-session", "--no-mcp"].every((arg) => spawned[0].args.includes(arg)));
	assert.equal(spawned[0].args.includes("--model"), false);
	assert.ok(fs.existsSync(path.join(dreamDir, "lock")));
	const { id } = JSON.parse(fs.readFileSync(path.join(dreamDir, "state.json"), "utf-8")).lastRun;
	assert.match(id, /^\d{4}-\d{2}-\d{2}-\d{4}$/);
	assert.ok(fs.existsSync(path.join(dreamDir, `${id}.md`)));
	assert.equal(await dream.maybeStartDream("tui", now + 2 * hour), "not-due");
});

test("a dream run edits only memory files and the next startup shows its diff once", async () => {
	const memory = path.join(agentDir, "tape", "memory");
	const index = path.join(memory, "MEMORY.md");
	fs.mkdirSync(memory, { recursive: true });
	fs.writeFileSync(index, "- old\n");
	fs.writeFileSync(path.join(memory, "kept.md"), "kept\n");
	const ctx = { cwd: agentDir };
	const call = (toolName, input) => handlers.tool_call({ type: "tool_call", toolName, toolCallId: "call", input }, ctx);

	process.env.PI_TAPE_DREAM = "1";
	try {
		handlers.session_start({ type: "session_start", reason: "startup" }, { mode: "print" });
		assert.equal(await call("edit", { path: "tape/memory/MEMORY.md" }), undefined);
		assert.equal(await call("edit", { path: `@${index}` }), undefined);
		assert.equal(await call("edit", { path: "tape/memory/my\u00A0note.md" }), undefined);
		assert.equal(await call("edit", { path: path.join(memory, "kept.md") }), undefined);
		assert.equal(await call("write", { path: path.join(memory, "topic.md") }), undefined);
		fs.symlinkSync(path.join(agentDir, "outside.md"), path.join(memory, "outside-link.md"));
		assert.equal((await call("write", { path: path.join(memory, "outside-link.md") }))?.block, true);
		assert.equal((await call("bash", { command: "touch /tmp/elsewhere" }))?.block, true);
		const running = JSON.parse(fs.readFileSync(path.join(dreamDir, "state.json"), "utf-8")).lastRun;
		assert.equal(fs.readFileSync(path.join(dreamDir, running.id, "MEMORY.md"), "utf-8"), "- old\n");
		for (const target of ["AGENTS.md", "skills/x/SKILL.md", "tape/memory/../notes.md", "/tmp/elsewhere.md"]) {
			assert.equal((await call("edit", { path: target }))?.block, true, target);
		}
		assert.equal((await call("tape", { action: "compact" }))?.block, true);
		fs.writeFileSync(index, "- new\n- see topic.md\n");
		fs.writeFileSync(path.join(memory, "topic.md"), "details\n");
		handlers.agent_end({ type: "agent_end", messages: [{ role: "assistant", stopReason: "error", errorMessage: "overloaded", content: [] }] }, ctx);
		handlers.agent_end({ type: "agent_end", messages: [{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "## Changes\n- MEMORY.md: merged\n## Suggestions\n- AGENTS.md: keep a shared rule to avoid repetition\n  - evidence: e1" }] }] }, ctx);
		handlers.agent_settled({ type: "agent_settled", aborted: false }, ctx);
		handlers.session_shutdown({ type: "session_shutdown" }, ctx);
	} finally {
		delete process.env.PI_TAPE_DREAM;
	}

	const readState = () => JSON.parse(fs.readFileSync(path.join(dreamDir, "state.json"), "utf-8"));
	const { lastRun, lastSuccess } = readState();
	assert.equal(lastSuccess, lastRun.startedAt);
	assert.deepEqual(fs.readdirSync(path.join(dreamDir, lastRun.id)), ["MEMORY.md"]);
	assert.equal(fs.readFileSync(path.join(dreamDir, lastRun.id, "MEMORY.md"), "utf-8"), "- old\n");

	handlers.session_start({ type: "session_start", reason: "startup" }, tui);
	handlers.session_start({ type: "session_start", reason: "startup" }, tui);
	assert.equal(appended.length, 1);
	assert.equal(appended[0].data.summary, "2 files changed · 1 suggestion");
	initTheme("dark", false);
	const theme = { bold: (text) => text, fg: (_color, text) => text };
	const rendered = entryRenderers["tape-dream"](appended[0], { expanded: false }, theme).render(200).map((line) => line.trimEnd()).filter(Boolean);
	assert.deepEqual(rendered, [` Dream: 2 files changed · 1 suggestion · report: ${appended[0].data.report}`]);
	assert.equal(readState().lastRun.files, undefined);
});

test("a dream run shut down before settling or after an aborted settle fails as interrupted", async () => {
	const statePath = path.join(dreamDir, "state.json");
	const { lastSuccess } = JSON.parse(fs.readFileSync(statePath, "utf-8"));
	for (const [id, settleAborted] of [["interrupted", false], ["aborted", true]]) {
		fs.writeFileSync(statePath, JSON.stringify({ lastSuccess, lastRun: { id, since: lastSuccess, startedAt: iso(Date.now()), noticed: false } }));
		process.env.PI_TAPE_DREAM = "1";
		try {
			handlers.session_start({ type: "session_start", reason: "startup" }, { mode: "print" });
			if (settleAborted) {
				handlers.agent_end({ type: "agent_end", messages: [textMessage("assistant", "partial")] }, { cwd: agentDir });
				await handlers.agent_settled({ type: "agent_settled", aborted: true }, { cwd: agentDir });
			}
			handlers.session_shutdown({ type: "session_shutdown" }, { cwd: agentDir });
		} finally {
			delete process.env.PI_TAPE_DREAM;
		}
		const state = JSON.parse(fs.readFileSync(statePath, "utf-8"));
		assert.equal(state.lastSuccess, lastSuccess);
		assert.match(state.lastRun.error, /interrupted/);
	}
});

test("a dream run that reaches 50 tool rounds stops and fails with the turn limit", async () => {
	const statePath = path.join(dreamDir, "state.json");
	const { lastSuccess } = JSON.parse(fs.readFileSync(statePath, "utf-8"));
	fs.writeFileSync(statePath, JSON.stringify({ lastSuccess, lastRun: { id: "limited", since: lastSuccess, startedAt: iso(Date.now()), noticed: false } }));
	fs.writeFileSync(path.join(dreamDir, "limited.md"), "partial report\n");
	let aborts = 0;
	const ctx = { cwd: agentDir, abort: () => aborts++ };
	const round = { type: "turn_end", entries: [], toolResults: [{ role: "toolResult" }] };
	process.env.PI_TAPE_DREAM = "1";
	try {
		handlers.session_start({ type: "session_start", reason: "startup" }, { mode: "print" });
		handlers.turn_end({ type: "turn_end", entries: [], toolResults: [] }, ctx);
		for (let i = 0; i < 49; i++) handlers.turn_end(round, ctx);
		assert.equal(aborts, 0);
		handlers.turn_end(round, ctx);
		assert.equal(aborts, 1);
		handlers.agent_end({ type: "agent_end", messages: [{ role: "assistant", stopReason: "aborted", content: [] }] }, ctx);
		await handlers.agent_settled({ type: "agent_settled", aborted: true }, ctx);
		handlers.session_shutdown({ type: "session_shutdown" }, ctx);
	} finally {
		delete process.env.PI_TAPE_DREAM;
	}
	const state = JSON.parse(fs.readFileSync(statePath, "utf-8"));
	assert.equal(state.lastSuccess, lastSuccess);
	assert.equal(state.lastRun.error, "the run ended turn_limit");
	assert.equal(fs.readFileSync(path.join(dreamDir, "limited.md"), "utf-8"), "Failed: the run ended turn_limit\nNo changes\n\npartial report\n");
});

test("dream input keeps latest summaries, all user messages, and later assistant entries", () => {
	const since = Date.parse("2026-01-01T00:00:00Z");
	const until = since + 1_000_000;
	writeSession(agentDir, "--extract--", "range.jsonl", "/w", [
		entry("before", since - 1, textMessage("user", "too old")),
		{ type: "custom_message", id: "forwarded", timestamp: iso(since + 1), content: "relay" },
		{ type: "compaction", id: "old-summary", timestamp: iso(since + 1), summary: "obsolete summary" },
		entry("assistant", since + 2, textMessage("assistant", "reply")),
		{ type: "compaction", id: "summary", timestamp: iso(since + 3), summary: "latest summary" },
		entry("later", since + 4, { role: "assistant", content: [{ type: "text", text: "中".repeat(300) }, { type: "toolCall", name: "read", arguments: { path: "x" } }] }),
		entry("long", since + 4, textMessage("user", "x".repeat(4000))),
		entry("after", until + 1, textMessage("user", "too new")),
	]);
	const input = dream.buildDreamInput(since, until);
	assert.equal(input.summaries, 1);
	assert.equal(input.entries, 1);
	assert.ok(input.text.includes("中".repeat(200)));
	assert.ok(!input.text.includes("中".repeat(201)));
	assert.match(input.text, /tool_call read \{"path":"x"\}/);
	assert.ok(!input.text.includes("obsolete summary"));
	assert.equal(input.messages, 1);
	assert.match(input.text, /latest summary/);
	assert.ok(["too old", "relay", "reply", "too new"].every((text) => !input.text.includes(text)));
	assert.ok(input.text.includes("x".repeat(4000)));
});

test("a dream process that exits without a result is shown by the session that started it", async () => {
	writeSettings({ enabled: true, minMessages: 0 });
	const statePath = path.join(dreamDir, "state.json");
	fs.writeFileSync(statePath, JSON.stringify({ lastAttempt: iso(Date.now() - 2 * 86_400_000) }));
	const shown = appended.length;
	handlers.session_start({ type: "session_start", reason: "startup" }, tui);
	for (let i = 0; i < 200 && spawned.length < 2; i++) await new Promise((resolve) => setTimeout(resolve, 10));

	const { lastRun } = JSON.parse(fs.readFileSync(statePath, "utf-8"));
	assert.equal(lastRun.pid, 999999);
	assert.equal(spawned[1].args.includes("--model"), false);
	fs.writeFileSync(path.join(dreamDir, `${lastRun.id}.md`), 'Error: Model "x/y" not found\n');
	spawned[1].listeners.exit();
	assert.equal(appended.length, shown + 1);
	assert.match(appended.at(-1).data.error, /Model "x\/y" not found/);
	assert.equal(JSON.parse(fs.readFileSync(statePath, "utf-8")).lastRun.noticed, true);
	assert.equal(fs.existsSync(path.join(dreamDir, "lock")), false);
});

test("dream settings validate types and report each invalid field", () => {
	writeSettings({ enabled: "yes", minHours: 0, minMessages: -1, model: "bare-model" });
	assert.deepEqual(dream.readDreamSettings(), { enabled: false, minHours: 24, minMessages: 30, model: undefined });
	assert.equal(dream.getDreamSettingsWarnings().length, 4);
	writeSettings({ enabled: true, minHours: 0.5, minMessages: 0, model: null });
	assert.deepEqual(dream.readDreamSettings(), { enabled: true, minHours: 0.5, minMessages: 0, model: undefined });
	assert.deepEqual(dream.getDreamSettingsWarnings(), []);
	writeSettings({ model: "provider/model" });
	assert.equal(dream.readDreamSettings().model, "provider/model");
});

test("user-role text is never excluded by an agent-looking prefix", () => {
	const since = Date.parse("2026-02-01T00:00:00Z");
	writeSession(agentDir, "--normal-role--", "role.jsonl", "/w", [
		entry("literal", since + 1, textMessage("user", '<agent-message>literal user text</agent-message>')),
		entry("empty", since + 2, textMessage("user", "")),
		entry("assistant-only", since + 3, textMessage("assistant", "assistant without a summary")),
		entry("assistant-string", since + 4, { role: "assistant", content: "plain string assistant reply", timestamp: since + 4 }),
	]);
	const input = dream.buildDreamInput(since, since + 100);
	assert.equal(input.messages, 2);
	assert.equal(input.entries, 2);
	assert.match(input.text, /literal user text/);
	assert.match(input.text, /assistant without a summary/);
	assert.match(input.text, /plain string assistant reply/);
});

test("dream input keeps the newest items within 200 KiB and names what it leaves out", () => {
	const since = Date.parse("2026-03-01T00:00:00Z");
	writeSession(agentDir, "--budget--", "budget.jsonl", "/w", Array.from({ length: 30 }, (_, i) =>
		entry(`big-${i}`, since + i + 1, textMessage("user", `${i} ${"x".repeat(10_000)}`))));
	const { text, messages } = dream.buildDreamInput(since, since + 100);
	assert.equal(messages, 20);
	assert.ok(!text.includes("entryId=big-9 ") && text.includes("entryId=big-10 "));
	assert.match(text, new RegExp(`^Omitted: the 10 oldest items, past the input limit; find them with tape\\(action='search', scope='all', end='${new Date(since + 11).toISOString()}'\\)\\.$`, "m"));
	assert.ok(text.indexOf("entryId=big-10 ") < text.indexOf("entryId=big-29 "));
});

test("a dream run that stops short of a complete report fails", async () => {
	const statePath = path.join(dreamDir, "state.json");
	const lastSuccess = "2026-12-01T00:00:00.000Z";
	for (const [id, message, error] of [
		["cut", { role: "assistant", stopReason: "length", content: [{ type: "text", text: "## Changes" }] }, "the run ended without a complete report"],
		["empty", { role: "assistant", stopReason: "stop", content: [{ type: "text", text: " " }] }, "the run ended without a complete report"],
	]) {
		fs.writeFileSync(statePath, JSON.stringify({ lastSuccess, lastRun: { id, since: lastSuccess, startedAt: iso(Date.now()), noticed: false } }));
		process.env.PI_TAPE_DREAM = "1";
		try {
			handlers.session_start({ type: "session_start", reason: "startup" }, { mode: "print" });
			handlers.agent_end({ type: "agent_end", messages: [message] }, { cwd: agentDir });
			await handlers.agent_settled({ type: "agent_settled", aborted: false }, { cwd: agentDir });
			handlers.session_shutdown({ type: "session_shutdown" }, { cwd: agentDir });
		} finally {
			delete process.env.PI_TAPE_DREAM;
		}
		const state = JSON.parse(fs.readFileSync(statePath, "utf-8"));
		assert.equal(state.lastSuccess, lastSuccess);
		assert.equal(state.lastRun.error, error);
	}
});

test("no-change and failed notices are one line with the report link", () => {
	const theme = { bold: (text) => text, fg: (_color, text) => text };
	for (const [data, line] of [
		[{ summary: "No changes", report: "/report.md" }, " Dream: No changes · report: /report.md"],
		[{ summary: "", error: "failed request", report: "/report.md" }, " Dream: Failed: failed request · report: /report.md"],
		[{ summary: "1 file changed", error: "failed request", report: "/report.md" }, " Dream: Failed: failed request · 1 file changed · report: /report.md"],
		[{ summary: "1 file changed", error: "failed request", report: "/report.md" }, " Dream: Failed: failed request · 1 file changed · report: /report.md"],
	]) {
		assert.deepEqual(entryRenderers["tape-dream"]({ data }, { expanded: false }, theme).render(200).map((text) => text.trimEnd()).filter(Boolean), [line]);
	}
});

test("a fresh lock excludes another run, while a lock older than two hours is ignored", async () => {
	const hour = 60 * 60_000;
	const now = Date.now() + 5 * hour;
	writeSettings({ enabled: true, minMessages: 0 });
	fs.writeFileSync(path.join(dreamDir, "state.json"), JSON.stringify({ lastAttempt: iso(now - 48 * hour) }));
	const lock = path.join(dreamDir, "lock");
	fs.writeFileSync(lock, "other process");
	fs.utimesSync(lock, now / 1000, now / 1000);
	assert.equal(await dream.maybeStartDream("tui", now), "locked");
	fs.utimesSync(lock, (now - 3 * hour) / 1000, (now - 3 * hour) / 1000);
	assert.equal(await dream.maybeStartDream("tui", now + hour), "started");
});

test("lock mutex excludes concurrent acquisition, recovers after crash, and preserves newer owners", async () => {
	const hour = 60 * 60_000;
	const now = Date.now() + 10 * hour;
	writeSettings({ enabled: true, minMessages: 0 });
	const statePath = path.join(dreamDir, "state.json");
	fs.writeFileSync(statePath, JSON.stringify({ lastAttempt: iso(now - 48 * hour) }));
	const lock = path.join(dreamDir, "lock");
	const mutex = `${lock}.mutex`;
	fs.writeFileSync(lock, "999999 2026-01-01T00:00:00.000Z stale-id\n");
	fs.utimesSync(lock, (now - 3 * hour) / 1000, (now - 3 * hour) / 1000);

	// Live mutex blocks concurrent acquisition and leaves the lock untouched.
	fs.mkdirSync(mutex);
	const live = path.join(mutex, `${process.pid}-live`);
	fs.writeFileSync(live, "");
	assert.equal(await dream.maybeStartDream("tui", now), "locked");
	assert.match(fs.readFileSync(lock, "utf-8"), /stale-id/);

	// Dead mutex from a crashed reclaimer is automatically recovered.
	fs.renameSync(live, path.join(mutex, "2147483647-dead"));
	assert.equal(await dream.maybeStartDream("tui", now + 2 * hour), "started");
	assert.equal(fs.existsSync(mutex), false);
	const newLockContent = fs.readFileSync(lock, "utf-8");
	assert.ok(!newLockContent.includes("stale-id"));

	// An old run shutting down cannot delete a lock owned by a newer run.
	fs.writeFileSync(statePath, JSON.stringify({ lastRun: { id: "old-id", since: iso(now), startedAt: iso(now) } }));
	process.env.PI_TAPE_DREAM = "1";
	try {
		handlers.session_start({ type: "session_start", reason: "startup" }, { mode: "print" });
		handlers.session_shutdown({ type: "session_shutdown" }, { cwd: agentDir });
	} finally {
		delete process.env.PI_TAPE_DREAM;
	}
	assert.equal(fs.readFileSync(lock, "utf-8"), newLockContent);
});

test("a holder whose mutex was reclaimed during a pause does not replace the lock", async () => {
	const hour = 60 * 60_000;
	const now = Date.now() + 16 * hour;
	const lock = path.join(dreamDir, "lock");
	const mutex = `${lock}.mutex`;
	const staleLock = `${process.pid} ${iso(now - 3 * hour)} stale\n`;
	writeSettings({ enabled: true, minMessages: 0 });
	fs.writeFileSync(path.join(dreamDir, "state.json"), JSON.stringify({ lastAttempt: iso(now - 48 * hour) }));
	fs.writeFileSync(lock, staleLock);
	fs.utimesSync(lock, (now - 3 * hour) / 1000, (now - 3 * hour) / 1000);
	const other = path.join(mutex, `${process.pid}-other`);
	let reclaimed = false;
	beforeStat = (file) => {
		if (file !== lock || reclaimed) return;
		// Another process reclaims the mutex while this one is paused after the freshness check.
		for (const name of fs.readdirSync(mutex)) unlink(path.join(mutex, name));
		fs.writeFileSync(other, "");
		reclaimed = true;
	};
	let result;
	try {
		result = await dream.maybeStartDream("tui", now);
	} finally {
		beforeStat = undefined;
	}
	assert.equal(reclaimed, true);
	assert.equal(result, "locked");
	assert.equal(fs.readFileSync(lock, "utf-8"), staleLock);
	assert.equal(fs.existsSync(`${lock}.${process.pid}.tmp`), false);
	assert.deepEqual(fs.readdirSync(mutex), [`${process.pid}-other`]);
	unlink(other);
	fs.rmdirSync(mutex);
});

test("a second stale mutex reclaimer cannot evict the first winner", async () => {
	const hour = 60 * 60_000;
	const now = Date.now() + 18 * hour;
	const lock = path.join(dreamDir, "lock");
	const mutex = `${lock}.mutex`;
	const winner = `${process.pid}-winner`;
	const stale = path.join(mutex, `${process.pid}-stale`);
	const staged = `${mutex}.winner`;
	const winnerLock = `${process.pid} ${iso(now - 3 * hour)} winner\n`;
	writeSettings({ enabled: true, minMessages: 0 });
	fs.writeFileSync(path.join(dreamDir, "state.json"), JSON.stringify({ lastAttempt: iso(now - 48 * hour) }));
	fs.mkdirSync(mutex);
	fs.writeFileSync(stale, "");
	fs.utimesSync(stale, 1, 1);
	fs.mkdirSync(staged);
	fs.writeFileSync(path.join(staged, winner), "");

	let interleaved = false;
	beforeUnlink = (file) => {
		if (file === stale) {
			// A observes the same stale mutex, wins, and is still in its critical section.
			unlink(stale);
			fs.rmdirSync(mutex);
			fs.renameSync(staged, mutex);
			fs.writeFileSync(lock, winnerLock);
			fs.utimesSync(lock, (now - 3 * hour) / 1000, (now - 3 * hour) / 1000);
			interleaved = true;
		}
	};
	let result;
	try {
		result = await dream.maybeStartDream("tui", now);
	} finally {
		beforeUnlink = undefined;
	}
	assert.equal(interleaved, true);
	assert.equal(result, "locked");
	assert.deepEqual(fs.readdirSync(mutex), [winner]);
	assert.equal(fs.readFileSync(lock, "utf-8"), winnerLock);
});

test.after(() => fs.rmSync(agentDir, { recursive: true, force: true }));
