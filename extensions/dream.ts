import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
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
import { isSubpath } from "./history.js";
import { editPath, memoryDir, memoryFiles, normalizePath } from "./memory.js";

export const DREAM_ENV = "PI_TAPE_DREAM";
const ENTRY_TYPE = "tape-dream", HOUR_MS = 3_600_000, LOCK_STALE_MS = 2 * HOUR_MS, MUTEX_STALE_MS = 10_000;
const RUNS_KEPT = 30, MAX_TURNS = 50, INPUT_BYTES = 200 * 1024;
const EXTENSION_DIR = path.dirname(fileURLToPath(import.meta.url)), DREAM_REQUEST = "Run the tape dream now.";

export type Cursors = Record<string, string>;
type Done = { reports: string[]; changed: string[]; suggestions: number };
type DreamRun = { id: string; since: string; startedAt: string; until?: string; done?: Done; pid?: number; finishedAt?: string; noticed?: boolean; error?: string; text?: string };
type DreamState = { lastAttempt?: string; lastSuccess?: string; firstSince?: string; lastRun?: DreamRun; cursors?: Cursors };
type DreamSettings = { enabled: boolean; minHours: number; minMessages: number; model?: string };
type DreamNotice = { text?: string; failed?: boolean; summary?: string; error?: string; report?: string };

const dreamPath = (...p: string[]) => path.join(getAgentDir(), "tape", "dream", ...p);
const reportPath = (id: string) => dreamPath(`${id}.md`);
const readOptional = (file: string): string | null => { try { return fs.readFileSync(file, "utf-8"); } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return null; throw e; } };
const reportIds = () => { try { return fs.readdirSync(dreamPath()).filter(n => n.endsWith(".md")).map(n => n.slice(0, -3)).sort(); } catch { return []; } };

let settingsWarnings: string[] = [];
export function getDreamSettingsWarnings(): string[] { readDreamSettings(); return settingsWarnings; }

export function readDreamSettings(): DreamSettings {
	settingsWarnings = [];
	const out: DreamSettings = { enabled: false, minHours: 24, minMessages: 30, model: undefined };
	let section: any;
	try { section = JSON.parse(fs.readFileSync(path.join(getAgentDir(), "settings.json"), "utf-8"))?.["pi-tape"]?.dream; } catch {}
	if (section === undefined) return out;
	if (!section || typeof section !== "object" || Array.isArray(section)) { settingsWarnings.push("Invalid pi-tape.dream; using defaults."); return out; }
	for (const [key, ok] of [
		["enabled", (v: any) => typeof v === "boolean"], ["minHours", (v: any) => typeof v === "number" && Number.isFinite(v) && v > 0],
		["minMessages", (v: any) => Number.isInteger(v) && v >= 0], ["model", (v: any) => v === null || (typeof v === "string" && /^[^/\s]+\/\S+$/.test(v))],
	] as const) {
		if (section[key] === undefined) continue;
		if (ok(section[key])) (out as any)[key] = section[key] === null ? undefined : section[key];
		else settingsWarnings.push(`Invalid pi-tape.dream.${key}; using default.`);
	}
	return out;
}

function readState(): DreamState {
	try {
		const raw = JSON.parse(fs.readFileSync(dreamPath("state.json"), "utf-8"));
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
		const lr = raw.lastRun;
		const lastRun: DreamRun | undefined = lr && typeof lr === "object" && !Array.isArray(lr) && typeof lr.id === "string" && typeof lr.since === "string" && typeof lr.startedAt === "string" ? {
			id: lr.id, since: lr.since, startedAt: lr.startedAt,
			...(typeof lr.pid === "number" ? { pid: lr.pid } : {}),
			...(typeof lr.until === "string" ? { until: lr.until } : {}),
			...(lr.done && typeof lr.done === "object" && Array.isArray(lr.done.reports) && Array.isArray(lr.done.changed) && typeof lr.done.suggestions === "number" ? { done: lr.done } : {}),
			...(typeof lr.finishedAt === "string" ? { finishedAt: lr.finishedAt, ...(typeof lr.error === "string" ? { error: lr.error } : {}), ...(typeof lr.noticed === "boolean" ? { noticed: lr.noticed } : {}), ...(lr.noticed !== true && typeof lr.text === "string" ? { text: lr.text } : {}) } : {}),
		} : undefined;
		return {
			...(typeof raw.lastAttempt === "string" ? { lastAttempt: raw.lastAttempt } : {}),
			...(typeof raw.lastSuccess === "string" ? { lastSuccess: raw.lastSuccess } : {}),
			...(typeof raw.firstSince === "string" ? { firstSince: raw.firstSince } : {}),
			...(lastRun ? { lastRun } : {}),
			...(raw.cursors && typeof raw.cursors === "object" && !Array.isArray(raw.cursors) ? { cursors: raw.cursors } : {}),
		};
	} catch { return {}; }
}
function writeState(state: DreamState): void {
	fs.mkdirSync(dreamPath(), { recursive: true });
	const tmp = `${dreamPath("state.json")}.${process.pid}.tmp`;
	fs.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`);
	fs.renameSync(tmp, dreamPath("state.json"));
}
const updateRun = (id: string, update: (run: DreamRun) => DreamRun) => { const s = readState(); if (s.lastRun?.id === id) writeState({ ...s, lastRun: update(s.lastRun) }); };

const lockIsFresh = (now: number) => { try { return now - fs.statSync(dreamPath("lock")).mtimeMs < LOCK_STALE_MS; } catch { return false; } };
const processAlive = (pid: number) => { try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; } };
const lockOwner = (lock: string) => { try { const p = fs.readFileSync(lock, "utf-8").trim().split(/\s+/); return p.length >= 3 ? p[2] : undefined; } catch { return undefined; } };

function withLockMutex<T>(fn: (held: () => boolean) => T, retries = 0): T | undefined {
	fs.mkdirSync(dreamPath(), { recursive: true });
	const mutex = `${dreamPath("lock")}.mutex`, owner = `${process.pid}-${randomUUID()}`, staged = `${mutex}.${owner}`;
	const tryAcquire = () => { try { fs.renameSync(staged, mutex); return true; } catch { return false; } };
	let acquired = false;
	try {
		fs.mkdirSync(staged); fs.writeFileSync(path.join(staged, owner), "");
		for (let i = 0; i <= retries; i++) {
			acquired = tryAcquire();
			if (!acquired) {
				try {
					const [holder] = fs.readdirSync(mutex);
					if (holder) {
						const marker = path.join(mutex, holder);
						if (!(processAlive(Number(holder.split("-", 1)[0])) && Date.now() - fs.statSync(marker).mtimeMs < MUTEX_STALE_MS)) { fs.unlinkSync(marker); fs.rmdirSync(mutex); }
					} else fs.rmdirSync(mutex);
				} catch {}
				acquired = tryAcquire();
			}
			if (acquired) break;
			if (i < retries) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
		}
		return acquired ? fn(() => fs.existsSync(path.join(mutex, owner))) : undefined;
	} catch { return undefined; } finally {
		try { const dir = acquired ? mutex : staged; fs.unlinkSync(path.join(dir, owner)); fs.rmdirSync(dir); } catch {}
	}
}
const writeLock = (now: number, id: string, mode: "acquire" | string) => withLockMutex(held => {
	const lock = dreamPath("lock"), content = `${process.pid} ${new Date(now).toISOString()} ${id}\n`;
	if (mode === "acquire") {
		try { fs.writeFileSync(lock, content, { flag: "wx" }); return true; } catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") return false; }
		if (lockIsFresh(now)) return false;
	} else if (lockOwner(lock) !== mode) return false;
	const tmp = `${lock}.${process.pid}.tmp`;
	fs.writeFileSync(tmp, content);
	if (!held()) { fs.rmSync(tmp); return false; }
	fs.renameSync(tmp, lock);
	return true;
}, mode === "acquire" ? 0 : 20) ?? false;

const releaseLock = (id: string) => void withLockMutex(held => {
	const lock = dreamPath("lock"), owner = lockOwner(lock);
	if ((owner ? owner === id : readState().lastRun?.id === id) && held()) fs.rmSync(lock, { force: true });
}, 3);

function newRunId(now: number): string {
	const d = new Date(now), p = (n: number) => String(n).padStart(2, "0");
	const min = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`, sec = `${min}${p(d.getSeconds())}`;
	const last = reportIds().filter(id => id.startsWith(min)).at(-1);
	for (let n = 0; ; n++) { const id = n === 0 ? min : n === 1 ? sec : `${sec}-${String(n).padStart(4, "0")}`; if (last === undefined || id > last) return id; }
}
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

const messageText = (c: unknown, sep = "\n"): string => typeof c === "string" ? c : Array.isArray(c) ? c.filter((p: any) => p?.type === "text").map((p: any) => p.text).join(sep) : "";
const WHOLE = 8000, STEP = 1000, CALL = 300;
const head = (s: string, max: number) => s.slice(0, max > 0 && s.charCodeAt(max - 1) >= 0xd800 && s.charCodeAt(max - 1) <= 0xdbff ? max - 1 : max);
const tail = (s: string, max: number) => max <= 0 ? "" : s.slice(s.charCodeAt(s.length - max) >= 0xdc00 && s.charCodeAt(s.length - max) <= 0xdfff ? s.length - max + 1 : s.length - max);
function cut(text: string, max: number, ends = false): string {
	if (text.length <= max) return text;
	const a = head(text, ends ? max / 2 : max), b = ends ? tail(text, max / 2) : "", mark = `[... ${text.length - a.length - b.length} more characters truncated]`;
	return b ? `${a}\n\n${mark}\n\n${b}` : `${a}\n\n${mark}`;
}
const callText = (call: any) => cut(`${call.name}(${Object.entries(call.arguments ?? {}).map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(", ")})`, CALL);

function written(entry: any, summary: string | undefined): string | undefined {
	if (entry.type === "compaction") return entry.id === summary ? `[Summary]: ${cut(String(entry.summary ?? ""), WHOLE, true)}` : undefined;
	if (entry.type === "custom_message") { const shown = entry.display === true ? messageText(entry.content, "") : ""; return shown ? `[${entry.customType}]: ${cut(shown, STEP, true)}` : undefined; }
	const m = entry.type === "message" ? entry.message : undefined;
	if (m?.role === "user") { const t = cut(messageText(m.content, ""), WHOLE, true); return t ? `[User]: ${t}` : undefined; }
	if (m?.role === "assistant") {
		const calls = (Array.isArray(m.content) ? m.content : []).filter((p: any) => p?.type === "toolCall");
		const t = cut(messageText(m.content, "\n"), calls.length ? STEP : WHOLE, true);
		const a = t ? `[Assistant]: ${t}` : "", c = calls.length ? `[Assistant tool calls]: ${calls.map(callText).join("; ")}` : "";
		return a && c ? `${a}\n\n${c}` : (a || c || undefined);
	}
	if (m?.role === "toolResult" && m.isError) {
		const text = messageText(m.content, ""); if (!text) return undefined;
		const nl = text.indexOf("\n"), line = head(nl === -1 ? text : text.slice(0, nl), CALL);
		return `[Tool result]: ${line.length < text.length ? `${line}\n\n[... ${text.length - line.length} more characters truncated]` : line}`;
	}
}

export function dreamInput(cursors: Cursors, since: number, until: number) {
	type Item = { id: string; at?: number; order: number; block: string };
	type Cursor = { idx: number; sessionId: string; file: string; last?: string; items: Item[]; taken: number };
	const sessions: Cursor[] = [], open: Cursor[] = [], advance: Cursors = {};
	for (const { sessionId, file, entries, last } of unread(cursors, since, until)) {
		let summary: string | undefined;
		for (let i = entries.length - 1; i >= 0; i--) if (entries[i].type === "compaction") { summary = entries[i].id; break; }
		let order = since;
		const items: Item[] = [];
		for (const entry of entries) {
			const at = entryTime(entry); order = at ?? order;
			const text = written(entry, summary);
			if (text) items.push({ id: entry.id, at, order, block: `${at === undefined ? `### entryId=${entry.id}` : `### entryId=${entry.id} · ${new Date(at).toISOString()}`}\n${text}` });
		}
		if (!items.length) { if (last !== undefined) advance[sessionId] = last; continue; }
		const s: Cursor = { idx: sessions.length, sessionId, file, last, items, taken: 0 };
		sessions.push(s); open.push(s);
	}
	for (let bytes = 0; open.length && bytes < INPUT_BYTES; ) {
		let best = 0;
		for (let i = 1; i < open.length; i++) {
			const a = open[i]!.items[open[i]!.taken]!, b = open[best]!.items[open[best]!.taken]!;
			if (a.order < b.order || (a.order === b.order && open[i]!.idx < open[best]!.idx)) best = i;
		}
		const top = open[best]!, item = top.items[top.taken]!, sz = Buffer.byteLength(item.block) + 2;
		if (bytes + sz > INPUT_BYTES) {
			if (bytes) break;
			let kept = item.block, bl = 0;
			while ((bl = Buffer.byteLength(kept)) + 64 > INPUT_BYTES) kept = head(kept, Math.floor((kept.length * (INPUT_BYTES - 64)) / bl));
			item.block = `${kept}\n\n[... ${item.block.length - kept.length} more characters truncated]`;
		}
		bytes += sz;
		if (++top.taken >= top.items.length) open.splice(best, 1);
	}
	for (const s of sessions) { if (s.taken >= s.items.length) { if (s.last !== undefined) advance[s.sessionId] = s.last; } else if (s.taken) advance[s.sessionId] = s.items[s.taken - 1]!.id; }
	const taken = sessions.filter(s => s.taken).sort((a, b) => a.items[0]!.order - b.items[0]!.order || a.idx - b.idx);
	let minAt = Infinity, maxAt = -Infinity;
	for (const s of taken) for (let i = 0; i < s.taken; i++) { const at = s.items[i]!.at; if (at !== undefined) { if (at < minAt) minAt = at; if (at > maxAt) maxAt = at; } }
	const header = minAt <= maxAt ? `# Dream input\nRange: ${new Date(minAt).toISOString()} → ${new Date(maxAt).toISOString()}` : "# Dream input";
	return { content: [header, ...taken.map(s => [`## sessionFile=${s.file}`, ...s.items.slice(0, s.taken).map(i => i.block)].join("\n\n"))].join("\n\n"), advance, more: open.length > 0 };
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

const counted = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;
const changedText = (files: number) => (files ? `${counted(files, "file")} changed` : "no changes");
const add = (done: Done | undefined, last: Done): Done => ({ reports: [...(done?.reports ?? []), ...last.reports], changed: [...new Set([...(done?.changed ?? []), ...last.changed])], suggestions: (done?.suggestions ?? 0) + last.suggestions });
const outcome = (done: Done, error: string | undefined) => {
	const changed = `${changedText(done.changed.length)}${error === undefined && done.suggestions ? ` · ${counted(done.suggestions, "suggestion")}` : ""}`;
	const what = done.reports.length === 1 ? `${changed} · report: ${done.reports[0]}` : `${counted(done.reports.length, "run")} · ${changed} · reports: ${done.reports[0]} to ${path.basename(done.reports.at(-1)!)}`;
	return error === undefined ? `Dream: ${what}` : `Dream failed: ${error} · ${what}`;
};

function startRun(id: string, settings: DreamSettings, onExit?: () => void): void {
	const ids = reportIds();
	for (const old of ids.slice(0, Math.max(0, ids.length - (RUNS_KEPT - 1)))) { fs.rmSync(reportPath(old), { force: true }); fs.rmSync(dreamPath(old), { recursive: true, force: true }); }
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
		const out = fs.openSync(reportPath(id), "w");
		const args = [process.argv[1], "-p", "--no-session", "--no-mcp", "--tools", "read,write,edit,tape", ...(settings.model ? ["--model", settings.model] : []), DREAM_REQUEST];
		const child = spawn(process.execPath, args, { cwd: os.homedir(), detached: true, stdio: ["ignore", out, out], env: { ...process.env, [DREAM_ENV]: "1" } });
		fs.closeSync(out);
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
		error = answer.replace(/\x1b\[[0-9;]*m/g, "").split("\n").map(l => l.trim()).filter(Boolean).slice(-3).join(" · ").slice(-300) || "the dream process exited without a result";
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
		if (!["read", "write", "edit", "tape"].includes(event.toolName)) return { block: true, reason: "A dream run may only use read, write, edit, and tape." };
		if (event.toolName !== "edit" && event.toolName !== "write") return undefined;
		if (!activeRun) return { block: true, reason: "No active dream run; memory edits cannot be backed up." };
		const target = realTarget((event.toolName === "edit" ? editPath : normalizePath)(ctx.cwd, String(event.input?.path ?? ""))), root = realTarget(memoryDir());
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
		const suggestions = succeeded ? ((run.report ?? "").match(/^## Suggestions\s*\n([\s\S]*?)(?=^## |$(?![\s\S]))/m)?.[1] ?? "").split("\n").filter(l => /^(?:[-*]|\d+[.)])\s+/.test(l)).length : 0;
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
