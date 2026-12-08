import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import {
	getAgentDir, serializeConversation,
	type AgentEndEvent, type AgentSettledEvent, type ExtensionAPI, type ExtensionContext, type ToolCallEvent, type ToolCallEventResult, type TurnEndEvent,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";

export const DREAM_ENV = "PI_TAPE_DREAM";
const ENTRY_TYPE = "tape-dream";
const HOUR_MS = 60 * 60 * 1000;
const CHECK_INTERVAL_MS = HOUR_MS;
const LOCK_STALE_MS = 2 * 60 * 60 * 1000;
const LOCK_MUTEX_STALE_MS = 10_000;
const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;
const RUNS_KEPT = 30;
const MAX_TURNS = 50;
/** Most of the input a run gets; older items past it are left out. */
const INPUT_BYTES = 200 * 1024;
const EXTENSION_DIR = path.dirname(fileURLToPath(import.meta.url));
const DREAM_REQUEST = "Run the tape dream now.";

interface DreamSettings {
	enabled: boolean;
	minHours: number;
	minMessages: number;
	model?: string;
}

/** What a trigger's runs before this one did. */
interface Done {
	reports: string[];
	changed: string[];
	suggestions: number;
}

interface DreamRunBase {
	id: string;
	/** Where review starts for a session without a cursor. */
	since: string;
	startedAt: string;
	/** The time the trigger's runs were due: entries after it wait for the next trigger. */
	until?: string;
	done?: Done;
	pid?: number;
}

interface RunningDreamRun extends DreamRunBase {
	finishedAt?: undefined;
	noticed?: false;
}

interface FinishedDreamRun extends DreamRunBase {
	finishedAt: string;
	noticed?: false;
	error?: string;
	/** The trigger's one-line outcome. */
	text?: string;
}

interface NoticedDreamRun extends DreamRunBase {
	finishedAt: string;
	noticed: true;
	error?: string;
}

type DreamRun = RunningDreamRun | FinishedDreamRun | NoticedDreamRun;

interface DreamState {
	lastAttempt?: string;
	lastSuccess?: string;
	/** Where counting starts before the first successful run, so messages accumulate across days. */
	firstSince?: string;
	lastRun?: DreamRun;
	cursors?: Cursors;
}

interface DreamFileChange {
	label: string;
}

interface DreamNotice {
	text?: string;
	failed?: boolean;
	/** Before pi-domo's outcome line. */
	summary?: string;
	error?: string;
	report?: string;
}

function dreamDir(): string {
	return path.join(getAgentDir(), "tape", "dream");
}

function reportPath(id: string): string {
	return path.join(dreamDir(), `${id}.md`);
}

function backupDir(id: string): string {
	return path.join(dreamDir(), id);
}

function statePath(): string {
	return path.join(dreamDir(), "state.json");
}

function lockPath(): string {
	return path.join(dreamDir(), "lock");
}

let settingsWarnings: string[] = [];

export function getDreamSettingsWarnings(): string[] {
	readDreamSettings();
	return settingsWarnings;
}

export function readDreamSettings(): DreamSettings {
	settingsWarnings = [];
	let section: any;
	try {
		section = JSON.parse(fs.readFileSync(path.join(getAgentDir(), "settings.json"), "utf-8"))?.["pi-tape"]?.dream;
	} catch { /* Pi handles unreadable settings. */ }
	const defaults: DreamSettings = { enabled: false, minHours: 24, minMessages: 30 };
	if (section === undefined) return defaults;
	if (!section || typeof section !== "object" || Array.isArray(section)) {
		settingsWarnings.push("Invalid pi-tape.dream; using defaults.");
		return defaults;
	}
	const valid: Record<string, boolean> = {
		enabled: typeof section.enabled === "boolean",
		minHours: typeof section.minHours === "number" && Number.isFinite(section.minHours) && section.minHours > 0,
		minMessages: Number.isInteger(section.minMessages) && section.minMessages >= 0,
		model: section.model === null || (typeof section.model === "string" && /^[^/\s]+\/\S+$/.test(section.model)),
	};
	for (const key of Object.keys(valid)) {
		if (section[key] !== undefined && !valid[key]) settingsWarnings.push(`Invalid pi-tape.dream.${key}; using default.`);
	}
	return {
		enabled: valid.enabled ? section.enabled : defaults.enabled,
		minHours: valid.minHours ? section.minHours : defaults.minHours,
		minMessages: valid.minMessages ? section.minMessages : defaults.minMessages,
		model: valid.model && section.model !== null ? section.model : undefined,
	};
}

function parseDreamRun(value: unknown): DreamRun | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	const raw = value as Record<string, unknown>;
	if (typeof raw.id !== "string" || typeof raw.since !== "string" || typeof raw.startedAt !== "string") return undefined;
	const base: DreamRunBase = {
		id: raw.id,
		since: raw.since,
		startedAt: raw.startedAt,
		...(typeof raw.pid === "number" ? { pid: raw.pid } : {}),
		...(typeof raw.until === "string" ? { until: raw.until } : {}),
		...(isDone(raw.done) ? { done: raw.done } : {}),
	};
	if (typeof raw.finishedAt !== "string") return base;
	const common = {
		...base,
		finishedAt: raw.finishedAt,
		...(typeof raw.error === "string" ? { error: raw.error } : {}),
	};
	if (raw.noticed === true) return { ...common, noticed: true };
	return {
		...common,
		...(raw.noticed === false ? { noticed: false } : {}),
		...(typeof raw.text === "string" ? { text: raw.text } : {}),
	};
}

function isDone(value: unknown): value is Done {
	const done = value as Done | undefined;
	return !!done && Array.isArray(done.reports) && Array.isArray(done.changed) && typeof done.suggestions === "number";
}

function readState(): DreamState {
	try {
		const raw: unknown = JSON.parse(fs.readFileSync(statePath(), "utf-8"));
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
		const data = raw as Record<string, unknown>;
		const lastRun = parseDreamRun(data.lastRun);
		return {
			...(typeof data.lastAttempt === "string" ? { lastAttempt: data.lastAttempt } : {}),
			...(typeof data.lastSuccess === "string" ? { lastSuccess: data.lastSuccess } : {}),
			...(typeof data.firstSince === "string" ? { firstSince: data.firstSince } : {}),
			...(lastRun ? { lastRun } : {}),
			...(data.cursors && typeof data.cursors === "object" && !Array.isArray(data.cursors) ? { cursors: data.cursors as Cursors } : {}),
		};
	} catch {
		return {};
	}
}

function writeState(state: DreamState): void {
	fs.mkdirSync(dreamDir(), { recursive: true });
	const tmp = `${statePath()}.${process.pid}.tmp`;
	fs.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`);
	fs.renameSync(tmp, statePath());
}

function updateRun(id: string, update: (run: DreamRun) => DreamRun, extra: Partial<DreamState> = {}): void {
	const state = readState();
	if (state.lastRun?.id !== id) return;
	writeState({ ...state, ...extra, lastRun: update(state.lastRun) });
}

function lockIsFresh(now: number): boolean {
	try {
		return now - fs.statSync(lockPath()).mtimeMs < LOCK_STALE_MS;
	} catch {
		return false;
	}
}

function reclaimLockMutex(mutex: string): void {
	const [owner] = fs.readdirSync(mutex);
	if (owner) {
		const marker = path.join(mutex, owner);
		const pid = Number(owner.split("-", 1)[0]);
		if (processAlive(pid) && Date.now() - fs.statSync(marker).mtimeMs < LOCK_MUTEX_STALE_MS) return;
		fs.unlinkSync(marker);
	}
	fs.rmdirSync(mutex);
}

function withLockMutex<T>(fn: (held: () => boolean) => T, retries = 0): T | undefined {
	fs.mkdirSync(dreamDir(), { recursive: true });
	const mutex = `${lockPath()}.mutex`;
	const owner = `${process.pid}-${randomUUID()}`;
	const staged = `${mutex}.${owner}`;
	const tryAcquire = () => {
		try {
			// Publish the owner marker with the directory. Rename cannot replace a nonempty directory.
			fs.renameSync(staged, mutex);
			return true;
		} catch {
			return false;
		}
	};
	let acquired = false;
	try {
		fs.mkdirSync(staged);
		fs.writeFileSync(path.join(staged, owner), "");
		for (let attempt = 0; attempt <= retries; attempt++) {
			acquired = tryAcquire();
			if (!acquired) {
				try { reclaimLockMutex(mutex); } catch {}
				acquired = tryAcquire();
			}
			if (acquired) break;
			if (attempt < retries) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
		}
		// A pause inside fn can outlast the lease; check `held` right before each write.
		return acquired ? fn(() => fs.existsSync(path.join(mutex, owner))) : undefined;
	} catch {
		return undefined;
	} finally {
		try {
			const dir = acquired ? mutex : staged;
			fs.unlinkSync(path.join(dir, owner));
			fs.rmdirSync(dir);
		} catch {}
	}
}

function acquireLock(now: number, id: string): boolean {
	return withLockMutex((held) => {
		const lock = lockPath();
		const content = `${process.pid} ${new Date(now).toISOString()} ${id}\n`;
		try {
			fs.writeFileSync(lock, content, { flag: "wx" });
			return true;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") return false;
		}
		if (lockIsFresh(now)) return false;
		const tmp = `${lock}.${process.pid}.tmp`;
		fs.writeFileSync(tmp, content);
		if (!held()) {
			fs.rmSync(tmp);
			return false;
		}
		fs.renameSync(tmp, lock);
		return true;
	}) ?? false;
}

function lockOwner(lock: string): string | undefined {
	try {
		const parts = fs.readFileSync(lock, "utf-8").trim().split(/\s+/);
		return parts.length >= 3 ? parts[2] : undefined;
	} catch {
		return undefined;
	}
}

function releaseLock(id: string): void {
	withLockMutex((held) => {
		const lock = lockPath();
		const owner = lockOwner(lock);
		if ((owner ? owner === id : readState().lastRun?.id === id) && held()) fs.rmSync(lock, { force: true });
	}, 3);
}

/** Hands the lock from run `from` to run `to`, as a trigger's runs go on, with no moment it is free. */
function handOverLock(now: number, from: string, to: string): boolean {
	return withLockMutex((held) => {
		const lock = lockPath();
		if (lockOwner(lock) !== from) return false;
		const tmp = `${lock}.${process.pid}.tmp`;
		fs.writeFileSync(tmp, `${process.pid} ${new Date(now).toISOString()} ${to}\n`);
		if (!held()) {
			fs.rmSync(tmp);
			return false;
		}
		fs.renameSync(tmp, lock);
		return true;
	}, 20) ?? false;
}

function newRunId(now: number): string {
	const date = new Date(now);
	const pad = (n: number) => String(n).padStart(2, "0");
	const minute = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}`;
	const second = `${minute}${pad(date.getSeconds())}`;
	// After every report kept of the same minute, so that pruning, which keeps the last of them, never frees a name to reuse.
	let names: string[] = [];
	try { names = fs.readdirSync(dreamDir()); } catch {}
	const last = names.filter((name) => name.startsWith(minute) && name.endsWith(".md")).map((name) => name.slice(0, -3)).sort().at(-1);
	for (let n = 0; ; n++) {
		const id = n === 0 ? minute : n === 1 ? second : `${second}-${String(n).padStart(4, "0")}`;
		if (last === undefined || id > last) return id;
	}
}

function pruneRuns(keep: number): void {
	let ids: string[];
	try {
		ids = fs.readdirSync(dreamDir()).filter((name) => name.endsWith(".md")).map((name) => name.slice(0, -3)).sort();
	} catch {
		return;
	}
	for (const id of ids.slice(0, Math.max(0, ids.length - keep))) {
		fs.rmSync(reportPath(id), { force: true });
		fs.rmSync(backupDir(id), { recursive: true, force: true });
	}
}

function sessionFilesModifiedAfter(sinceMs: number): string[] {
	const root = path.join(getAgentDir(), "sessions");
	const files: string[] = [];
	let dirs: fs.Dirent[];
	try {
		dirs = fs.readdirSync(root, { withFileTypes: true });
	} catch {
		return files;
	}
	for (const dir of dirs) {
		if (!dir.isDirectory()) continue;
		const dirPath = path.join(root, dir.name);
		for (const name of fs.readdirSync(dirPath)) {
			if (!name.endsWith(".jsonl")) continue;
			const file = path.join(dirPath, name);
			try {
				if (fs.statSync(file).mtimeMs > sinceMs) files.push(file);
			} catch {}
		}
	}
	return files.sort();
}

/** An entry's time in milliseconds; none when missing or invalid. */
function entryTime(entry: any): number | undefined {
	const raw = entry?.timestamp ?? entry?.message?.timestamp;
	const at = typeof raw === "number" ? raw : Date.parse(raw);
	return Number.isNaN(at) ? undefined : at;
}

/** A session file's header and entries, in the order they were written; none when it cannot be read. */
function sessionEntries(file: string): { header: any; entries: any[] } | undefined {
	let raw: string;
	try { raw = fs.readFileSync(file, "utf-8"); } catch { return undefined; }
	let header: any;
	const entries: any[] = [];
	for (const line of raw.split("\n")) {
		let entry: any;
		try { entry = JSON.parse(line); } catch { continue; }
		if (entry?.type === "session") header ??= entry;
		else if (entry && typeof entry.id === "string") entries.push(entry);
	}
	return { header, entries };
}

/** Each session's cursor: the ID of the last entry a successful run took. */
export type Cursors = Record<string, string>;

/**
 * Each session, once, with its entries no run reviewed, as pi-domo's: those after its cursor, or, without one, those after
 * `since`, read entry by entry, as an imported entry can be older than one after it; in the order they were written, up
 * to the first newer than `until`, an entry without a time going with the one before it. Entries a fork copied are its
 * source's. `last`: the last entry up to there, where a success that took them all moves the cursor.
 */
function* unread(cursors: Cursors, since: number, until: number) {
	const seen = new Set<string>();
	for (const file of sessionFilesModifiedAfter(since)) {
		const session = sessionEntries(file);
		if (!session) continue;
		// A session file without an ID, as an old one, by its path.
		const id = typeof session.header?.id === "string" ? session.header.id : file;
		if (seen.has(id)) continue;
		seen.add(id);
		const parent = typeof session.header?.parentSession === "string" ? sessionEntries(session.header.parentSession) : undefined;
		const copied = new Set(parent?.entries.map((entry) => entry.id));
		const own = session.entries.filter((entry) => !copied.has(entry.id));
		const at = cursors[id] === undefined ? -1 : own.findIndex((entry) => entry.id === cursors[id]);
		const cursor = at >= 0;
		const after = own.slice(at + 1);
		const unreviewed: any[] = [];
		let [time, end] = [-Infinity, 0];
		for (const entry of after) {
			time = entryTime(entry) ?? time;
			if (time > until) break;
			end++;
			if (cursor || time > since) unreviewed.push(entry);
		}
		yield { sessionId: id, file, entries: unreviewed, last: after[end - 1]?.id as string | undefined };
	}
}

async function countUserMessagesSince(cursors: Cursors, since: number, until: number, enough: number): Promise<number> {
	let count = 0;
	for (const { entries } of unread(cursors, since, until)) {
		count += entries.filter((entry) => entry.type === "message" && entry.message?.role === "user").length;
		if (count >= enough) break;
	}
	return count;
}

/** A message's text blocks, as Pi's `contentText` joins them: an answer's a line apart, the others' with nothing between. */
const messageText = (content: unknown, separator = "\n"): string =>
	typeof content === "string" ? content : Array.isArray(content) ? content.filter((part: any) => part?.type === "text").map((part: any) => part.text).join(separator) : "";

/** Each entry's limits, in UTF-16 code units as Pi counts them, as pi-domo's. */
const WHOLE = 8000;
const STEP = 1000;
const CALL = 300;

/** At most `max` units of `text`, without splitting a surrogate pair, from its start, or from its end. */
const head = (text: string, max: number) => text.slice(0, /[\uD800-\uDBFF]/.test(text[max - 1] ?? "") ? max - 1 : max);
const tail = (text: string, max: number) => (max <= 0 ? "" : text.slice(/[\uDC00-\uDFFF]/.test(text[text.length - max] ?? "") ? text.length - max + 1 : text.length - max));

/**
 * `text` within `max` units: its first part, and its last half when `ends`, with Pi's mark of what was left out between
 * (core/compaction/utils.ts `truncateForSummary`, MIT, © Mario Zechner).
 */
function cut(text: string, max: number, ends = false) {
	if (text.length <= max) return text;
	const [start, end] = [head(text, ends ? max / 2 : max), ends ? tail(text, max / 2) : ""];
	const mark = `[... ${text.length - start.length - end.length} more characters truncated]`;
	return end ? `${start}\n\n${mark}\n\n${end}` : `${start}\n\n${mark}`;
}

/** Pi's lines for these messages (`serializeConversation`). */
const serialized = (...messages: object[]) => serializeConversation(messages as never);

/** A tool call as Pi writes it, within its limit. */
const callText = (call: object) => cut(serialized({ role: "assistant", content: [call] }).replace(/^\[Assistant tool calls\]: /, ""), CALL);

/** An entry as a run's input has it, as pi-domo's, if it has it; `summary` is the ID of the compaction it keeps. */
function written(entry: any, summary: string | undefined): string | undefined {
	if (entry.type === "compaction") return entry.id === summary ? `[Summary]: ${cut(String(entry.summary ?? ""), WHOLE, true)}` : undefined;
	// Another Agent's message, or another extension's, as Pi shows a custom message with `display: true`.
	if (entry.type === "custom_message") {
		const shown = entry.display === true ? messageText(entry.content, "") : "";
		return shown ? `[${entry.customType}]: ${cut(shown, STEP, true)}` : undefined;
	}
	const message = entry.type === "message" ? entry.message : undefined;
	if (message?.role === "user") return serialized({ role: "user", content: cut(messageText(message.content, ""), WHOLE, true) }) || undefined;
	if (message?.role === "assistant") {
		const calls = (Array.isArray(message.content) ? message.content : []).filter((part: any) => part?.type === "toolCall");
		const text = cut(messageText(message.content), calls.length ? STEP : WHOLE, true);
		const parts = [text && serialized({ role: "assistant", content: [{ type: "text", text }] }), calls.length && `[Assistant tool calls]: ${calls.map(callText).join("; ")}`];
		return parts.filter(Boolean).join("\n\n") || undefined;
	}
	if (message?.role === "toolResult") {
		if (!message.isError) return undefined;
		const text = messageText(message.content, "");
		const line = head(text.split("\n")[0]!, CALL);
		return serialized({ role: "toolResult", content: [{ type: "text", text: line.length < text.length ? `${line}\n\n[... ${text.length - line.length} more characters truncated]` : line }] }) || undefined;
	}
	return undefined;
}

/**
 * A run's input, as pi-domo's: the oldest entries no run reviewed, as many as 200 KiB holds; with the cursors a success
 * moves to, and whether entries remain for another run.
 */
export function dreamInput(cursors: Cursors, since: number, until: number) {
	type Item = { id: string; at: number | undefined; order: number; seq: number; block: string };
	const sessions: { sessionId: string; file: string; last: string | undefined; items: Item[]; taken: number }[] = [];
	let seq = 0;
	for (const { sessionId, file, entries, last } of unread(cursors, since, until)) {
		const summary = entries.findLast((entry) => entry.type === "compaction")?.id;
		// An entry without a time goes with the one before it.
		let order = since;
		const items: Item[] = [];
		for (const entry of entries) {
			const at = entryTime(entry);
			order = at ?? order;
			const text = written(entry, summary);
			if (text) items.push({ id: entry.id, at, order, seq: seq++, block: `${at === undefined ? `### entryId=${entry.id}` : `### entryId=${entry.id} · ${new Date(at).toISOString()}`}\n${text}` });
		}
		sessions.push({ sessionId, file, last, items, taken: 0 });
	}
	// The oldest first, each session's in the order written; one alone past the budget is cut there.
	let bytes = 0;
	for (;;) {
		const next = sessions.filter((session) => session.taken < session.items.length).sort((a, b) => a.items[a.taken]!.order - b.items[b.taken]!.order || a.items[a.taken]!.seq - b.items[b.taken]!.seq)[0];
		if (!next) break;
		const item = next.items[next.taken]!;
		const size = Buffer.byteLength(item.block) + 2;
		if (bytes + size > INPUT_BYTES) {
			if (bytes) break;
			let kept = item.block;
			while (Buffer.byteLength(kept) + 64 > INPUT_BYTES) kept = head(kept, Math.floor((kept.length * (INPUT_BYTES - 64)) / Buffer.byteLength(kept)));
			item.block = `${kept}\n\n[... ${item.block.length - kept.length} more characters truncated]`;
		}
		bytes += size;
		next.taken++;
		if (bytes >= INPUT_BYTES) break;
	}
	const advance: Cursors = {};
	for (const session of sessions) {
		if (session.taken === session.items.length) session.last !== undefined && (advance[session.sessionId] = session.last);
		else if (session.taken) advance[session.sessionId] = session.items[session.taken - 1]!.id;
	}
	const taken = sessions.filter((session) => session.taken).sort((a, b) => a.items[0]!.order - b.items[0]!.order || a.items[0]!.seq - b.items[0]!.seq);
	const times = taken.flatMap((session) => session.items.slice(0, session.taken).flatMap((item) => (item.at === undefined ? [] : [item.at])));
	const header = ["# Dream input", ...(times.length ? [`Range: ${new Date(Math.min(...times)).toISOString()} → ${new Date(Math.max(...times)).toISOString()}`] : [])].join("\n");
	const content = [header, ...taken.map((session) => [`## sessionFile=${session.file}`, ...session.items.slice(0, session.taken).map((item) => item.block)].join("\n\n"))].join("\n\n");
	return { content, advance, more: sessions.some((session) => session.taken < session.items.length) };
}

let lastCheck = Number.NEGATIVE_INFINITY;

/**
 * Starts a detached dream run when one is due; resolves to the decision for diagnostics and tests.
 * `onExit` runs when the dream process ends while this process is still alive.
 */
export async function maybeStartDream(mode: string, now = Date.now(), onExit?: () => void): Promise<string> {
	if (mode !== "tui" || process.env[DREAM_ENV]) return "skip";
	const settings = readDreamSettings();
	if (!settings.enabled) return "disabled";
	const state = readState();
	if (state.lastAttempt && now - Date.parse(state.lastAttempt) < settings.minHours * HOUR_MS) return "not-due";
	if (now - lastCheck < CHECK_INTERVAL_MS) return "checked-recently";
	lastCheck = now;
	// Where review starts: Dream's first look, less `minHours`, kept from that look on with the cursors.
	// From an older pi-tape without cursors, where its last success left review.
	const since = (!state.cursors && state.lastSuccess) || state.firstSince || new Date(now - settings.minHours * HOUR_MS).toISOString();
	if (state.firstSince !== since) writeState({ ...readState(), firstSince: since });
	if (await countUserMessagesSince(state.cursors ?? {}, Date.parse(since), now, settings.minMessages) < settings.minMessages) return "too-few-messages";
	const id = newRunId(now);
	if (!acquireLock(now, id)) return "locked";
	const startedAt = new Date(now).toISOString();
	writeState({ ...readState(), lastAttempt: startedAt, lastRun: { id, since, startedAt, until: startedAt, done: { reports: [], changed: [], suggestions: 0 } } });
	startRun(id, settings, onExit);
	return "started";
}

/** Starts the detached process of the run `id`, which state has as its last run and the lock names. */
function startRun(id: string, settings: DreamSettings, onExit?: () => void): void {
	pruneRuns(RUNS_KEPT - 1);
	const fail = (error: unknown) => {
		const message = (error instanceof Error ? error.message : String(error)) || "Unknown error";
		try { fs.writeFileSync(reportPath(id), `Dream failed: ${message}\nNo changes\n`); } catch {}
		updateRun(id, (run) => ({ id: run.id, since: run.since, startedAt: run.startedAt, pid: run.pid, finishedAt: new Date().toISOString(), error: message, text: outcome(add(run.done, { reports: [reportPath(run.id)], changed: [], suggestions: 0 }), message) }));
		releaseLock(id);
		onExit?.();
	};
	try {
		const out = fs.openSync(reportPath(id), "w");
		const args = [process.argv[1], "-p", "--no-session", "--no-mcp", "--tools", "read,write,edit,tape"];
		if (settings.model) args.push("--model", settings.model);
		args.push(DREAM_REQUEST);
		const child = spawn(process.execPath, args, {
			cwd: os.homedir(),
			detached: true,
			stdio: ["ignore", out, out],
			env: { ...process.env, [DREAM_ENV]: "1" },
		});
		fs.closeSync(out);
		if (child.pid) updateRun(id, (run) => ({ ...run, pid: child.pid }));
		child.on("error", fail);
		child.on("exit", () => onExit && follow(id, onExit));
		child.unref();
	} catch (error) {
		fail(error);
	}
}

/** `onExit` once the runs after `id`, which each run starts from the one before, end too. */
function follow(id: string, onExit: () => void): void {
	const run = readState().lastRun;
	if (run && run.id !== id && !run.finishedAt && run.pid && processAlive(run.pid)) return void setTimeout(() => follow(id, onExit), 5000).unref();
	onExit();
}

const counted = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;
const changedText = (files: number) => (files ? `${counted(files, "file")} changed` : "no changes");
/** What a trigger's runs did, with the last. */
const add = (done: Done | undefined, last: Done): Done => ({ reports: [...(done?.reports ?? []), ...last.reports], changed: [...new Set([...(done?.changed ?? []), ...last.changed])], suggestions: (done?.suggestions ?? 0) + last.suggestions });

/** The one line of a trigger's runs, the last of which failed with `error`, as pi-domo's; a run alone's names its report. */
function outcome(done: Done, error: string | undefined): string {
	const changed = `${changedText(done.changed.length)}${error === undefined && done.suggestions ? ` · ${counted(done.suggestions, "suggestion")}` : ""}`;
	const what = done.reports.length === 1 ? `${changed} · report: ${done.reports[0]}` : `${counted(done.reports.length, "run")} · ${changed} · reports: ${done.reports[0]} to ${path.basename(done.reports.at(-1)!)}`;
	return error === undefined ? `Dream: ${what}` : `Dream failed: ${error} · ${what}`;
}

function suggestionsFor(report: string): string[] {
	const section = report.match(/^## Suggestions\s*\n([\s\S]*?)(?=^## |$(?![\s\S]))/m)?.[1] ?? "";
	// Top-level list items only: indented ones are a suggestion's details.
	return section.split("\n").filter((line) => /^(?:[-*]|\d+[.)])\s+/.test(line))
		.map((line) => line.replace(/^(?:[-*]|\d+[.)])\s+/, "").trim());
}

function processAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

function reportTail(id: string): string | undefined {
	const text = readOptional(reportPath(id))?.replace(/\x1b\[[0-9;]*m/g, "") ?? "";
	const tail = text.split("\n").map((line) => line.trim()).filter(Boolean).slice(-3).join(" · ");
	return tail ? tail.slice(-300) : undefined;
}

/** Shows the last finished run once, as a display-only entry outside model context. */
export function showDreamNotice(pi: ExtensionAPI, now = Date.now()): void {
	const run = readState().lastRun;
	if (!run || run.noticed) return;
	if (!run.finishedAt && (run.pid ? processAlive(run.pid) : lockIsFresh(now))) return;

	let error = run.finishedAt ? run.error : undefined;
	if (!run.finishedAt) {
		error = reportTail(run.id) ?? "the dream process exited without a result";
		const answer = readOptional(reportPath(run.id)) ?? "";
		try { fs.writeFileSync(reportPath(run.id), `Dream failed: ${error}\nNo changes\n${answer && `\n${answer}`}`); } catch {}
		releaseLock(run.id);
	}
	const notice: DreamNotice = {
		text: run.finishedAt && run.text ? run.text : outcome(add(run.done, { reports: [reportPath(run.id)], changed: [], suggestions: 0 }), error),
		failed: error !== undefined,
	};
	pi.appendEntry(ENTRY_TYPE, notice);
	updateRun(run.id, (current) => ({
		id: current.id,
		since: current.since,
		startedAt: current.startedAt,
		pid: current.pid,
		noticed: true,
		finishedAt: current.finishedAt ?? new Date(now).toISOString(),
		error,
	}));
}

export function registerDreamRenderer(pi: ExtensionAPI): void {
	pi.registerEntryRenderer?.(ENTRY_TYPE, (entry, _options, theme) => {
		const data = entry.data as DreamNotice;
		if (data.text) return new Text(data.failed ? theme.fg("error", data.text) : data.text, 1, 0);
		const parts = [data.error ? theme.fg("error", `Failed: ${data.error.replace(/\s*\n\s*/g, " ")}`) : data.summary ?? "", ...(data.error && data.summary ? [data.summary] : []), ...(data.report ? [`report: ${data.report}`] : [])];
		return new Text(`${theme.bold("Dream")}: ${parts.join(" · ")}`, 1, 0);
	});
}

let activeRun: {
	run: DreamRunBase;
	/** The run's input, with the cursors a success moves to, and whether entries remain for another run. */
	input: ReturnType<typeof dreamInput>;
	report?: string;
	error?: string;
	/** Set once the agent run has settled, after any automatic retries. */
	settled?: boolean;
	/** Tool rounds so far; the run stops at MAX_TURNS. */
	turns: number;
	turnLimit?: boolean;
	originals: Map<string, { label: string; content: string | null }>;
} | null = null;

function realTarget(file: string): string {
	try {
		return fs.realpathSync.native(file);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
	try {
		return realTarget(path.resolve(path.dirname(file), fs.readlinkSync(file)));
	} catch (error) {
		if (!["ENOENT", "EINVAL"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
	}
	const parent = path.dirname(file);
	return parent === file ? file : path.join(realTarget(parent), path.basename(file));
}

function memoryDir(): string {
	return path.join(getAgentDir(), "tape", "memory");
}

function editableLabel(target: string): string | undefined {
	const relative = path.relative(realTarget(memoryDir()), target);
	if (relative && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)) return relative.split(path.sep).join("/");
	return undefined;
}

function memoryFiles(): string[] {
	try {
		return (fs.readdirSync(memoryDir(), { recursive: true, withFileTypes: true }) as fs.Dirent[])
			.filter((dirent) => dirent.isFile())
			.map((dirent) => path.relative(memoryDir(), path.join(dirent.parentPath, dirent.name)).split(path.sep).join("/"))
			.sort();
	} catch {
		return [];
	}
}

function readOptional(file: string): string | null {
	try {
		return fs.readFileSync(file, "utf-8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		return null;
	}
}

export function dreamSessionStart(): void {
	if (!process.env[DREAM_ENV]) return;
	const run = readState().lastRun;
	if (!run || run.finishedAt) return;
	const input = dreamInput(readState().cursors ?? {}, Date.parse(run.since), Date.parse(run.until ?? run.startedAt));
	activeRun = { run, input, turns: 0, originals: new Map() };
}

/** The run's request, which becomes its input: the data, as the instructions are in the system prompt. */
export function dreamInputMessage(text: string): string | undefined {
	return activeRun && text === DREAM_REQUEST ? activeRun.input.content : undefined;
}

export function dreamPromptSection(): string | undefined {
	if (!activeRun) return undefined;
	const files = memoryFiles();
	const values: Record<string, string> = {
		memory: memoryDir(),
		files: files.length ? files.join(", ") : "none yet",
	};
	return fs.readFileSync(path.join(EXTENSION_DIR, "dream.md"), "utf-8").replace(/\{\{(\w+)\}\}/g, (match, key) => values[key] ?? match);
}

export function dreamToolCall(event: ToolCallEvent, ctx: ExtensionContext): ToolCallEventResult | undefined {
	if (!process.env[DREAM_ENV]) return undefined;
	if (event.toolName === "tape" && (event.input as { action?: unknown } | undefined)?.action === "compact") {
		return { block: true, reason: "A dream run cannot compact the context." };
	}
	if (!["read", "write", "edit", "tape"].includes(event.toolName)) {
		return { block: true, reason: "A dream run may only use read, write, edit, and tape." };
	}
	if (event.toolName !== "edit" && event.toolName !== "write") return undefined;
	if (!activeRun) return { block: true, reason: "No active dream run; memory edits cannot be backed up." };

	const requested = path.resolve(ctx.cwd, String(event.input?.path ?? "").replace(UNICODE_SPACES, " ").replace(/^@/, "").replace(/^~(?=$|\/)/, os.homedir()));
	const target = realTarget(requested);
	const label = editableLabel(target);
	if (!label) {
		return { block: true, reason: `A dream run may only edit files in ${memoryDir()}.` };
	}
	if (activeRun && !activeRun.originals.has(target)) {
		const content = readOptional(target);
		if (content !== null) {
			const backup = path.join(backupDir(activeRun.run.id), label);
			fs.mkdirSync(path.dirname(backup), { recursive: true });
			fs.writeFileSync(backup, content);
		}
		activeRun.originals.set(target, { label, content });
	}
	return undefined;
}

export function dreamAgentEnd(event: AgentEndEvent): void {
	if (!activeRun) return;
	const last = [...event.messages].reverse().find((message) => message?.role === "assistant");
	// A retry ends with another agent_end, so only the last attempt counts.
	activeRun.report = (last?.content ?? []).filter((part) => part?.type === "text").map((part) => part.text).join("\n");
	// As pi-domo's: only a run that stops normally with a report succeeds.
	activeRun.error = !last ? "the run ended without an answer" : last.stopReason === "error" || last.stopReason === "aborted"
		? last.errorMessage || `model run ${last.stopReason}`
		: last.stopReason !== "stop" || !activeRun.report.trim() ? "the run ended without a complete report" : undefined;
	if (activeRun.turnLimit) activeRun.error = "the run ended turn_limit";
}

// As pi-domo's Dream: a tool round that reaches the limit ends the run as failed.
export function dreamTurnEnd(event: TurnEndEvent, ctx: ExtensionContext): void {
	if (!activeRun || !event.toolResults.length || ++activeRun.turns < MAX_TURNS) return;
	activeRun.turnLimit = true;
	ctx.abort();
}

export function dreamAgentSettled(event: AgentSettledEvent): void {
	if (activeRun && !event.aborted) activeRun.settled = true;
}

export function dreamSessionShutdown(): void {
	if (!activeRun) return;
	const run = activeRun;
	activeRun = null;
	if (!run.settled && !run.turnLimit) run.error = "the dream run was interrupted";
	const { id } = run.run;
	const changed: string[] = [];
	for (const [target, original] of run.originals) {
		const current = readOptional(target);
		if (current === original.content) {
			fs.rmSync(path.join(backupDir(id), original.label), { force: true });
			continue;
		}
		changed.push(original.label);
	}
	if (![...run.originals.values()].some((original) => original.content !== null && changed.includes(original.label))) {
		fs.rmSync(backupDir(id), { recursive: true, force: true });
	}
	const { error } = run;
	// As pi-domo's: a failed run's report starts with its error and what it changed, and says where memory before it is.
	if (error !== undefined) {
		const answer = readOptional(reportPath(id)) ?? "";
		const before = fs.existsSync(backupDir(id)) ? `\nMemory before the run: ${backupDir(id)}` : "";
		fs.writeFileSync(reportPath(id), `Dream failed: ${error}\n${changed.length ? changedText(changed.length) : "No changes"}${before}\n${answer && `\n${answer}`}`);
	}
	const done = add(run.run.done, { reports: [reportPath(id)], changed, suggestions: error === undefined ? suggestionsFor(run.report ?? "").length : 0 });
	const succeeded = error === undefined;
	const now = new Date();
	const state = readState();
	if (state.lastRun?.id !== id) return releaseLock(id);
	// A success moves the cursors to the last entries the run took, with the state that ends it; a failure moves none.
	const cursors = succeeded ? { ...state.cursors, ...run.input.advance } : state.cursors;
	// While entries remain, the next run starts at once, with its own 50 tool rounds and its own report; a failure ends them.
	const next = succeeded && run.input.more ? newRunId(now.getTime()) : undefined;
	const settings = readDreamSettings();
	if (next !== undefined) {
		writeState({ ...state, cursors, lastSuccess: run.run.startedAt, lastRun: { id: next, since: run.run.since, startedAt: now.toISOString(), until: run.run.until ?? run.run.startedAt, done } });
		if (handOverLock(now.getTime(), id, next)) return startRun(next, settings);
		releaseLock(id);
		return updateRun(next, (current) => ({ ...current, finishedAt: now.toISOString(), text: outcome(done, undefined) }));
	}
	writeState({
		...state,
		cursors,
		...(succeeded ? { lastSuccess: run.run.startedAt } : {}),
		lastRun: state.lastRun.noticed
			? { id, since: run.run.since, startedAt: run.run.startedAt, pid: state.lastRun.pid, finishedAt: now.toISOString(), noticed: true, ...(error !== undefined && { error }) }
			: { id, since: run.run.since, startedAt: run.run.startedAt, pid: state.lastRun.pid, finishedAt: now.toISOString(), ...(error !== undefined && { error }), text: outcome(done, error) },
	});
	releaseLock(id);
}
