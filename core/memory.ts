// Memory files, independent of the host: the index as the system prompt shows it, path checks, and writes that hold a
// lock shared by every process using the directory and replace a file whole.
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { withMutex } from "./mutex.js";

export const INDEX = "MEMORY.md", MAX_LINES = 100, MAX_BYTES = 10 * 1024;
export const CUT_NOTICE = "[MEMORY.md is cut at 100 lines/10KB; the rest is not loaded. Move details to other files.]";
export const INSTRUCTIONS = "Memory from past sessions: what you learned and should know without searching for it, such as the user's preferences and corrections, lasting facts and decisions, and where things live. It is shared by all sessions, in every project and environment.\nRead a file in the memory directory when its index line matches the task. Update memory when you learn something worth keeping.\nAGENTS.md takes precedence over memory.";
const LOCK_STALE_MS = 10_000, LOCK_WAIT_MS = 30_000;
/** A write's file before it replaces its target, in the target's directory. */
const TEMP = /^\.pi-tape-[0-9a-f-]{36}\.tmp$/;

export const isSubpath = (root: string, target: string) => { const r = path.relative(root, target); return !!r && r !== ".." && !r.startsWith(`..${path.sep}`) && !path.isAbsolute(r); };

export function memoryFiles(dir: string): string[] {
	try { return (fs.readdirSync(dir, { recursive: true, withFileTypes: true }) as fs.Dirent[]).filter(d => d.isFile() && !TEMP.test(d.name)).map(d => path.relative(dir, path.join(d.parentPath, d.name)).split(path.sep).join("/")).sort(); }
	catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return []; throw e; }
}

export const sizeOf = (s: string) => ({ lines: s ? s.split("\n").length - (s.endsWith("\n") ? 1 : 0) : 0, bytes: Buffer.byteLength(s) });
export const usageText = ({ lines, bytes }: { lines: number; bytes: number }) => `${lines}/${MAX_LINES} lines, ${(bytes / 1024).toFixed(1)}KB/10KB`;

/** The index of `dir` as the system prompt's memory section, cut at the caps, with its size. */
export function readIndex(dir: string) {
	let content = "";
	try { content = fs.readFileSync(path.join(dir, INDEX), "utf-8"); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
	const { lines, bytes } = sizeOf(content);
	let retained = content;
	if (lines > MAX_LINES || bytes > MAX_BYTES) {
		retained = "";
		for (let i = 0, s = 0, retainedBytes = 0; i < MAX_LINES && s < content.length; i++) {
			const nl = content.indexOf("\n", s), e = nl === -1 ? content.length : nl + 1, line = content.slice(s, e);
			const next = retainedBytes + Buffer.byteLength(line, "utf-8");
			if (next > MAX_BYTES) break;
			retained += line; retainedBytes = next; s = e;
		}
		retained = `${retained}\n${CUT_NOTICE}`;
	}
	return { section: `${INSTRUCTIONS}\n\n<memory path="${INDEX}">\n${retained.trimEnd()}\n</memory>`, lines, bytes };
}

/** `file` in `root`, refused outside it or through a symbolic link: its full path and its path relative to `root`. */
export function guard(root: string, file: string): { full: string; rel: string } {
	const outside = () => new Error("`path` must be a file in the memory directory.");
	const full = path.resolve(root, file);
	if (!isSubpath(root, full)) throw outside();
	const rel = path.relative(root, full);
	for (let at = root, parts = rel.split(path.sep), i = 0; i < parts.length; i++) {
		at = path.join(at, parts[i]!);
		try { if (fs.lstatSync(at).isSymbolicLink()) throw new Error(`\`path\` must not go through a symbolic link: ${path.relative(root, at).split(path.sep).join("/")}`); }
		catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") break; throw e; }
	}
	if (fs.existsSync(root)) {
		const realRoot = fs.realpathSync(root);
		for (let cur = full; ; cur = path.dirname(cur)) {
			try { const real = fs.realpathSync(cur); if (real !== realRoot && !real.startsWith(realRoot + path.sep)) throw outside(); break; }
			catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") continue; throw e; }
		}
	}
	return { full, rel: rel.split(path.sep).join("/") };
}

export const isIndex = (root: string, file: string) => guard(root, file).rel.toLowerCase() === INDEX.toLowerCase();

const holding = new AsyncLocalStorage<() => boolean>();

/**
 * `fn` holding the lock of memory directory `dir`, `<dir>.lock`, which every process writing memory files takes: a
 * read, change, and write inside it loses no other writer's update. A holder stalled past 10 seconds loses the lock,
 * and its writes are refused from then on.
 */
export const withMemoryLock = <T>(dir: string, fn: () => Promise<T>, signal?: AbortSignal) =>
	withMutex(`${dir}.lock`, LOCK_STALE_MS, LOCK_WAIT_MS, held => holding.run(held, fn), signal);

/**
 * Writes `content` to `file` in memory directory `root` within `withMemoryLock`: through a file beside it renamed over
 * it, so a reader sees the old or the new content whole, with the old file's mode.
 */
export async function writeMemoryFile(root: string, file: string, content: string) {
	const held = holding.getStore();
	if (!held) throw new Error("Memory files are written only within the memory lock.");
	const m = sizeOf(content);
	if (isIndex(root, file) && (m.lines > MAX_LINES || m.bytes > MAX_BYTES)) throw new Error(`${INDEX} would be ${usageText(m)}. Keep it within the limit: move details to other files.`);
	await fs.promises.mkdir(path.dirname(guard(root, file).full), { recursive: true });
	const target = guard(root, file).full, temp = path.join(path.dirname(target), `.pi-tape-${randomUUID()}.tmp`);
	let mode: number | undefined;
	try { mode = (await fs.promises.stat(target)).mode & 0o7777; } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
	try {
		await fs.promises.writeFile(temp, content, { flag: "wx" });
		if (mode !== undefined) await fs.promises.chmod(temp, mode);
		if (!held()) throw new Error("The memory lock was lost; the file is unchanged.");
		await fs.promises.rename(temp, target);
	} catch (e) {
		await fs.promises.rm(temp, { force: true });
		throw e;
	}
}

/** The `memory` tool's texts, the same in every host. */
export const TOOL_DESCRIPTION = "Read and update memory files. `list` lists them; `read` reads one; `write` creates or overwrites one; `edit` replaces exact text in one.";
export const ACTIONS = ["list", "read", "write", "edit"] as const;
export type Action = (typeof ACTIONS)[number];
export const ACTION_DESCRIPTION = "Action to perform";
export const PATH_DESCRIPTION = "Path to the file for read, write, and edit, relative to the memory directory";
const FOR = { path: "read, write, and edit", offset: "read", limit: "read", content: "write", edits: "edit" } as const;
const REQUIRED = { list: [], read: ["path"], write: ["path", "content"], edit: ["path", "edits"] } as const;

/** Refuses an argument `action` does not take, and one it needs that is missing. */
export function checkArgs(action: Action, args: Record<string, unknown>) {
	for (const [name, value] of Object.entries(args)) if (value !== undefined && name in FOR && !FOR[name as keyof typeof FOR].includes(action)) throw new Error(`\`${name}\` is only valid for ${FOR[name as keyof typeof FOR]}.`);
	for (const name of REQUIRED[action]) if (args[name] === undefined) throw new Error(`\`${name}\` is required for ${action}.`);
}

/** Bytes as Pi shows a size. */
export const formatSize = (bytes: number) => bytes < 1024 ? `${bytes}B` : bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)}KB` : `${(bytes / (1024 * 1024)).toFixed(1)}MB`;

/** `list`'s answer: each memory file with its lines, size, and last change. */
export function listText(dir: string) {
	const rows = memoryFiles(dir).map(file => {
		const full = path.join(dir, file), { lines, bytes } = sizeOf(fs.readFileSync(full, "utf8"));
		return `${file}  ${lines} lines  ${formatSize(bytes)}  ${fs.statSync(full).mtime.toISOString().slice(0, 16).replace("T", " ")}`;
	});
	return rows.length ? rows.join("\n") : "No memory files.";
}

/** The notice for an index at 90% of either cap, else undefined. */
export const nearLimit = (dir: string) => { const m = readIndex(dir); return m.lines >= MAX_LINES * 0.9 || m.bytes >= MAX_BYTES * 0.9 ? `[${INDEX} is at ${usageText(m)}. Tidy it: move details to other files.]` : undefined; };

/** `content` with `notice` after its last text, a blank line between. */
export const appendNotice = <T extends { type: string; text?: string }>(content: T[], notice: string): T[] => {
	const last = content.findLastIndex(p => p.type === "text");
	return content.map((p, i) => (i === last && p.type === "text" ? { ...p, text: `${p.text}\n\n${notice}` } : p));
};
