import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import {
	generateDiffString, getAgentDir, renderDiff,
	type AgentEndEvent, type AgentSettledEvent, type ExtensionAPI, type ExtensionContext, type ToolCallEvent, type ToolCallEventResult,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";

export const DREAM_ENV = "PI_TAPE_DREAM";
const ENTRY_TYPE = "tape-dream";
const HOUR_MS = 60 * 60 * 1000;
const CHECK_INTERVAL_MS = HOUR_MS;
const LOCK_STALE_MS = 2 * 60 * 60 * 1000;
const LOCK_MUTEX_STALE_MS = 10_000;
const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;
const RUNS_KEPT = 10;
const EXTENSION_DIR = path.dirname(fileURLToPath(import.meta.url));
const DREAM_REQUEST = "Run the tape dream now.";

interface DreamSettings {
	enabled: boolean;
	minHours: number;
	minMessages: number;
	model?: string;
}

interface DreamRunBase {
	id: string;
	since: string;
	startedAt: string;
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
	files?: DreamFileChange[];
	suggestions?: string[];
	indexLinesBefore?: number;
	indexLinesAfter?: number;
}

interface NoticedDreamRun extends DreamRunBase {
	finishedAt: string;
	noticed: true;
	error?: string;
	indexLinesBefore?: number;
	indexLinesAfter?: number;
}

type DreamRun = RunningDreamRun | FinishedDreamRun | NoticedDreamRun;

interface DreamState {
	lastAttempt?: string;
	lastSuccess?: string;
	/** Where counting starts before the first successful run, so messages accumulate across days. */
	firstSince?: string;
	lastRun?: DreamRun;
}

interface DreamFileChange {
	label: string;
	diff: string;
	reason?: string;
}

interface DreamNotice {
	summary: string;
	error?: string;
	files: Array<{ label: string; reason?: string; diff: string }>;
	suggestions?: string[];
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

function isDreamFileChange(value: unknown): value is DreamFileChange {
	if (!value || typeof value !== "object") return false;
	const file = value as Record<string, unknown>;
	return typeof file.label === "string" && typeof file.diff === "string" && (file.reason === undefined || typeof file.reason === "string");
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
	};
	if (typeof raw.finishedAt !== "string") return base;
	const common = {
		...base,
		finishedAt: raw.finishedAt,
		...(typeof raw.error === "string" ? { error: raw.error } : {}),
		...(typeof raw.indexLinesBefore === "number" ? { indexLinesBefore: raw.indexLinesBefore } : {}),
		...(typeof raw.indexLinesAfter === "number" ? { indexLinesAfter: raw.indexLinesAfter } : {}),
	};
	if (raw.noticed === true) return { ...common, noticed: true };
	return {
		...common,
		...(raw.noticed === false ? { noticed: false } : {}),
		...(Array.isArray(raw.files) && raw.files.every(isDreamFileChange) ? { files: raw.files } : {}),
		...(Array.isArray(raw.suggestions) && raw.suggestions.every((line): line is string => typeof line === "string") ? { suggestions: raw.suggestions } : {}),
	};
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

function mutexHasExpired(since: number): boolean {
	return Date.now() - since >= LOCK_MUTEX_STALE_MS;
}

function mutexIsStale(pid: number, since: number): boolean {
	return (Number.isInteger(pid) && pid > 0 && !processAlive(pid)) || mutexHasExpired(since);
}

function reclaimLockMutex(mutex: string): void {
	const stat = fs.statSync(mutex);
	if (!stat.isDirectory()) {
		// Recover pre-upgrade mutex files. Unlink cannot remove a new mutex directory.
		const pid = Number(fs.readFileSync(mutex, "utf-8").trim().split(/\s+/)[0]);
		if (mutexIsStale(pid, stat.mtimeMs)) fs.unlinkSync(mutex);
		return;
	}
	const [owner] = fs.readdirSync(mutex);
	if (owner) {
		const marker = path.join(mutex, owner);
		const pid = Number(owner.split("-", 1)[0]);
		if (!mutexIsStale(pid, fs.statSync(marker).mtimeMs)) return;
		fs.unlinkSync(marker);
	}
	fs.rmdirSync(mutex);
}

function withLockMutex<T>(fn: () => T, retries = 0): T | undefined {
	fs.mkdirSync(dreamDir(), { recursive: true });
	const mutex = `${lockPath()}.mutex`;
	for (let stage = 0; stage < 2; stage++) {
		const owner = `${process.pid}-${randomUUID()}`;
		const staged = `${mutex}.${owner}`;
		const tryAcquire = () => {
			try {
				// Publish the owner marker with the directory. Rename cannot replace a nonempty directory.
				fs.renameSync(staged, mutex);
				return true;
			} catch (error) {
				if (!["EEXIST", "ENOTEMPTY", "ENOTDIR", "EPERM", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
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
			if (!acquired) return undefined;
			if (!mutexHasExpired(fs.statSync(path.join(mutex, owner)).mtimeMs)) return fn();
			// A pause before publication can exhaust the lease. Retry with a new owner marker.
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
	return undefined;
}

function acquireLock(now: number, id: string): boolean {
	return withLockMutex(() => {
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
	withLockMutex(() => {
		const lock = lockPath();
		const owner = lockOwner(lock);
		if (owner ? owner === id : readState().lastRun?.id === id) fs.rmSync(lock, { force: true });
	}, 3);
}

function newRunId(now: number): string {
	const date = new Date(now);
	const pad = (n: number) => String(n).padStart(2, "0");
	const minute = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}`;
	const second = `${minute}${pad(date.getSeconds())}`;
	for (let n = 0; ; n++) {
		const id = n === 0 ? minute : n === 1 ? second : `${second}-${n}`;
		if (!fs.existsSync(reportPath(id))) return id;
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
	return files;
}

function entryTime(entry: any): number {
	const raw = entry?.timestamp ?? entry?.message?.timestamp;
	return typeof raw === "number" ? raw : Date.parse(raw);
}

const userMessageTimes = new Map<string, { offset: number; times: number[] }>();

async function countUserMessagesSince(sinceMs: number, enough: number): Promise<number> {
	let count = 0;
	for (const file of sessionFilesModifiedAfter(sinceMs)) {
		let scanned = userMessageTimes.get(file);
		try {
			const size = (await fs.promises.stat(file)).size;
			if (!scanned || size < scanned.offset) scanned = { offset: 0, times: [] };
			if (size > scanned.offset) {
				const handle = await fs.promises.open(file, "r");
				const buffer = Buffer.alloc(size - scanned.offset);
				try {
					await handle.read(buffer, 0, buffer.length, scanned.offset);
				} finally {
					await handle.close();
				}
				const complete = buffer.lastIndexOf(0x0a) + 1;
				for (const line of buffer.subarray(0, complete).toString("utf-8").split("\n")) {
					if (!line.includes('"user"')) continue;
					let entry: any;
					try { entry = JSON.parse(line); } catch { continue; }
					if (entry?.type === "message" && entry.message?.role === "user") scanned.times.push(entryTime(entry));
				}
				scanned.offset += complete;
			}
		} catch {
			continue;
		}
		userMessageTimes.set(file, scanned);
		count += scanned.times.filter((time) => time > sinceMs).length;
		if (count >= enough) return count;
	}
	return count;
}

function messageText(message: any): string {
	return typeof message?.content === "string" ? message.content
		: Array.isArray(message?.content) ? message.content.filter((part: any) => part?.type === "text").map((part: any) => part.text).join("\n")
		: "";
}

/** Latest summaries, full user messages, and later assistant entries in (since, until]. */
export function buildDreamInput(sinceMs: number, untilMs: number): { text: string; summaries: number; messages: number; entries: number } {
	const items: Array<{ time: number; block: string; kind: "summary" | "user" | "assistant" }> = [];
	for (const file of sessionFilesModifiedAfter(sinceMs)) {
		let raw: string;
		try { raw = fs.readFileSync(file, "utf-8"); } catch { continue; }
		const window: any[] = [];
		for (const line of raw.split("\n")) {
			let entry: any;
			try { entry = JSON.parse(line); } catch { continue; }
			const time = entryTime(entry);
			if (time > sinceMs && time <= untilMs) window.push(entry);
		}
		const latest = window.findLastIndex((entry) => entry.type === "compaction");
		for (let index = 0; index < window.length; index++) {
			const entry = window[index];
			const message = entry.type === "message" ? entry.message : undefined;
			let kind: "summary" | "user" | "assistant";
			let text: string;
			if (index === latest) {
				kind = "summary";
				text = entry.summary;
			} else if (message?.role === "user") {
				kind = "user";
				text = messageText(message);
			} else if (index > latest && message?.role === "assistant") {
				kind = "assistant";
				const fullText = messageText(message);
				let excerpt = "";
				for (const char of fullText) {
					if (Buffer.byteLength(excerpt + char, "utf-8") > 600) break;
					excerpt += char;
				}
				const calls = (Array.isArray(message.content) ? message.content : []).filter((part: any) => part?.type === "toolCall")
					.map((part: any) => `tool_call ${part.name} ${JSON.stringify(part.arguments)}`);
				text = [excerpt, ...calls].filter(Boolean).join("\n");
				if (!text) continue;
			} else continue;
			const time = entryTime(entry);
			const head = `## ${new Date(time).toISOString()} ${kind} · entryId=${entry.id} · sessionFile=${file}`;
			items.push({ time, kind, block: `${head}\n${text}\n` });
		}
	}
	items.sort((a, b) => a.time - b.time);
	const summaries = items.filter((item) => item.kind === "summary").length;
	const messages = items.filter((item) => item.kind === "user").length;
	const entries = items.length - summaries - messages;
	const header = ["# Tape dream input",
		`Range: ${new Date(sinceMs).toISOString()} → ${new Date(untilMs).toISOString()}`,
		`Items: ${summaries} summaries, ${messages} user messages, ${entries} entries`].join("\n");
	return { text: [header, ...items.map((item) => item.block)].join("\n\n"), summaries, messages, entries };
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
	const since = state.lastSuccess ?? state.firstSince ?? new Date(now - settings.minHours * HOUR_MS).toISOString();
	if (!state.lastSuccess && !state.firstSince) writeState({ ...state, firstSince: since });
	if (await countUserMessagesSince(Date.parse(since), settings.minMessages) < settings.minMessages) return "too-few-messages";
	const id = newRunId(now);
	if (!acquireLock(now, id)) return "locked";

	const startedAt = new Date(now).toISOString();
	pruneRuns(RUNS_KEPT - 1);
	writeState({ ...readState(), lastAttempt: startedAt, lastRun: { id, since, startedAt } });

	const fail = (error: unknown) => {
		updateRun(id, (run) => ({ id: run.id, since: run.since, startedAt: run.startedAt, pid: run.pid, finishedAt: new Date().toISOString(), error: error instanceof Error ? error.message : String(error) }));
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
		child.on("exit", () => onExit?.());
		child.unref();
	} catch (error) {
		fail(error);
	}
	return "started";
}

function reasonFor(report: string, label: string): string | undefined {
	for (const line of report.split("\n")) {
		const match = line.match(/^\s*[-*]\s+`?([^`:]+)`?:\s*(.+)$/);
		if (match && match[1].trim() === label) return match[2].trim();
	}
	return undefined;
}

function summarize(files: DreamFileChange[], before: number, after: number): string {
	if (files.length === 0) return "No changes";
	const others = files.filter((file) => file.label !== "MEMORY.md").length;
	return `MEMORY.md ${before}→${after} lines · ${others} other files`;
}

function suggestionsFor(report: string): string[] {
	const section = report.match(/^## Suggestions\s*\n([\s\S]*?)(?=^## |$(?![\s\S]))/m)?.[1] ?? "";
	return section.split("\n").filter((line) => /^\s*[-*]\s+/.test(line))
		.map((line) => line.replace(/^\s*[-*]\s+/, "").trim());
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

	const files = run.finishedAt ? (run.files ?? []) : [];
	const notice: DreamNotice = {
		summary: summarize(files, run.finishedAt ? (run.indexLinesBefore ?? 0) : 0, run.finishedAt ? (run.indexLinesAfter ?? 0) : 0),
		files: files.map(({ label, reason, diff }) => ({ label, reason, diff })),
		suggestions: run.finishedAt ? run.suggestions : undefined, report: reportPath(run.id),
	};
	if (!run.finishedAt) {
		notice.error = reportTail(run.id) ?? "the dream process exited without a result";
		releaseLock(run.id);
	} else if (run.error) {
		notice.error = run.error;
	}
	pi.appendEntry(ENTRY_TYPE, notice);
	updateRun(run.id, (current) => ({
		id: current.id,
		since: current.since,
		startedAt: current.startedAt,
		pid: current.pid,
		noticed: true,
		finishedAt: current.finishedAt ?? new Date(now).toISOString(),
		error: notice.error,
		...(current.finishedAt ? { indexLinesBefore: current.indexLinesBefore, indexLinesAfter: current.indexLinesAfter } : {}),
	}));
}

export function registerDreamRenderer(pi: ExtensionAPI): void {
	pi.registerEntryRenderer?.(ENTRY_TYPE, (entry, _options, theme) => {
		const data = entry.data as DreamNotice;
		const lines = [theme.fg("dim", "────────"), theme.bold("Dream"), "",
			data.error ? theme.fg("error", `Failed: ${data.error}`) : data.summary];
		for (const file of data.files) {
			lines.push("", `${file.label}${file.reason ? ` — ${file.reason}` : ""}`, renderDiff(file.diff));
		}
		if (data.suggestions?.length) lines.push("", theme.bold("Suggestions"), ...data.suggestions.map((line) => `- ${line}`));
		if (data.report) lines.push("", theme.fg("dim", `report: ${data.report}`));
		lines.push(theme.fg("dim", "────────"));
		return new Text(lines.join("\n"), 1, 0);
	});
}

let activeRun: {
	id: string;
	since: string;
	startedAt: string;
	inputDir: string;
	indexLinesBefore: number;
	report?: string;
	error?: string;
	/** Set once the agent run has settled, after any automatic retries. */
	settled?: boolean;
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

function lineCount(content: string | null): number {
	if (!content) return 0;
	return content.split("\n").length - (content.endsWith("\n") ? 1 : 0);
}

export function dreamSessionStart(): void {
	if (!process.env[DREAM_ENV]) return;
	const run = readState().lastRun;
	if (!run || run.finishedAt) return;
	const inputDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-tape-dream-"));
	activeRun = { id: run.id, since: run.since, startedAt: run.startedAt, inputDir, indexLinesBefore: lineCount(readOptional(path.join(memoryDir(), "MEMORY.md"))), originals: new Map() };
	fs.writeFileSync(path.join(inputDir, "input.md"), buildDreamInput(Date.parse(run.since), Date.parse(run.startedAt)).text);
}

export function dreamPromptSection(): string | undefined {
	if (!activeRun) return undefined;
	const files = memoryFiles();
	const values: Record<string, string> = {
		input: path.join(activeRun.inputDir, "input.md"),
		since: activeRun.since,
		until: activeRun.startedAt,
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
			const backup = path.join(backupDir(activeRun.id), label);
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
	activeRun.error = !last ? "the dream run ended without an assistant reply" : last.stopReason === "error" || last.stopReason === "aborted"
		? last.errorMessage || `model run ${last.stopReason}`
		: undefined;
	activeRun.report = (last?.content ?? []).filter((part) => part?.type === "text").map((part) => part.text).join("\n");
}

export function dreamAgentSettled(event: AgentSettledEvent): void {
	if (activeRun && !event.aborted) activeRun.settled = true;
}

export function dreamSessionShutdown(): void {
	if (!activeRun) return;
	const run = activeRun;
	activeRun = null;
	if (!run.settled) run.error = "the dream run was interrupted";
	const files: DreamFileChange[] = [];
	for (const [target, original] of run.originals) {
		const current = readOptional(target);
		if (current === original.content) {
			fs.rmSync(path.join(backupDir(run.id), original.label), { force: true });
			continue;
		}
		files.push({
			label: original.label,
			diff: generateDiffString(original.content ?? "", current ?? "").diff,
			reason: reasonFor(run.report ?? "", original.label),
		});
	}
	if (![...run.originals.values()].some((original) => original.content !== null && files.some((file) => file.label === original.label))) {
		fs.rmSync(backupDir(run.id), { recursive: true, force: true });
	}
	fs.rmSync(run.inputDir, { recursive: true, force: true });
	const finishedAt = new Date().toISOString();
	updateRun(run.id, (current) => {
		const common = {
			id: current.id,
			since: current.since,
			startedAt: current.startedAt,
			pid: current.pid,
			finishedAt,
			error: run.error,
			indexLinesBefore: run.indexLinesBefore,
			indexLinesAfter: lineCount(readOptional(path.join(memoryDir(), "MEMORY.md"))),
		};
		return current.noticed
			? { ...common, noticed: true }
			: { ...common, files, suggestions: suggestionsFor(run.report ?? "") };
	}, run.error ? {} : { lastSuccess: run.startedAt });
	releaseLock(run.id);
}
