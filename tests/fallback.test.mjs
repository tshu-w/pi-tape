import "./isolated.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { loadTape, makeAgentDir, textMessage } from "./harness.mjs";

makeAgentDir();

async function fixture(response = new Error("Provider failed")) {
	const session = SessionManager.inMemory("/work");
	session.appendMessage(textMessage("user", "old".repeat(10000)));
	session.appendMessage(textMessage("assistant", "done"));
	const kept = session.appendMessage(textMessage("user", "next"));
	const { handlers, tools } = await loadTape({ compaction: { keepRecentTokens: 1 }, retry: { enabled: false } });
	const controller = new AbortController();
	const calls = [], warnings = [], requests = [];
	const ctx = {
		cwd: "/work", sessionManager: session, model: {}, mode: "print", hasUI: false, signal: controller.signal,
		getContextUsage: () => ({ tokens: 1000 }), isIdle: () => true, hasPendingMessages: () => false,
		ui: { notify(message) { warnings.push(message); } },
		compact(options) { calls.push(options); },
		modelRegistry: { streamSimple(_model, _context, options) {
			requests.push(options);
			return { result: async () => { if (response instanceof Error) throw response; return response; } };
		} },
	};
	const nativeEvent = (reason = "manual") => ({
		reason, signal: controller.signal, branchEntries: session.getBranch(),
		preparation: { settings: { keepRecentTokens: 1 }, tokensBefore: 1000, fileOps: { read: new Set(), written: new Set(), edited: new Set() }, firstKeptEntryId: kept },
	});
	const failTurn = async () => {
		await tools.tape.execute("compact", { action: "compact" }, undefined, undefined, ctx);
		const projection = session.buildSessionProjection();
		assert.equal(await handlers.turn_end({ outcome: "completed", entries: [], context: { contextEntries: projection.entries, contextMessages: projection.messages } }, ctx), undefined);
	};
	return { handlers, ctx, session, controller, calls, warnings, requests, nativeEvent, failTurn };
}

test("manual and threshold summary failures yield to core without an extra error notice", async () => {
	for (const response of [new Error("Provider failed"), { stopReason: "length", content: [] }, { stopReason: "stop", content: [{ type: "toolCall", name: "read" }] }, { stopReason: "stop", content: [] }]) {
		for (const reason of ["manual", "threshold"]) {
			const f = await fixture(response);
			assert.equal(await f.handlers.session_before_compact(f.nativeEvent(reason), f.ctx), undefined);
			assert.equal(f.requests.length, 1);
			assert.equal(f.requests[0].disableContinuation, true);
			assert.deepEqual(f.warnings, []);
			await f.handlers.agent_settled({ aborted: false }, f.ctx);
			assert.equal(f.calls.length, 0);
		}
	}
});

test("cancelled and model-less summaries never fall back", async () => {
	for (const mode of ["signal", "response", "model"]) {
		for (const entry of ["native", "turn"]) {
			const f = await fixture(mode === "response" ? { stopReason: "aborted", content: [] } : undefined);
			if (mode === "signal") f.controller.abort();
			if (mode === "model") f.ctx.model = undefined;
			if (entry === "native") assert.deepEqual(await f.handlers.session_before_compact(f.nativeEvent(), f.ctx), { cancel: true });
			else await f.failTurn();
			await f.handlers.agent_settled({ aborted: false }, f.ctx);
			assert.equal(f.calls.length, 0);
			assert.equal(f.warnings.length, mode === "model" ? 1 : 0);
		}
	}
});

test("turn-end records one fallback and settled waits for exactly one core completion", async () => {
	for (const outcome of ["onComplete", "onError"]) {
		const f = await fixture();
		await f.failTurn();
		await f.failTurn();
		assert.equal(f.requests.length, 1);
		assert.equal(f.calls.length, 0);
		assert.deepEqual(f.warnings, []);
		let settled = false;
		const waiting = f.handlers.agent_settled({ aborted: false }, f.ctx).then(() => { settled = true; });
		assert.equal(f.calls.length, 1);
		await Promise.resolve();
		assert.equal(settled, false);
		assert.equal(await f.handlers.session_before_compact(f.nativeEvent(), f.ctx), undefined);
		assert.equal(f.requests.length, 1, "the explicit fallback skips tape once");
		f.calls[0][outcome](outcome === "onError" ? new Error("Core failed") : {});
		await waiting;
		await f.handlers.agent_settled({ aborted: false }, f.ctx);
		assert.equal(f.calls.length, 1);
		assert.deepEqual(f.warnings, [], "core owns its failure notification");
	}
});

test("natural compaction consumes pending fallback without calling compact at settled", async () => {
	for (const reason of ["manual", "threshold", "overflow"]) {
		const f = await fixture();
		await f.failTurn();
		assert.equal(await f.handlers.session_before_compact(f.nativeEvent(reason), f.ctx), undefined);
		await f.handlers.session_compact_failed({ reason, aborted: false }, f.ctx);
		await f.handlers.agent_settled({ aborted: false }, f.ctx);
		assert.equal(f.requests.length, 1);
		assert.equal(f.calls.length, 0);
	}
});

test("busy or queued work delays fallback without repeating the appended summary", async () => {
	const f = await fixture();
	await f.failTurn();
	f.ctx.isIdle = () => false;
	await f.handlers.agent_settled({ aborted: false }, f.ctx);
	f.ctx.isIdle = () => true;
	f.ctx.hasPendingMessages = () => true;
	await f.handlers.agent_settled({ aborted: false }, f.ctx);
	assert.equal(f.calls.length, 0);
	f.session.appendMessage(textMessage("user", "queued work"));
	await f.failTurn();
	assert.equal(f.requests.length, 1);
	f.ctx.hasPendingMessages = () => false;
	const waiting = f.handlers.agent_settled({ aborted: false }, f.ctx);
	assert.equal(f.calls.length, 1);
	f.calls[0].onComplete({});
	await waiting;
});

test("cancellation, lifecycle changes, interception and intervening compaction clear pending fallback", async () => {
	for (const clear of [
		async f => f.handlers.agent_settled({ aborted: true }, f.ctx),
		async f => f.controller.abort(),
		async f => f.handlers.session_tree({}, f.ctx),
		async f => f.handlers.session_start({}, f.ctx),
		async f => f.handlers.session_shutdown({}, f.ctx),
		async f => f.handlers.session_compact({}, f.ctx),
		async f => f.handlers.session_compact_failed({ aborted: true, reason: "threshold" }, f.ctx),
		async f => f.session.appendCompaction("Another summary", f.session.getLeafId(), 1000),
		async f => { f.ctx.sessionManager = SessionManager.inMemory("/another-session"); },
	]) {
		const f = await fixture();
		await f.failTurn();
		await clear(f);
		await f.handlers.agent_settled({ aborted: false }, f.ctx);
		assert.equal(f.calls.length, 0);
	}
});

test("a branch switch while the summary is awaiting failure cannot rearm fallback", async () => {
	const f = await fixture();
	let reject;
	f.ctx.modelRegistry.streamSimple = () => ({ result: () => new Promise((_resolve, fail) => { reject = fail; }) });
	const turn = f.failTurn();
	await new Promise(setImmediate);
	assert.equal(typeof reject, "function");
	await f.handlers.session_tree({}, f.ctx);
	reject(new Error("Late failure"));
	await turn;
	await f.handlers.agent_settled({ aborted: false }, f.ctx);
	assert.equal(f.calls.length, 0);
});

test("synchronous compact failure is reported and clears the one-shot handoff", async () => {
	const f = await fixture();
	let calls = 0;
	f.ctx.compact = () => { calls++; throw new Error("Cannot start compaction"); };
	await f.failTurn();
	await f.handlers.agent_settled({ aborted: false }, f.ctx);
	await f.handlers.agent_settled({ aborted: false }, f.ctx);
	assert.equal(calls, 1);
	assert.deepEqual(f.warnings, ["Compaction failed: Cannot start compaction"]);
});
