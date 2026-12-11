import "./isolated.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { createJiti } from "jiti";
import { makeAgentDir, makeCtx, textMessage, writeSession } from "./harness.mjs";
const { executeHistory } = await createJiti(import.meta.url).import("../extensions/history.ts");
const exclusions = { entryIds: new Set(), entries: [] };
const cwd = "/work";
const entry = i => ({ type: "message", id: `entry-${i}`, timestamp: "2026-01-01T00:00:00Z", message: textMessage("user", "needle 中文") });
const search = (ctx, signal, scope = "all") => executeHistory({ action: "search", query: "needle", scope }, signal, ctx, exclusions);

test("in-flight disk read receives AbortSignal and preserves cancellation error", async () => {
	const root = makeAgentDir();
	const file = fs.realpathSync(writeSession(root, "a", "history.jsonl", cwd, [entry(0)]));
	const controller = new AbortController();
	const original = fs.promises.readFile;
	let received, started, release;
	const inFlight = new Promise(resolve => { started = resolve; });
	const fallback = new Promise(resolve => { release = resolve; });
	fs.promises.readFile = async function (name, options, ...rest) {
		if (name !== file) return original.call(this, name, options, ...rest);
		received = options?.signal;
		started();
		if (!received) { await fallback; return original.call(this, name, options, ...rest); }
		return new Promise((resolve, reject) => received.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError", code: "ABORT_ERR" })), { once: true }));
	};
	try {
		const pending = search(makeCtx({ cwd }), controller.signal);
		const rejection = assert.rejects(pending, /Operation cancelled\./);
		await Promise.race([inFlight, pending]);
		controller.abort();
		release();
		await rejection;
		assert.equal(received, controller.signal);
	} finally {
		release();
		fs.promises.readFile = original;
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test("abort dispatched during JSONL parsing rejects before all entries are parsed", async () => {
	const root = makeAgentDir();
	writeSession(root, "a", "history.jsonl", cwd, Array.from({ length: 8192 }, (_, i) => entry(i)));
	const controller = new AbortController();
	const parse = JSON.parse;
	let parsed = 0, scheduled;
	JSON.parse = function (...args) {
		const value = parse.apply(this, args);
		if (value?.type === "message" && value.id?.startsWith("entry-") && ++parsed === 1) scheduled = setImmediate(() => controller.abort());
		return value;
	};
	try {
		await assert.rejects(search(makeCtx({ cwd }), controller.signal), /Operation cancelled\./);
		assert.ok(parsed > 0 && parsed < 8192, `parsed ${parsed} entries`);
	} finally {
		clearImmediate(scheduled);
		JSON.parse = parse;
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test("abort dispatched during in-memory scan rejects before all entries are scanned", async () => {
	const controller = new AbortController();
	let scanned = 0, scheduled;
	const entries = Array.from({ length: 8192 }, (_, i) => {
		const e = entry(i), content = e.message.content;
		Object.defineProperty(e.message, "content", { get() { if (++scanned === 1) scheduled = setImmediate(() => controller.abort()); return content; } });
		return e;
	});
	try {
		await assert.rejects(search(makeCtx({ cwd, entries }), controller.signal, "tree"), /Operation cancelled\./);
		assert.ok(scanned > 0 && scanned < 8192, `scanned ${scanned} entries`);
	} finally { clearImmediate(scheduled); }
});

test("disk search and view preserve Unicode, malformed and blank lines, CRLF and final line", async () => {
	const root = makeAgentDir();
	const entries = [entry(0), entry(1), entry(2)];
	const file = writeSession(root, "a", "history.jsonl", cwd, entries);
	fs.writeFileSync(file, [JSON.stringify({ type: "session", cwd }), JSON.stringify(entries[0]), "", "not-json", JSON.stringify(entries[1]), JSON.stringify(entries[2])].join("\r\n"));
	try {
		const ctx = makeCtx({ cwd });
		for (const scope of ["all", "cwd"]) {
			const result = await search(ctx, undefined, scope);
			assert.equal(result.details.total, 3);
			assert.deepEqual(result.details.results.map(x => x.entryId), entries.map(x => x.id));
			assert.match(result.content[0].text, /needle 中文/);
		}
		const result = await executeHistory({ action: "view", entryId: "entry-2", sessionFile: file }, undefined, ctx, exclusions);
		assert.match(result.content[0].text, /needle 中文/);
	} finally { fs.rmSync(root, { recursive: true, force: true }); }
});
