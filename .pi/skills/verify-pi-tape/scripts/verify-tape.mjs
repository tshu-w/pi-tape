#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, "../../../..");
const LOCAL_PI = path.join(REPO_ROOT, "node_modules", ".bin", "pi");
const PI_BIN = fs.existsSync(LOCAL_PI) ? LOCAL_PI : "pi";
const EXT_DIR = path.join(REPO_ROOT, "extensions");
const EVIDENCE_BASE = "/tmp/pi-tape-verify-evidence";

function parseArgs(argv) {
	const flags = {}, multi = {};
	const pos = [];
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		if (!a.startsWith("--")) { pos.push(a); continue; }
		const key = a.slice(2);
		const next = argv[i + 1];
		if (next === undefined || next.startsWith("--")) { flags[key] = true; continue; }
		i++;
		if (key in flags) (multi[key] ??= [flags[key]]).push(next);
		flags[key] = next;
	}
	return { pos, flags, multi };
}

const getList = (flags, multi, key) => (multi[key] ? multi[key] : flags[key] !== undefined && flags[key] !== true ? [flags[key]] : []);
const readJson = (p) => JSON.parse(fs.readFileSync(p, "utf8"));
const writeJson = (p, v) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, `${JSON.stringify(v, null, 2)}\n`); };
const msgText = (content) => typeof content === "string" ? content : Array.isArray(content) ? content.filter(b => b?.type === "text").map(b => b.text).join("\n") : "";

function isoEnv(run) {
	return {
		...process.env,
		HOME: run.homeDir,
		TMPDIR: run.tmpDir,
		XDG_CONFIG_HOME: path.join(run.homeDir, ".config"),
		XDG_DATA_HOME: path.join(run.homeDir, ".local", "share"),
		XDG_STATE_HOME: path.join(run.homeDir, ".local", "state"),
		XDG_CACHE_HOME: path.join(run.homeDir, ".cache"),
		PI_CODING_AGENT_DIR: run.agentDir,
		PI_OFFLINE: "1",
		PI_SKIP_VERSION_CHECK: "1",
	};
}

function isPidAlive(pid) {
	if (!Number.isInteger(pid) || pid <= 1) return false;
	try { process.kill(pid, 0); return true; } catch { return false; }
}

function stopPid(pid) {
	if (!Number.isInteger(pid) || pid <= 1) return false;
	if (!isPidAlive(pid)) return false;
	try { process.kill(pid, "SIGTERM"); return true; } catch { return false; }
}

function pidCommandMatches(pid, needle) {
	if (!isPidAlive(pid)) return false;
	const r = spawnSync("ps", ["-p", String(pid), "-o", "command="], { encoding: "utf8" });
	return r.status === 0 && r.stdout.includes(needle);
}

function parseToolDirectives(text) {
	const out = [];
	const re = /\[TOOL:([a-zA-Z0-9_-]+):/g;
	let m;
	while ((m = re.exec(text)) !== null) {
		const start = re.lastIndex;
		if (text[start] !== "{") continue;
		let depth = 0, inStr = false, esc = false, end = -1;
		for (let i = start; i < text.length; i++) {
			const ch = text[i];
			if (inStr) {
				if (esc) esc = false;
				else if (ch === "\\") esc = true;
				else if (ch === "\"") inStr = false;
			} else if (ch === "\"") inStr = true;
			else if (ch === "{") depth++;
			else if (ch === "}" && --depth === 0) { end = i; break; }
		}
		if (end !== -1 && text[end + 1] === "]") {
			out.push({ name: m[1], arguments: text.slice(start, end + 1) });
			re.lastIndex = end + 2;
		}
	}
	return out;
}

const isMemoryPatchMsg = (m) => m?.role === "user" && msgText(m.content).includes('<memory path="MEMORY.md">');

// ---------- Local OpenAI-compatible mock LLM server ----------
function buildMockResponse(body, run) {
	const messages = Array.isArray(body.messages) ? body.messages : [];
	const systemText = messages.filter(m => m.role === "system" || m.role === "developer").map(m => msgText(m.content)).join("\n");
	const lastMsg = messages.at(-1);
	const lastText = msgText(lastMsg?.content);
	const lastUserIdx = messages.findLastIndex(m => m.role === "user" && !isMemoryPatchMsg(m));
	const lastUserText = lastUserIdx >= 0 ? msgText(messages[lastUserIdx].content) : "";
	const toolResultsSinceUser = lastUserIdx >= 0 ? messages.slice(lastUserIdx + 1).filter(m => m.role === "tool") : [];

	const usageMatch = lastUserText.match(/\[USAGE:prompt=(\d+)\]/);
	const promptTokens = usageMatch ? Number(usageMatch[1]) : Math.max(40, Math.ceil(JSON.stringify(messages).length / 4));
	const usage = { prompt_tokens: promptTokens, completion_tokens: 40, total_tokens: promptTokens + 40 };

	// 1. Compaction or Branch summary request
	if (lastText.includes("# Context compaction") || lastText.includes("# Branch summary") || systemText.includes("# Context compaction") || systemText.includes("# Branch summary")) {
		const combined = `${systemText}\n${lastText}`;
		const isBranch = combined.includes("# Branch summary");
		const focus = combined.match(/Additional focus:\s*(.+)/)?.[1]?.trim();
		const quoted = combined.match(/begins "([^"]+)"/)?.[1];
		const lines = [
			isBranch ? "Branch summary recorded by verify-mock." : "Compaction summary recorded by verify-mock.",
			...(quoted ? [`Left branch from: ${quoted}`] : []),
			...(focus ? [`Focus carried: ${focus}`] : []),
			"Preserved key decisions and markers from prior turns.",
		];
		return { text: lines.join("\n"), usage };
	}

	// 2. Dream run (detected from extensions/dream.md system prompt)
	if (systemText.includes("Memory maintenance, run unattended")) {
		const dreamInputMsg = messages.find(m => m.role === "user" && msgText(m.content).startsWith("# Dream input"));
		const dreamInputText = msgText(dreamInputMsg?.content ?? "");
		const entryId = dreamInputText.match(/### entryId=([^\s·]+)/)?.[1] ?? "seed-entry";
		const allToolResults = messages.filter(m => m.role === "tool");
		if (allToolResults.length === 0) {
			const memPath = path.join(run.memoryDir, "MEMORY.md");
			const existing = fs.existsSync(memPath) ? fs.readFileSync(memPath, "utf8") : "";
			const updated = `${existing.trimEnd()}\n- Dream consolidated note (evidence: ${entryId})\n`;
			const toolCalls = [
				{ id: "call_dream_write", name: "write", arguments: JSON.stringify({ path: memPath, content: updated }) },
				{ id: "call_dream_block_compact", name: "tape", arguments: JSON.stringify({ action: "compact" }) },
				{ id: "call_dream_block_outside", name: "write", arguments: JSON.stringify({ path: path.join(run.agentDir, "outside-blocked.md"), content: "blocked\n" }) },
			];
			return { toolCalls, usage };
		}
		const blockedCount = allToolResults.filter(m => /cannot|may only/i.test(msgText(m.content))).length;
		const report = [
			"## Changes",
			`- MEMORY.md: Consolidated verified session note (evidence: ${entryId}; blocked guard checks: ${blockedCount}).`,
			"",
			"## Suggestions",
			`- AGENTS.md: Keep verification sessions isolated in disposable dirs (evidence: ${entryId}).`,
		].join("\n");
		return { text: report, usage };
	}

	// 3. Directive-driven tool calls: [TOOL:<name>:<json>]
	const toolDirectives = parseToolDirectives(lastUserText);
	if (toolDirectives.length > 0 && toolResultsSinceUser.length === 0) {
		const toolCalls = toolDirectives.map((d, idx) => ({
			id: `call_verify_${idx + 1}`,
			name: d.name,
			arguments: d.arguments,
		}));
		return { toolCalls, usage };
	}

	if (toolResultsSinceUser.length > 0) {
		const summary = toolResultsSinceUser.map(m => msgText(m.content).slice(0, 400)).join(" | ");
		return { text: `TOOL_RESULTS_OK: ${summary}`, usage };
	}

	const replyMatch = lastUserText.match(/\[REPLY:([^\]]+)\]/);
	if (replyMatch) return { text: replyMatch[1], usage };
	return { text: `ACK: ${lastUserText.replace(/\[USAGE:[^\]]+\]/g, "").trim().slice(0, 140)}`, usage };
}

function serveMock(runDir) {
	const runFile = path.join(runDir, "run.json");
	const reqLog = path.join(runDir, "mock", "requests.jsonl");
	let seq = 0;

	const server = http.createServer((req, res) => {
		const run = readJson(runFile);
		if (req.method === "GET" && req.url === "/health") {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ ok: true, runId: run.runId, pid: process.pid, port: server.address().port, requestCount: seq }));
			return;
		}
		if (req.method === "POST" && req.url?.endsWith("/chat/completions")) {
			const chunks = [];
			req.on("data", c => chunks.push(c));
			req.on("end", () => {
				const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
				seq++;
				fs.appendFileSync(reqLog, `${JSON.stringify({ seq, timestamp: new Date().toISOString(), model: body.model, messages: body.messages, tools: (body.tools ?? []).map(t => t.function?.name ?? t.name) })}\n`);
				const planned = buildMockResponse(body, run);
				const id = `chatcmpl-verify-${seq}`, created = Math.floor(Date.now() / 1000), model = body.model ?? "tape-verify";
				if (body.stream === false) {
					res.writeHead(200, { "content-type": "application/json" });
					const message = planned.toolCalls
						? { role: "assistant", content: null, tool_calls: planned.toolCalls.map(tc => ({ id: tc.id, type: "function", function: { name: tc.name, arguments: tc.arguments } })) }
						: { role: "assistant", content: planned.text };
					res.end(JSON.stringify({ id, object: "chat.completion", created, model, choices: [{ index: 0, message, finish_reason: planned.toolCalls ? "tool_calls" : "stop" }], usage: planned.usage }));
					return;
				}
				res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
				const send = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
				if (planned.toolCalls) {
					planned.toolCalls.forEach((tc, index) => {
						send({ id, object: "chat.completion.chunk", created, model, choices: [{ index: 0, delta: { role: "assistant", tool_calls: [{ index, id: tc.id, type: "function", function: { name: tc.name, arguments: tc.arguments } }] }, finish_reason: null }] });
					});
					send({ id, object: "chat.completion.chunk", created, model, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }], usage: planned.usage });
				} else {
					send({ id, object: "chat.completion.chunk", created, model, choices: [{ index: 0, delta: { role: "assistant", content: planned.text }, finish_reason: null }] });
					send({ id, object: "chat.completion.chunk", created, model, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: planned.usage });
				}
				res.write("data: [DONE]\n\n");
				res.end();
			});
			return;
		}
		res.writeHead(404);
		res.end("Not found");
	});

	server.listen(0, "127.0.0.1", () => {
		const { port } = server.address();
		writeJson(path.join(runDir, "mock", "ready.json"), { port, pid: process.pid });
	});
	process.on("SIGTERM", () => server.close(() => process.exit(0)));
	process.on("SIGINT", () => server.close(() => process.exit(0)));
}

// ---------- Seeding helpers ----------
function writeSessionFile(file, header, entries) {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, `${[header, ...entries].map(e => JSON.stringify(e)).join("\n")}\n`);
}

function seedAssistant(text, timestamp) {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "openai-completions",
		provider: "verify-mock",
		model: "tape-verify",
		usage: { input: 120, output: 30, cacheRead: 0, cacheWrite: 0, totalTokens: 150, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		stopReason: "stop",
		timestamp,
	};
}

function seedBaseline(run) {
	const now = Date.now();
	const ts = (offsetSec) => new Date(now + offsetSec * 1000).toISOString();
	const wsSlug = `--${run.workspaceDir.replace(/^\/+/, "").replaceAll("/", "-")}--`;
	const otherSlug = "--other-project--";
	const wsSessDir = path.join(run.agentDir, "sessions", wsSlug);
	const otherSessDir = path.join(run.agentDir, "sessions", otherSlug);

	// 1. Archived session in same cwd (for scope='cwd' & Dream input)
	const archivedFile = path.join(wsSessDir, "2026-12-01_archived.jsonl");
	writeSessionFile(archivedFile, { type: "session", version: 3, id: "sess-archived-cwd", timestamp: ts(-7200), cwd: run.workspaceDir }, [
		{ type: "message", id: "arch-u1", parentId: null, timestamp: ts(-3600), message: { role: "user", content: [{ type: "text", text: "Record deployment port 9443 for staging-alpha." }], timestamp: now - 3600_000 } },
		{ type: "message", id: "arch-a1", parentId: "arch-u1", timestamp: ts(-3590), message: seedAssistant("Noted: staging-alpha uses port 9443 and canary-token-77.", now - 3590_000) },
		{ type: "message", id: "arch-u2", parentId: "arch-a1", timestamp: ts(-3500), message: { role: "user", content: [{ type: "text", text: "Remember user preference: always use concise bullet logs for release notes." }], timestamp: now - 3500_000 } },
		{ type: "message", id: "arch-a2", parentId: "arch-u2", timestamp: ts(-3490), message: seedAssistant("Confirmed: concise bullet logs for release notes.", now - 3490_000) },
	]);

	// 2. Archived session in another cwd (for scope='all')
	const otherFile = path.join(otherSessDir, "2026-12-02_other.jsonl");
	writeSessionFile(otherFile, { type: "session", version: 3, id: "sess-other-cwd", timestamp: ts(-5000), cwd: "/tmp/other-project" }, [
		{ type: "message", id: "other-u1", parentId: null, timestamp: ts(-3400), message: { role: "user", content: [{ type: "text", text: "Cross-project marker: nebula-quota-42 lives in billing." }], timestamp: now - 3400_000 } },
		{ type: "message", id: "other-a1", parentId: "other-u1", timestamp: ts(-3390), message: seedAssistant("Tracked nebula-quota-42 in billing.", now - 3390_000) },
	]);

	// 3. Active multi-turn session with multi-turn payload (for search, compaction, and /tree rewind)
	const activeFile = path.join(wsSessDir, "2026-12-10_active.jsonl");
	const pad = "Detailed context payload for compaction boundary testing. ".repeat(12);
	writeSessionFile(activeFile, { type: "session", version: 3, id: "sess-active-main", timestamp: ts(-1800), cwd: run.workspaceDir }, [
		{ type: "message", id: "act-u1", parentId: null, timestamp: ts(-1700), message: { role: "user", content: [{ type: "text", text: `First milestone: alpha-marker-101. ${pad}` }], timestamp: now - 1700_000 } },
		{ type: "message", id: "act-a1", parentId: "act-u1", timestamp: ts(-1690), message: seedAssistant(`Completed alpha-marker-101 setup. ${pad}`, now - 1690_000) },
		{ type: "message", id: "act-u2", parentId: "act-a1", timestamp: ts(-1600), message: { role: "user", content: [{ type: "text", text: `Second milestone: beta-marker-202 for rewind test. ${pad}` }], timestamp: now - 1600_000 } },
		{ type: "message", id: "act-a2", parentId: "act-u2", timestamp: ts(-1590), message: seedAssistant(`Completed beta-marker-202 analysis. ${pad}`, now - 1590_000) },
		{ type: "message", id: "act-u3", parentId: "act-a2", timestamp: ts(-1500), message: { role: "user", content: [{ type: "text", text: "Third milestone: gamma-marker-303 recent turn." }], timestamp: now - 1500_000 } },
		{ type: "message", id: "act-a3", parentId: "act-u3", timestamp: ts(-1490), message: seedAssistant("Completed gamma-marker-303 recent turn.", now - 1490_000) },
	]);

	// 4. Baseline memory files
	fs.mkdirSync(run.memoryDir, { recursive: true });
	fs.writeFileSync(path.join(run.memoryDir, "MEMORY.md"), "# Memory Index\n- Project codename: tape-atlas\n- Details in project-notes.md\n");
	fs.writeFileSync(path.join(run.memoryDir, "project-notes.md"), "# Project Notes\n- Baseline owner: verification-harness\n");

	return { archivedFile, otherFile, activeFile };
}

// ---------- Commands ----------
async function cmdLaunch(flags) {
	const runId = flags["run-id"] || `${Date.now()}-${process.pid}`;
	const runDir = path.resolve(flags["run-dir"] || `/tmp/pi-tape-verify-run-${runId}`);
	const evidenceDir = path.resolve(flags["evidence-dir"] || path.join(EVIDENCE_BASE, runId));
	const keepRecentTokens = Number(flags["keep-recent-tokens"] ?? 60);
	const compactAt = flags["compact-at"] ? Number(flags["compact-at"]) : undefined;

	const run = {
		runId,
		runDir,
		evidenceDir,
		homeDir: path.join(runDir, "home"),
		tmpDir: path.join(runDir, "tmp"),
		agentDir: path.join(runDir, "agent"),
		workspaceDir: path.join(runDir, "workspace"),
		memoryDir: path.join(runDir, "agent", "tape", "memory"),
		dreamDir: path.join(runDir, "agent", "tape", "dream"),
		mockDir: path.join(runDir, "mock"),
	};
	for (const d of [run.homeDir, run.tmpDir, run.agentDir, run.workspaceDir, run.memoryDir, run.mockDir, run.evidenceDir]) {
		fs.mkdirSync(d, { recursive: true });
	}
	fs.writeFileSync(path.join(run.mockDir, "requests.jsonl"), "");
	run.sessions = seedBaseline(run);
	writeJson(path.join(runDir, "run.json"), run);

	const mockChild = spawn(process.execPath, [fileURLToPath(import.meta.url), "--serve-mock", runDir], {
		detached: true,
		stdio: "ignore",
	});
	mockChild.unref();

	const readyPath = path.join(run.mockDir, "ready.json");
	let ready;
	for (let i = 0; i < 60; i++) {
		if (fs.existsSync(readyPath)) { ready = readJson(readyPath); break; }
		await delay(50);
	}
	if (!ready) throw new Error("Mock LLM server did not become ready.");

	run.mockPid = ready.pid;
	run.mockPort = ready.port;
	run.mockUrl = `http://127.0.0.1:${ready.port}/v1`;
	writeJson(path.join(runDir, "run.json"), run);

	const piTapeSettings = {};
	if (compactAt !== undefined) piTapeSettings.compactAt = compactAt;
	if (flags.dream) piTapeSettings.dream = { enabled: true, minHours: 24, minMessages: 2, model: "verify-mock/tape-verify" };

	writeJson(path.join(run.agentDir, "settings.json"), {
		defaultProvider: "verify-mock",
		defaultModel: "tape-verify",
		defaultThinkingLevel: "off",
		extensions: [
			"-builtin:mcp",
			"-builtin:llama.cpp",
			"-builtin:codemode",
			"-builtin:tool-search",
			EXT_DIR,
		],
		compaction: { enabled: true, keepRecentTokens, reserveTokens: 2000 },
		...(Object.keys(piTapeSettings).length ? { "pi-tape": piTapeSettings } : {}),
	});

	writeJson(path.join(run.agentDir, "models.json"), {
		providers: {
			"verify-mock": {
				baseUrl: run.mockUrl,
				api: "openai-completions",
				apiKey: "verify-mock-key",
				models: [{
					id: "tape-verify",
					name: "Tape Verify Mock",
					contextWindow: 128000,
					maxTokens: 4096,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				}],
			},
		},
	});

	// Verify mock health endpoint responds
	const health = await fetch(`http://127.0.0.1:${run.mockPort}/health`).then(r => r.json());
	if (!health.ok || health.runId !== runId) throw new Error(`Mock health check failed: ${JSON.stringify(health)}`);
	console.log(JSON.stringify(run, null, 2));
}

async function runRpcCommands(run, { sessionFile, commands, timeoutMs = 20000 }) {
	const args = ["--mode", "rpc", "--offline", "--no-skills", "--no-prompt-templates", "--no-themes", "--no-context-files", "--agent-dir", run.agentDir];
	if (sessionFile) args.push("--session", sessionFile);
	else args.push("--no-session");

	const child = spawn(PI_BIN, args, { cwd: run.workspaceDir, env: isoEnv(run), stdio: ["pipe", "pipe", "pipe"] });
	const records = [], stderrChunks = [];
	let buf = "";
	const waiters = [];
	const notify = (rec) => {
		for (let i = waiters.length - 1; i >= 0; i--) {
			if (waiters[i].pred(rec)) { const w = waiters.splice(i, 1)[0]; clearTimeout(w.timer); w.resolve(rec); }
		}
	};
	const waitFor = (pred, label) => new Promise((resolve, reject) => {
		const hit = records.find(pred);
		if (hit) return resolve(hit);
		const timer = setTimeout(() => reject(new Error(`RPC timeout waiting for ${label}; stderr=${Buffer.concat(stderrChunks).toString("utf8")}`)), timeoutMs);
		waiters.push({ pred, resolve, timer });
	});

	child.stdout.on("data", (chunk) => {
		buf += chunk.toString("utf8");
		let idx;
		while ((idx = buf.indexOf("\n")) !== -1) {
			const line = buf.slice(0, idx).replace(/\r$/, "");
			buf = buf.slice(idx + 1);
			if (!line) continue;
			const rec = JSON.parse(line);
			records.push(rec);
			notify(rec);
		}
	});
	child.stderr.on("data", c => stderrChunks.push(c));

	const send = (obj) => child.stdin.write(`${JSON.stringify(obj)}\n`);
	const outputs = [];
	try {
		for (let i = 0; i < commands.length; i++) {
			const cmd = { id: `req-${i + 1}`, ...commands[i] };
			const startIdx = records.length;
			send(cmd);
			const resp = await waitFor(r => r.type === "response" && r.id === cmd.id, `response ${cmd.type}`);
			let settled;
			if (cmd.type === "prompt" && resp.success && resp.data?.disposition === "started") {
				settled = await waitFor(r => r.type === "agent_settled" && records.indexOf(r) >= startIdx, "agent_settled");
			}
			outputs.push({ command: cmd, response: resp, events: records.slice(startIdx) });
			void settled;
		}
	} finally {
		child.stdin.end();
		await Promise.race([new Promise(r => child.once("exit", r)), delay(3000)]);
		if (child.exitCode === null && child.pid) stopPid(child.pid);
	}
	return { outputs, stderr: Buffer.concat(stderrChunks).toString("utf8") };
}

async function cmdDoctor(flags) {
	const runDir = path.resolve(flags["run-dir"]);
	const run = readJson(path.join(runDir, "run.json"));
	const checks = {};

	const piVer = spawnSync(PI_BIN, ["--version"], { encoding: "utf8", env: isoEnv(run) });
	checks.piBin = PI_BIN;
	checks.piVersion = piVer.stdout.trim();
	checks.piOk = piVer.status === 0;

	const health = await fetch(`http://127.0.0.1:${run.mockPort}/health`).then(r => r.json()).catch(e => ({ ok: false, error: String(e) }));
	checks.mockHealthy = Boolean(health.ok && health.runId === run.runId && health.pid === run.mockPid);
	checks.mock = health;

	const realHome = process.env.HOME;
	checks.isolatedAgentDir = !run.agentDir.startsWith(`${realHome}/`) && fs.existsSync(path.join(run.agentDir, "settings.json"));
	checks.seededMemory = fs.existsSync(path.join(run.memoryDir, "MEMORY.md"));
	checks.seededSessions = Object.values(run.sessions).every(f => fs.existsSync(f));

	// Read-only RPC boot probe: confirm pi loads pi-tape extension and selects verify-mock/tape-verify
	const probe = await runRpcCommands(run, { commands: [{ type: "get_state" }] });
	const state = probe.outputs[0]?.response?.data;
	checks.rpcBootOk = Boolean(probe.outputs[0]?.response?.success && state?.model?.provider === "verify-mock" && state?.model?.id === "tape-verify");
	checks.activeModel = state?.model ? `${state.model.provider}/${state.model.id}` : null;

	const ok = checks.piOk && checks.mockHealthy && checks.isolatedAgentDir && checks.seededMemory && checks.seededSessions && checks.rpcBootOk;
	console.log(JSON.stringify({ ok, runId: run.runId, runDir: run.runDir, evidenceDir: run.evidenceDir, checks }, null, 2));
	if (!ok) process.exit(1);
}

async function cmdRpc(flags, multi) {
	const run = readJson(path.join(path.resolve(flags["run-dir"]), "run.json"));
	const reqLogPath = path.join(run.mockDir, "requests.jsonl");
	const reqBefore = fs.readFileSync(reqLogPath, "utf8").split("\n").filter(Boolean).length;

	const commands = [{ type: "get_state" }];
	for (const p of getList(flags, multi, "prompt")) commands.push({ type: "prompt", message: p });
	if (flags.compact !== undefined) {
		commands.push({ type: "compact", ...(flags.compact !== true ? { customInstructions: flags.compact } : {}) });
	}
	if (flags["after-prompt"]) commands.push({ type: "prompt", message: flags["after-prompt"] });
	commands.push({ type: "get_messages" }, { type: "get_entries" });

	const sessionFile = flags.session ? path.resolve(flags.session) : undefined;
	const result = await runRpcCommands(run, { sessionFile, commands });
	const allReqs = fs.readFileSync(reqLogPath, "utf8").split("\n").filter(Boolean).map(l => JSON.parse(l));
	const newReqs = allReqs.slice(reqBefore);

	const summary = {
		runId: run.runId,
		sessionFile: sessionFile ?? null,
		steps: result.outputs.map(o => ({
			command: o.command.type,
			success: o.response.success,
			error: o.response.error,
			toolExecutions: o.events
				.filter(e => e.type === "tool_execution_end")
				.map(e => ({ toolName: e.toolName, isError: e.isError, text: msgText(e.result?.content) })),
			assistantTexts: o.events
				.filter(e => e.type === "message_end" && e.message?.role === "assistant")
				.map(e => msgText(e.message.content)).filter(Boolean),
			assistantErrors: o.events
				.filter(e => e.type === "message_end" && e.message?.role === "assistant" && e.message?.stopReason === "error")
				.map(e => e.message.errorMessage || "assistant error"),
			compactions: o.events.filter(e => e.type === "compaction_end" || e.type === "auto_compaction_end"),
			responseData: ["get_state", "compact"].includes(o.command.type) ? o.response.data : undefined,
		})),
		finalMessageCount: result.outputs.at(-2)?.response?.data?.messages?.length ?? null,
		finalEntryCount: result.outputs.at(-1)?.response?.data?.entries?.length ?? null,
		llmRequests: newReqs,
		stderr: result.stderr || undefined,
	};

	if (flags.capture) {
		const outPath = path.isAbsolute(flags.capture) ? flags.capture : path.join(run.evidenceDir, flags.capture);
		writeJson(outPath, summary);
	}
	console.log(JSON.stringify(summary, null, 2));
}

async function cmdRewind(flags) {
	const run = readJson(path.join(path.resolve(flags["run-dir"]), "run.json"));
	const sessionFile = path.resolve(flags.session || run.sessions.activeFile);
	const targetId = flags["target-id"];
	if (!targetId) throw new Error("--target-id is required");

	// Set isolated env before importing pi-coding-agent so getAgentDir() uses run.agentDir
	Object.assign(process.env, isoEnv(run));
	const reqLogPath = path.join(run.mockDir, "requests.jsonl");
	const reqBefore = fs.readFileSync(reqLogPath, "utf8").split("\n").filter(Boolean).length;

	const { createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager } = await import("@earendil-works/pi-coding-agent");
	const settingsManager = SettingsManager.create(run.workspaceDir, run.agentDir);
	const resourceLoader = new DefaultResourceLoader({
		cwd: run.workspaceDir,
		agentDir: run.agentDir,
		settingsManager,
		noExtensions: true,
		additionalExtensionPaths: [EXT_DIR],
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
	});
	await resourceLoader.reload();
	const sessionManager = SessionManager.open(sessionFile);
	const { session } = await createAgentSession({
		cwd: run.workspaceDir,
		agentDir: run.agentDir,
		thinkingLevel: "off",
		resourceLoader,
		sessionManager,
		settingsManager,
	});
	await session.bindExtensions({});

	const beforeBranchIds = sessionManager.getBranch().map(e => e.id);
	const navResult = await session.navigateTree(targetId, {
		summarize: Boolean(flags.summarize),
		...(flags.instructions ? { customInstructions: flags.instructions } : {}),
	});
	const afterBranch = sessionManager.getBranch();
	session.dispose();

	const newReqs = fs.readFileSync(reqLogPath, "utf8").split("\n").filter(Boolean).map(l => JSON.parse(l)).slice(reqBefore);
	const summary = {
		runId: run.runId,
		sessionFile,
		targetId,
		beforeBranchIds,
		afterBranchIds: afterBranch.map(e => e.id),
		branchSummaryEntries: afterBranch.filter(e => e.type === "branch_summary"),
		navResult,
		llmRequests: newReqs,
	};
	if (flags.capture) {
		const outPath = path.isAbsolute(flags.capture) ? flags.capture : path.join(run.evidenceDir, flags.capture);
		writeJson(outPath, summary);
	}
	console.log(JSON.stringify(summary, null, 2));
}

async function runShortTui(run, { sessionFile, waitUntil, timeoutMs = 15000 }) {
	// macOS /usr/bin/script fails with EOPNOTSUPP on socketpair/FIFO stdin, but accepts a POSIX pipe(2) (ENOTTY).
	// Record explicit positive PIDs for sleep + script so teardown stops only what we spawned.
	const pidFile = path.join(run.tmpDir, `tui-${Date.now()}-${Math.random().toString(16).slice(2)}.pids`);
	const logFile = path.join(run.tmpDir, `tui-${Date.now()}-${Math.random().toString(16).slice(2)}.log`);
	const piArgs = [PI_BIN, "--offline", "--no-skills", "--no-prompt-templates", "--no-themes", "--no-context-files", "--agent-dir", run.agentDir];
	if (sessionFile) piArgs.push("--session", sessionFile);
	else piArgs.push("--no-session");

	const shellCmd = 'pidfile="$1"; shift; (sleep 30 & sp=$!; echo "sleep:$sp" >> "$pidfile"; wait $sp) | (echo "script:$$" >> "$pidfile"; exec /usr/bin/script -q /dev/null "$@")';
	const logFd = fs.openSync(logFile, "w");
	const child = spawn("/bin/sh", ["-c", shellCmd, "--", pidFile, ...piArgs], {
		cwd: run.workspaceDir,
		env: { ...isoEnv(run), TERM: "xterm-256color" },
		stdio: ["ignore", logFd, logFd],
	});

	const deadline = Date.now() + timeoutMs;
	let matched = false;
	try {
		while (Date.now() < deadline) {
			if (waitUntil()) { matched = true; break; }
			if (child.exitCode !== null) break;
			await delay(100);
		}
		if (matched) await delay(250);
	} finally {
		const pids = fs.existsSync(pidFile)
			? fs.readFileSync(pidFile, "utf8").split("\n").filter(Boolean).map(l => Number(l.split(":")[1]))
			: [];
		for (const pid of pids) stopPid(pid);
		if (child.exitCode === null && child.pid) stopPid(child.pid);
		await Promise.race([new Promise(r => child.once("exit", r)), delay(2000)]);
		try { fs.closeSync(logFd); } catch {}
		fs.rmSync(pidFile, { force: true });
	}
	const output = fs.existsSync(logFile) ? fs.readFileSync(logFile, "utf8") : "";
	fs.rmSync(logFile, { force: true });
	return { matched, exitCode: child.exitCode, outputTail: output.slice(-600) };
}

async function cmdDream(flags) {
	const run = readJson(path.join(path.resolve(flags["run-dir"]), "run.json"));
	const settingsPath = path.join(run.agentDir, "settings.json");
	const settings = readJson(settingsPath);
	settings["pi-tape"] = {
		...(settings["pi-tape"] ?? {}),
		dream: {
			enabled: true,
			minHours: Number(flags["min-hours"] ?? 24),
			minMessages: Number(flags["min-messages"] ?? 2),
			model: "verify-mock/tape-verify",
		},
	};
	writeJson(settingsPath, settings);

	const statePath = path.join(run.dreamDir, "state.json");
	const lockPath = path.join(run.dreamDir, "lock");
	const result = { runId: run.runId, dreamDir: run.dreamDir };

	if (flags.trigger) {
		const tui = await runShortTui(run, {
			sessionFile: flags.session ? path.resolve(flags.session) : run.sessions.activeFile,
			waitUntil: () => fs.existsSync(statePath) && Boolean(readJson(statePath).lastRun?.pid),
			timeoutMs: Number(flags["wait-ms"] ?? 15000),
		});
		result.triggerTui = { matched: tui.matched, exitCode: tui.exitCode };

		// Wait for detached dream child process to finish and release lock
		const waitDeadline = Date.now() + Number(flags["wait-ms"] ?? 25000);
		while (Date.now() < waitDeadline) {
			if (fs.existsSync(statePath)) {
				const st = readJson(statePath);
				if (st.lastRun?.finishedAt && !fs.existsSync(lockPath)) break;
			}
			await delay(150);
		}
	}

	if (flags.notice) {
		const noticeSession = flags.session ? path.resolve(flags.session) : run.sessions.activeFile;
		const tui = await runShortTui(run, {
			sessionFile: noticeSession,
			waitUntil: () => fs.existsSync(statePath) && readJson(statePath).lastRun?.noticed === true,
			timeoutMs: Number(flags["wait-ms"] ?? 15000),
		});
		result.noticeTui = { matched: tui.matched, exitCode: tui.exitCode };
		const entries = fs.readFileSync(noticeSession, "utf8").split("\n").filter(Boolean).map(l => JSON.parse(l));
		result.dreamNoticeEntries = entries.filter(e => e.type === "custom" && e.customType === "tape-dream");
	}

	if (fs.existsSync(statePath)) {
		result.state = readJson(statePath);
		const id = result.state.lastRun?.id;
		if (id && fs.existsSync(path.join(run.dreamDir, `${id}.md`))) {
			result.reportPath = path.join(run.dreamDir, `${id}.md`);
			result.report = fs.readFileSync(result.reportPath, "utf8");
		}
		if (id && fs.existsSync(path.join(run.dreamDir, id))) {
			result.backupFiles = fs.readdirSync(path.join(run.dreamDir, id));
		}
	}
	result.lockExists = fs.existsSync(lockPath);
	result.memoryIndex = fs.readFileSync(path.join(run.memoryDir, "MEMORY.md"), "utf8");
	result.outsideBlockedExists = fs.existsSync(path.join(run.agentDir, "outside-blocked.md"));

	if (flags.capture) {
		const outPath = path.isAbsolute(flags.capture) ? flags.capture : path.join(run.evidenceDir, flags.capture);
		writeJson(outPath, result);
	}
	console.log(JSON.stringify(result, null, 2));
}

function cmdInspect(flags) {
	const run = readJson(path.join(path.resolve(flags["run-dir"]), "run.json"));
	const out = { runId: run.runId };
	if (flags.requests) out.requests = fs.readFileSync(path.join(run.mockDir, "requests.jsonl"), "utf8").split("\n").filter(Boolean).map(l => JSON.parse(l));
	if (flags.memory) {
		out.memory = Object.fromEntries(fs.readdirSync(run.memoryDir).sort().map(f => [f, fs.readFileSync(path.join(run.memoryDir, f), "utf8")]));
	}
	if (flags.dream && fs.existsSync(run.dreamDir)) {
		out.dreamFiles = fs.readdirSync(run.dreamDir).sort();
		const sp = path.join(run.dreamDir, "state.json");
		if (fs.existsSync(sp)) out.dreamState = readJson(sp);
	}
	if (flags.session) {
		out.sessionEntries = fs.readFileSync(path.resolve(flags.session), "utf8").split("\n").filter(Boolean).map(l => JSON.parse(l));
	}
	console.log(JSON.stringify(out, null, 2));
}

function cmdCleanup(flags) {
	const runDir = path.resolve(flags["run-dir"]);
	const runFile = path.join(runDir, "run.json");
	if (!fs.existsSync(runFile)) {
		console.log(JSON.stringify({ cleaned: false, reason: "run.json not found", runDir }, null, 2));
		return;
	}
	const run = readJson(runFile);
	const stopped = [];
	if (pidCommandMatches(run.mockPid, runDir) && stopPid(run.mockPid)) stopped.push({ role: "mock", pid: run.mockPid });

	const dreamStatePath = path.join(run.dreamDir, "state.json");
	if (fs.existsSync(dreamStatePath)) {
		const dreamPid = readJson(dreamStatePath)?.lastRun?.pid;
		if (pidCommandMatches(dreamPid, "Run the tape dream now.") && stopPid(dreamPid)) stopped.push({ role: "dream", pid: dreamPid });
	}

	fs.rmSync(runDir, { recursive: true, force: true });
	const evidenceExists = fs.existsSync(run.evidenceDir);
	const evidenceFiles = evidenceExists ? fs.readdirSync(run.evidenceDir).sort() : [];
	console.log(JSON.stringify({ cleaned: true, runDir, stopped, evidenceDir: run.evidenceDir, evidenceExists, evidenceFiles }, null, 2));
}

const { pos, flags, multi } = parseArgs(process.argv.slice(2));
if (flags["serve-mock"]) {
	serveMock(path.resolve(flags["serve-mock"]));
} else {
	const cmd = pos[0];
	if (cmd === "launch") await cmdLaunch(flags);
	else if (cmd === "doctor") await cmdDoctor(flags);
	else if (cmd === "rpc") await cmdRpc(flags, multi);
	else if (cmd === "rewind") await cmdRewind(flags);
	else if (cmd === "dream") await cmdDream(flags);
	else if (cmd === "inspect") cmdInspect(flags);
	else if (cmd === "cleanup") cmdCleanup(flags);
	else {
		console.error("Usage: verify-tape.mjs <launch|doctor|rpc|rewind|dream|inspect|cleanup> [options]");
		process.exit(2);
	}
}
