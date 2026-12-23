// Dream's state and run lock, independent of the host: `state.json` and `lock` in a dream directory.
import * as fs from "node:fs";
import * as path from "node:path";
import { withMutexSync } from "./mutex.js";

const HOUR_MS = 3_600_000, LOCK_STALE_MS = 2 * HOUR_MS, MUTEX_STALE_MS = 10_000;

export type Cursors = Record<string, string>;
export type Done = { reports: string[]; changed: string[]; suggestions: number };
export type DreamRun = { id: string; since: string; startedAt: string; until?: string; done?: Done; pid?: number; finishedAt?: string; noticed?: boolean; error?: string; text?: string };
export type DreamState = { lastAttempt?: string; lastSuccess?: string; firstSince?: string; lastRun?: DreamRun; cursors?: Cursors };

/** Dream's state and run lock in `dir()`, read anew at each call. */
export function dreamStore(dir: () => string) {
	const at = (...p: string[]) => path.join(dir(), ...p);
	function readState(): DreamState {
		try {
			const raw = JSON.parse(fs.readFileSync(at("state.json"), "utf-8"));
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
		fs.mkdirSync(dir(), { recursive: true });
		const tmp = `${at("state.json")}.${process.pid}.tmp`;
		fs.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`);
		fs.renameSync(tmp, at("state.json"));
	}
	const updateRun = (id: string, update: (run: DreamRun) => DreamRun) => { const s = readState(); if (s.lastRun?.id === id) writeState({ ...s, lastRun: update(s.lastRun) }); };

	const lockIsFresh = (now: number) => { try { return now - fs.statSync(at("lock")).mtimeMs < LOCK_STALE_MS; } catch { return false; } };
	const lockOwner = (lock: string) => { try { const p = fs.readFileSync(lock, "utf-8").trim().split(/\s+/); return p.length >= 3 ? p[2] : undefined; } catch { return undefined; } };
	const withLockMutex = <T>(fn: (held: () => boolean) => T, retries = 0) => withMutexSync(`${at("lock")}.mutex`, MUTEX_STALE_MS, retries, fn);
	/** Takes the run lock for run `id`: a new one (`mode` "acquire", unless a fresh one is held), or from run `mode`. */
	const writeLock = (now: number, id: string, mode: "acquire" | string) => withLockMutex(held => {
		const lock = at("lock"), content = `${process.pid} ${new Date(now).toISOString()} ${id}\n`;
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
		const lock = at("lock"), owner = lockOwner(lock);
		if ((owner ? owner === id : readState().lastRun?.id === id) && held()) fs.rmSync(lock, { force: true });
	}, 3);
	return { readState, writeState, updateRun, lockIsFresh, writeLock, releaseLock };
}

export const INPUT_BYTES = 200 * 1024;
export type DreamSettings = { enabled: boolean; minHours: number; minMessages: number; model?: string };

/** The `pi-tape.dream` section of `<agentDir>/settings.json`, with a warning for each invalid value. */
export function parseDreamSettings(agentDir: string): { settings: DreamSettings; warnings: string[] } {
	const warnings: string[] = [];
	const out: DreamSettings = { enabled: false, minHours: 24, minMessages: 30, model: undefined };
	let section: any;
	try { section = JSON.parse(fs.readFileSync(path.join(agentDir, "settings.json"), "utf-8"))?.["pi-tape"]?.dream; } catch {}
	if (section === undefined) return { settings: out, warnings };
	if (!section || typeof section !== "object" || Array.isArray(section)) { warnings.push("Invalid pi-tape.dream; using defaults."); return { settings: out, warnings }; }
	for (const [key, ok] of [
		["enabled", (v: any) => typeof v === "boolean"], ["minHours", (v: any) => typeof v === "number" && Number.isFinite(v) && v > 0],
		["minMessages", (v: any) => Number.isInteger(v) && v >= 0], ["model", (v: any) => v === null || (typeof v === "string" && /^[^/\s]+\/\S+$/.test(v))],
	] as const) {
		if (section[key] === undefined) continue;
		if (ok(section[key])) (out as any)[key] = section[key] === null ? undefined : section[key];
		else warnings.push(`Invalid pi-tape.dream.${key}; using default.`);
	}
	return { settings: out, warnings };
}

export const messageText = (c: unknown, sep = "\n"): string => typeof c === "string" ? c : Array.isArray(c) ? c.filter((p: any) => p?.type === "text").map((p: any) => p.text).join(sep) : "";
const WHOLE = 8000, STEP = 1000, CALL = 300;
const head = (s: string, max: number) => s.slice(0, max > 0 && s.charCodeAt(max - 1) >= 0xd800 && s.charCodeAt(max - 1) <= 0xdbff ? max - 1 : max);
const tail = (s: string, max: number) => max <= 0 ? "" : s.slice(s.charCodeAt(s.length - max) >= 0xdc00 && s.charCodeAt(s.length - max) <= 0xdfff ? s.length - max + 1 : s.length - max);
function cut(text: string, max: number, ends = false): string {
	if (text.length <= max) return text;
	const a = head(text, ends ? max / 2 : max), b = ends ? tail(text, max / 2) : "", mark = `[... ${text.length - a.length - b.length} more characters truncated]`;
	return b ? `${a}\n\n${mark}\n\n${b}` : `${a}\n\n${mark}`;
}
const callText = (call: any) => cut(`${call.name}(${Object.entries(call.arguments ?? {}).map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(", ")})`, CALL);

/** A summary's text as Dream's input shows it. */
export const summaryText = (summary: string) => `[Summary]: ${cut(summary, WHOLE, true)}`;
/** Text another sender put in context, under its kind. */
export const labeledText = (label: string, text: string) => text ? `[${label}]: ${cut(text, STEP, true)}` : undefined;
/** A user, assistant, or failed tool result message as Dream's input shows it; undefined for anything else. */
export function messageBlock(m: any): string | undefined {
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

/** One entry of Dream's input: its id, time, the time it sorts by (the last known before it), and its text. */
export type DreamItem = { id: string; at?: number; order: number; text: string };
/** One source's unread entries: its cursor key, its heading, and its last entry, where the cursor goes when all are taken. */
export type DreamSource = { key: string; heading: string; last?: string; items: DreamItem[] };

/**
 * Dream's input from `sources`, oldest first across them, up to `INPUT_BYTES`: the text, each source's new cursor
 * (`advance`), and whether entries are left for another run (`more`).
 */
export function dreamBatch(sources: readonly DreamSource[]) {
	type Item = DreamItem & { block: string };
	type Open = { idx: number; key: string; heading: string; last?: string; items: Item[]; taken: number };
	const all: Open[] = [], open: Open[] = [], advance: Cursors = {};
	for (const src of sources) {
		const items = src.items.map(i => ({ ...i, block: `${i.at === undefined ? `### entryId=${i.id}` : `### entryId=${i.id} · ${new Date(i.at).toISOString()}`}\n${i.text}` }));
		if (!items.length) { if (src.last !== undefined) advance[src.key] = src.last; continue; }
		const s: Open = { idx: all.length, key: src.key, heading: src.heading, last: src.last, items, taken: 0 };
		all.push(s); open.push(s);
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
	for (const s of all) { if (s.taken >= s.items.length) { if (s.last !== undefined) advance[s.key] = s.last; } else if (s.taken) advance[s.key] = s.items[s.taken - 1]!.id; }
	const taken = all.filter(s => s.taken).sort((a, b) => a.items[0]!.order - b.items[0]!.order || a.idx - b.idx);
	let minAt = Infinity, maxAt = -Infinity;
	for (const s of taken) for (let i = 0; i < s.taken; i++) { const at = s.items[i]!.at; if (at !== undefined) { if (at < minAt) minAt = at; if (at > maxAt) maxAt = at; } }
	const header = minAt <= maxAt ? `# Dream input\nRange: ${new Date(minAt).toISOString()} → ${new Date(maxAt).toISOString()}` : "# Dream input";
	return { content: [header, ...taken.map(s => [s.heading, ...s.items.slice(0, s.taken).map(i => i.block)].join("\n\n"))].join("\n\n"), advance, more: open.length > 0 };
}

/** A run id from `now`'s local minute, later than every id in `existing` (sorted). */
export function newRunId(now: number, existing: readonly string[]): string {
	const d = new Date(now), p = (n: number) => String(n).padStart(2, "0");
	const min = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`, sec = `${min}${p(d.getSeconds())}`;
	const last = existing.filter(id => id.startsWith(min)).at(-1);
	for (let n = 0; ; n++) { const id = n === 0 ? min : n === 1 ? sec : `${sec}-${String(n).padStart(4, "0")}`; if (last === undefined || id > last) return id; }
}

const counted = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;
export const changedText = (files: number) => (files ? `${counted(files, "file")} changed` : "no changes");
export const addDone = (done: Done | undefined, last: Done): Done => ({ reports: [...(done?.reports ?? []), ...last.reports], changed: [...new Set([...(done?.changed ?? []), ...last.changed])], suggestions: (done?.suggestions ?? 0) + last.suggestions });
/** The one-line notice of runs `done`, failed with `error`. */
export const outcome = (done: Done, error: string | undefined) => {
	const changed = `${changedText(done.changed.length)}${error === undefined && done.suggestions ? ` · ${counted(done.suggestions, "suggestion")}` : ""}`;
	const what = done.reports.length === 1 ? `${changed} · report: ${done.reports[0]}` : `${counted(done.reports.length, "run")} · ${changed} · reports: ${done.reports[0]} to ${path.basename(done.reports.at(-1)!)}`;
	return error === undefined ? `Dream: ${what}` : `Dream failed: ${error} · ${what}`;
};
/** How many suggestions a report's `## Suggestions` section lists. */
export const suggestionCount = (report: string) => (report.match(/^## Suggestions\s*\n([\s\S]*?)(?=^## |$(?![\s\S]))/m)?.[1] ?? "").split("\n").filter(l => /^(?:[-*]|\d+[.)])\s+/.test(l)).length;
