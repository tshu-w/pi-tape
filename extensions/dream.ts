import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import {
	getAgentDir,
	type AgentEndEvent, type AgentSettledEvent, type ExtensionAPI, type ExtensionContext,
	type ToolCallEvent, type ToolCallEventResult, type TurnEndEvent,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import {
	addDone as add, changedText, type Cursors, type DreamItem, type DreamRun, type DreamSettings, dreamBatch, dreamStore, labeledText, messageBlock,
	messageText, newRunId as nextRunId, outcome, parseDreamSettings, suggestionCount, summaryText,
} from "../core/dream.js";
import { processAlive } from "../core/mutex.js";
import { isSubpath } from "./history.js";
import { editPath, memoryDir, memoryFiles, normalizePath } from "./memory.js";

export const DREAM_ENV = "PI_TAPE_DREAM";
const ENTRY_TYPE = "tape-dream", HOUR_MS = 3_600_000;
const RUNS_KEPT = 30, MAX_TURNS = 50;
const EXTENSION_DIR = path.dirname(fileURLToPath(import.meta.url)), DREAM_REQUEST = "Run the tape dream now.";

export type { Cursors };
type DreamNotice = { text?: string; failed?: boolean; summary?: string; error?: string; report?: string };

const dreamPath = (...p: string[]) => path.join(getAgentDir(), "tape", "dream", ...p);
const reportPath = (id: string) => dreamPath(`${id}.md`);
/** What the run's process wrote to stderr (Pi's extension errors among it): kept out of its report. */
const logPath = (id: string) => dreamPath(`${id}.log`);
const { readState, writeState, updateRun, lockIsFresh, writeLock, releaseLock } = dreamStore(() => dreamPath());
const readOptional = (file: string): string | null => { try { return fs.readFileSync(file, "utf-8"); } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return null; throw e; } };
const reportIds = () => { try { return fs.readdirSync(dreamPath()).filter(n => n.endsWith(".md")).map(n => n.slice(0, -3)).sort(); } catch { return []; } };

let settingsWarnings: string[] = [];
export function getDreamSettingsWarnings(): string[] { readDreamSettings(); return settingsWarnings; }

export function readDreamSettings(): DreamSettings {
	const { settings, warnings } = parseDreamSettings(getAgentDir());
	settingsWarnings = warnings;
	return settings;
}

const newRunId = (now: number) => nextRunId(now, reportIds());
const entryTime = (entry: any) => { const raw = entry?.timestamp ?? entry?.message?.timestamp; const at = typeof raw === "number" ? raw : typeof raw === "string" ? Date.parse(raw) : NaN; return Number.isNaN(at) ? undefined : at; };

const readSafe = (file: string): string | null => { try { return fs.readFileSync(file, "utf-8"); } catch { return null; } };
function forLines(raw: string, from: number, fn: (s: number, e: number, next: number) => boolean | void) {
	for (let s = from; s < raw.length; ) {
		const nl = raw.indexOf("\n", s), e = nl === -1 ? raw.length : nl, next = nl === -1 ? raw.length : nl + 1;
		if (e > s && (raw.charCodeAt(s) > 32 || raw.slice(s, e).trim()) && fn(s, e, next) === false) break;
		s = next;
	}
}

function* unread(cursors: Cursors, since: number, until: number) {
	const root = path.join(getAgentDir(), "sessions"), files: string[] = [];
	let dirs: fs.Dirent[] = [];
	try { dirs = fs.readdirSync(root, { withFileTypes: true }); } catch {}
	for (const dir of dirs) if (dir.isDirectory()) {
		const dp = path.join(root, dir.name);
		for (const name of fs.readdirSync(dp)) if (name.endsWith(".jsonl")) { const f = path.join(dp, name); try { if (fs.statSync(f).mtimeMs > since) files.push(f); } catch {} }
	}
	const seen = new Set<string>();
	for (const file of files.sort()) {
		const raw = readSafe(file);
		if (raw === null) continue;
		let pos = 0, header: any;
		forLines(raw, 0, (s, e, next) => { try { const obj = JSON.parse(raw.slice(s, e)); if (obj?.type === "session") { header = obj; pos = next; } } catch {} return false; });
		if (!header && (raw.includes('"session"') || raw.includes("\\u"))) {
			forLines(raw, 0, (s, e) => { try { const obj = JSON.parse(raw.slice(s, e)); if (obj?.type === "session") { header = obj; return false; } } catch {} });
		}
		const id = typeof header?.id === "string" ? header.id : file;
		if (seen.has(id)) continue;
		seen.add(id);
		let copied: Set<string> | undefined;
		if (typeof header?.parentSession === "string") {
			copied = new Set<string>(); const praw = readSafe(header.parentSession) ?? "";
			forLines(praw, 0, (s, e) => { try { const o = JSON.parse(praw.slice(s, e)); if (o?.type !== "session" && typeof o?.id === "string") copied!.add(o.id); } catch {} });
		}
		const target = cursors[id]; let cursor = false, scanStart = pos;
		if (target !== undefined) {
			for (let hit = raw.indexOf(target, pos); hit !== -1; hit = raw.indexOf(target, hit)) {
				const s = hit > 0 ? raw.lastIndexOf("\n", hit - 1) + 1 : 0, nl = raw.indexOf("\n", hit), e = nl === -1 ? raw.length : nl;
				try { const o = JSON.parse(raw.slice(s, e)); if (o?.type !== "session" && o?.id === target && !copied?.has(o.id)) { cursor = true; scanStart = nl === -1 ? raw.length : nl + 1; break; } } catch {}
				if (nl === -1) break;
				hit = nl + 1;
			}
			if (!cursor && raw.includes("\\")) {
				forLines(raw, pos, (s, e, next) => {
					try { const o = JSON.parse(raw.slice(s, e)); if (o?.type !== "session" && o?.id === target && !copied?.has(o.id)) { cursor = true; scanStart = next; return false; } } catch {}
				});
			}
		}
		const entries: any[] = [];
		let lastTime = -Infinity, lastId: string | undefined;
		forLines(raw, scanStart, (s, e) => {
			try {
				const o = JSON.parse(raw.slice(s, e));
				if (!o || o.type === "session" || typeof o.id !== "string" || copied?.has(o.id)) return;
				const t = entryTime(o); if (t !== undefined) lastTime = t;
				if (lastTime > until) return false;
				lastId = o.id;
				if (cursor || lastTime > since) entries.push(o);
			} catch {}
		});
		yield { sessionId: id, file, entries, last: lastId };
	}
}

function written(entry: any, summary: string | undefined): string | undefined {
	if (entry.type === "compaction") return entry.id === summary ? summaryText(String(entry.summary ?? "")) : undefined;
	if (entry.type === "custom_message") return entry.display === true ? labeledText(entry.customType, messageText(entry.content, "")) : undefined;
	return entry.type === "message" ? messageBlock(entry.message) : undefined;
}

export function dreamInput(cursors: Cursors, since: number, until: number) {
	const sources = [];
	for (const { sessionId, file, entries, last } of unread(cursors, since, until)) {
		let summary: string | undefined;
		for (let i = entries.length - 1; i >= 0; i--) if (entries[i].type === "compaction") { summary = entries[i].id; break; }
		let order = since;
		const items: DreamItem[] = [];
		for (const entry of entries) {
			const at = entryTime(entry); order = at ?? order;
			const text = written(entry, summary);
			if (text) items.push({ id: entry.id, at, order, text });
		}
		sources.push({ key: sessionId, heading: `## sessionFile=${file}`, last, items });
	}
	return dreamBatch(sources);
}

let lastCheck = Number.NEGATIVE_INFINITY;
export async function maybeStartDream(mode: string, now = Date.now(), onExit?: () => void): Promise<string> {
	if (mode !== "tui" || process.env[DREAM_ENV]) return "skip";
	const settings = readDreamSettings();
	if (!settings.enabled) return "disabled";
	const state = readState();
	if (state.lastAttempt && now - Date.parse(state.lastAttempt) < settings.minHours * HOUR_MS) return "not-due";
	if (now - lastCheck < HOUR_MS) return "checked-recently";
	lastCheck = now;
	const since = (!state.cursors && state.lastSuccess) || state.firstSince || new Date(now - settings.minHours * HOUR_MS).toISOString();
	if (state.firstSince !== since) writeState({ ...readState(), firstSince: since });
	let count = 0;
	for (const { entries } of unread(state.cursors ?? {}, Date.parse(since), now)) {
		for (const e of entries) if (e.type === "message" && e.message?.role === "user" && ++count >= settings.minMessages) break;
		if (count >= settings.minMessages) break;
	}
	if (count < settings.minMessages) return "too-few-messages";
	const id = newRunId(now);
	if (!writeLock(now, id, "acquire")) return "locked";
	const startedAt = new Date(now).toISOString();
	writeState({ ...readState(), lastAttempt: startedAt, lastRun: { id, since, startedAt, until: startedAt, done: { reports: [], changed: [], suggestions: 0 } } });
	startRun(id, settings, onExit);
	return "started";
}

function startRun(id: string, settings: DreamSettings, onExit?: () => void): void {
	const ids = reportIds();
	for (const old of ids.slice(0, Math.max(0, ids.length - (RUNS_KEPT - 1)))) { fs.rmSync(reportPath(old), { force: true }); fs.rmSync(logPath(old), { force: true }); fs.rmSync(dreamPath(old), { recursive: true, force: true }); }
	const fail = (error: unknown) => {
		const msg = (error instanceof Error ? error.message : String(error)) || "Unknown error";
		try { fs.writeFileSync(reportPath(id), `Dream failed: ${msg}\nNo changes\n`); } catch {}
		updateRun(id, run => ({ id: run.id, since: run.since, startedAt: run.startedAt, pid: run.pid, finishedAt: new Date().toISOString(), error: msg, text: outcome(add(run.done, { reports: [reportPath(run.id)], changed: [], suggestions: 0 }), msg) }));
		releaseLock(id); onExit?.();
	};
	const follow = () => {
		const run = readState().lastRun;
		if (run && run.id !== id && !run.finishedAt && run.pid && processAlive(run.pid)) return void setTimeout(follow, 5000).unref();
		onExit?.();
	};
	try {
		const out = fs.openSync(reportPath(id), "w"), err = fs.openSync(logPath(id), "w");
		const args = [process.argv[1], "-p", "--no-session", "--no-mcp", "--tools", "memory,tape", ...(settings.model ? ["--model", settings.model] : []), DREAM_REQUEST];
		const child = spawn(process.execPath, args, { cwd: os.homedir(), detached: true, stdio: ["ignore", out, err], env: { ...process.env, [DREAM_ENV]: "1" } });
		fs.closeSync(out); fs.closeSync(err);
		if (child.pid) updateRun(id, run => ({ ...run, pid: child.pid }));
		child.on("error", fail); if (onExit) child.on("exit", follow); child.unref();
	} catch (error) { fail(error); }
}

export function showDreamNotice(pi: ExtensionAPI, now = Date.now()): void {
	const run = readState().lastRun;
	if (!run || run.noticed || (!run.finishedAt && (run.pid ? processAlive(run.pid) : lockIsFresh(now)))) return;
	let error = run.finishedAt ? run.error : undefined;
	if (!run.finishedAt) {
		const answer = readOptional(reportPath(run.id)) ?? "";
		// A process that died says why on stderr, else in its answer.
		error = (readOptional(logPath(run.id)) || answer).replace(/\x1b\[[0-9;]*m/g, "").split("\n").map(l => l.trim()).filter(Boolean).slice(-3).join(" · ").slice(-300) || "the dream process exited without a result";
		try { fs.writeFileSync(reportPath(run.id), `Dream failed: ${error}\nNo changes\n${answer && `\n${answer}`}`); } catch {}
		releaseLock(run.id);
	}
	pi.appendEntry(ENTRY_TYPE, { text: run.finishedAt && run.text ? run.text : outcome(add(run.done, { reports: [reportPath(run.id)], changed: [], suggestions: 0 }), error), failed: error !== undefined } satisfies DreamNotice);
	updateRun(run.id, c => ({ id: c.id, since: c.since, startedAt: c.startedAt, pid: c.pid, noticed: true, finishedAt: c.finishedAt ?? new Date(now).toISOString(), error }));
}

export function registerDreamRenderer(pi: ExtensionAPI): void {
	pi.registerEntryRenderer?.(ENTRY_TYPE, (entry, _options, theme) => {
		const d = entry.data as DreamNotice;
		if (d.text) return new Text(d.failed ? theme.fg("error", d.text) : d.text, 1, 0);
		const parts = [d.error ? theme.fg("error", `Failed: ${d.error.replace(/\s*\n\s*/g, " ")}`) : d.summary ?? "", ...(d.error && d.summary ? [d.summary] : []), ...(d.report ? [`report: ${d.report}`] : [])];
		return new Text(`${theme.bold("Dream")}: ${parts.join(" · ")}`, 1, 0);
	});
}

let activeRun: { run: DreamRun; input: ReturnType<typeof dreamInput>; report?: string; error?: string; settled?: boolean; turns: number; turnLimit?: boolean; originals: Map<string, { label: string; content: string | null }> } | null = null;
function realTarget(file: string): string {
	try { return fs.realpathSync.native(file); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
	try { return realTarget(path.resolve(path.dirname(file), fs.readlinkSync(file))); } catch (e) { if (!["ENOENT", "EINVAL"].includes((e as NodeJS.ErrnoException).code ?? "")) throw e; }
	const parent = path.dirname(file);
	return parent === file ? file : path.join(realTarget(parent), path.basename(file));
}

export const dreamHooks = {
	sessionStart() {
		if (!process.env[DREAM_ENV]) return;
		const state = readState(), run = state.lastRun;
		if (run && !run.finishedAt) activeRun = { run, input: dreamInput(state.cursors ?? {}, Date.parse(run.since), Date.parse(run.until ?? run.startedAt)), turns: 0, originals: new Map() };
	},
	inputMessage: (text: string) => (activeRun && text === DREAM_REQUEST ? activeRun.input.content : undefined),
	promptSection() {
		if (!activeRun) return undefined;
		let files: string[] = [];
		try { files = memoryFiles(); } catch {}
		const vals: Record<string, string> = { memory: memoryDir(), files: files.length ? files.join(", ") : "none yet" };
		return fs.readFileSync(path.join(EXTENSION_DIR, "dream.md"), "utf-8").replace(/\{\{(\w+)\}\}/g, (m, k) => vals[k] ?? m);
	},
	toolCall(event: ToolCallEvent, ctx: ExtensionContext): ToolCallEventResult | undefined {
		if (!process.env[DREAM_ENV]) return undefined;
		if (event.toolName === "tape" && (event.input as { action?: unknown } | undefined)?.action === "compact") return { block: true, reason: "A dream run cannot compact the context." };
		// Memory changes go through the memory tool, which writes within the memory lock.
		if (!["memory", "tape"].includes(event.toolName)) return { block: true, reason: "A dream run may only use memory and tape." };
		const input = event.input as { action?: unknown; path?: unknown } | undefined;
		if (event.toolName !== "memory" || (input?.action !== "edit" && input?.action !== "write")) return undefined;
		if (!activeRun) return { block: true, reason: "No active dream run; memory edits cannot be backed up." };
		const target = realTarget((input.action === "edit" ? editPath : normalizePath)(memoryDir(), String(input.path ?? ""))), root = realTarget(memoryDir());
		if (!isSubpath(root, target)) return { block: true, reason: `A dream run may only edit files in ${memoryDir()}.` };
		const label = path.relative(root, target).split(path.sep).join("/");
		if (!activeRun.originals.has(target)) {
			const content = readOptional(target);
			if (content !== null) { const b = dreamPath(activeRun.run.id, label); fs.mkdirSync(path.dirname(b), { recursive: true }); fs.writeFileSync(b, content); }
			activeRun.originals.set(target, { label, content });
		}
		return undefined;
	},
	agentEnd(event: AgentEndEvent) {
		if (!activeRun) return;
		const last = event.messages.findLast(m => m?.role === "assistant");
		activeRun.report = (last?.content ?? []).filter(p => p?.type === "text").map(p => p.text).join("\n");
		activeRun.error = !last ? "the run ended without an answer" : last.stopReason === "error" || last.stopReason === "aborted" ? (last.errorMessage || `model run ${last.stopReason}`) : last.stopReason !== "stop" || !activeRun.report.trim() ? "the run ended without a complete report" : undefined;
		if (activeRun.turnLimit) activeRun.error = "the run ended turn_limit";
	},
	turnEnd(event: TurnEndEvent, ctx: ExtensionContext) { if (activeRun && event.toolResults.length && ++activeRun.turns >= MAX_TURNS) { activeRun.turnLimit = true; ctx.abort(); } },
	agentSettled(event: AgentSettledEvent) { if (activeRun && !event.aborted) activeRun.settled = true; },
	sessionShutdown() {
		if (!activeRun) return;
		const run = activeRun; activeRun = null;
		if (!run.settled && !run.turnLimit) run.error = "the dream run was interrupted";
		const { id } = run.run, changed: string[] = [];
		for (const [target, orig] of run.originals) { if (readOptional(target) === orig.content) fs.rmSync(dreamPath(id, orig.label), { force: true }); else changed.push(orig.label); }
		if (![...run.originals.values()].some(o => o.content !== null && changed.includes(o.label))) fs.rmSync(dreamPath(id), { recursive: true, force: true });
		const { error } = run, succeeded = error === undefined;
		if (!succeeded) {
			const answer = readOptional(reportPath(id)) ?? "", before = fs.existsSync(dreamPath(id)) ? `\nMemory before the run: ${dreamPath(id)}` : "";
			fs.writeFileSync(reportPath(id), `Dream failed: ${error}\n${changed.length ? changedText(changed.length) : "No changes"}${before}\n${answer && `\n${answer}`}`);
		}
		const suggestions = succeeded ? suggestionCount(run.report ?? "") : 0;
		const done = add(run.run.done, { reports: [reportPath(id)], changed, suggestions }), now = new Date(), state = readState();
		if (state.lastRun?.id !== id) return releaseLock(id);
		const cursors = succeeded ? { ...state.cursors, ...run.input.advance } : state.cursors;
		const next = succeeded && run.input.more ? newRunId(now.getTime()) : undefined;
		if (next !== undefined) {
			writeState({ ...state, cursors, lastSuccess: run.run.startedAt, lastRun: { id: next, since: run.run.since, startedAt: now.toISOString(), until: run.run.until ?? run.run.startedAt, done } });
			if (writeLock(now.getTime(), next, id)) return startRun(next, readDreamSettings());
			releaseLock(id);
			return updateRun(next, cur => ({ ...cur, finishedAt: now.toISOString(), text: outcome(done, undefined) }));
		}
		const lastRun: DreamRun = { id, since: run.run.since, startedAt: run.run.startedAt, pid: state.lastRun.pid, finishedAt: now.toISOString(), ...(error !== undefined && { error }), ...(state.lastRun.noticed ? { noticed: true } : { text: outcome(done, error) }) };
		writeState({ ...state, cursors, ...(succeeded && { lastSuccess: run.run.startedAt }), lastRun });
		releaseLock(id);
	},
};
