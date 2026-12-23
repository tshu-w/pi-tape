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
