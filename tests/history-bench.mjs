// node tests/run.mjs --expose-gc tests/history-bench.mjs 64 sparse normal all
import "./isolated.mjs";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { performance } from "node:perf_hooks";
import { createHash } from "node:crypto";
import { createJiti } from "jiti";
import { makeAgentDir, makeCtx, textMessage } from "./harness.mjs";
const { executeHistory } = await createJiti(import.meta.url).import("../extensions/history.ts");
const [sizeArg = "32", density = "sparse", mode = "normal", scope = "all"] = process.argv.slice(2);
const mib = Number(sizeArg);
assert.ok(Number.isFinite(mib) && mib > 0 && mib <= 256);
assert.ok(["sparse", "dense"].includes(density));
assert.ok(["normal", "cancel"].includes(mode));
assert.ok(["all", "cwd"].includes(scope));
const root = makeAgentDir();
const cwd = "/synthetic-work";
const dir = path.join(root, "sessions", "synthetic");
fs.mkdirSync(dir, { recursive: true });
const file = path.join(dir, "history.jsonl");
const fd = fs.openSync(file, "w");
let count = 0, expected = 0, bytes = 0;
const hits = [];
function append(line) { bytes += fs.writeSync(fd, line + "\n"); }
try {
	append(JSON.stringify({ type: "session", cwd }));
	while (bytes < mib * 1024 * 1024) {
		const hit = density === "dense" || count % 997 === 0;
		const timestamp = new Date(Date.UTC(2026, 0, 1) + count * 1000).toISOString();
		const id = `e-${count}`;
		append(JSON.stringify({ type: "message", id, parentId: count ? `e-${count - 1}` : null, timestamp, message: textMessage("user", (hit ? "needle 中文 " : "haystack 中文 ") + "x".repeat(900), Date.parse(timestamp)) }));
		if (hit) { expected++; hits.push(id); if (hits.length > 10) hits.shift(); }
		count++;
	}
	bytes += fs.writeSync(fd, "\nnot-json");
} finally { fs.closeSync(fd); }
const ctx = makeCtx({ cwd, sessionDir: dir });
const exclusions = { entryIds: new Set(), entries: [] };
const params = { action: "search", query: "needle 中文", scope, limit: 10 };
const controller = new AbortController();
const tick = () => new Promise(resolve => setTimeout(resolve, 0));
try {
	global.gc?.();
	await tick();
	const rssBefore = process.memoryUsage().rss;
	const highWaterBeforeKiB = process.resourceUsage().maxRSS;
	let previous = performance.now(), maxGap = 0, ticks = 0;
	const heartbeat = setInterval(() => { const now = performance.now(); maxGap = Math.max(maxGap, now - previous); previous = now; ticks++; }, 1);
	const start = performance.now();
	let abortAt, timer, response, error, finished;
	const requestedMs = 5;
	if (mode === "cancel") timer = setTimeout(() => { abortAt = performance.now(); controller.abort(); }, requestedMs);
	try { response = await executeHistory(params, controller.signal, ctx, exclusions); }
	catch (e) { error = e; }
	finally { finished = performance.now(); }
	if (mode === "cancel" && abortAt === undefined) await new Promise(r => setTimeout(r, requestedMs + 1));
	await tick();
	clearInterval(heartbeat);
	clearTimeout(timer);
	const peakRssKiB = process.resourceUsage().maxRSS;
	let digest;
	if (response) {
		assert.equal(response.details.total, expected);
		assert.deepEqual(response.details.results.map(x => x.entryId), hits.slice().reverse());
		digest = createHash("sha256").update(JSON.stringify(response).replaceAll(fs.realpathSync(root), "<ROOT>").replaceAll(root, "<ROOT>")).digest("hex");
	}
	if (error) { assert.equal(mode, "cancel"); assert.match(String(error), /cancelled|AbortError|aborted/i); }
	if (mode === "normal") assert.ok(response);
	console.log(JSON.stringify({ node: process.version, platform: process.platform, arch: process.arch, mib, bytes, count, density, scope, mode, expected, outcome: error ? "rejected" : "completed", digest, elapsedMs: finished - start, maxHeartbeatGapMs: maxGap, heartbeatTicks: ticks, rssBeforeKiB: rssBefore / 1024, highWaterBeforeKiB, peakRssKiB, peakGrowthKiB: Math.max(0, peakRssKiB - highWaterBeforeKiB), abortDispatchMs: abortAt === undefined ? null : abortAt - start, abortTimerLatenessMs: abortAt === undefined ? null : Math.max(0, abortAt - start - requestedMs), abortToSettlementMs: abortAt === undefined || abortAt > finished ? null : finished - abortAt, error: error?.message }));
} finally { fs.rmSync(root, { recursive: true, force: true }); }
