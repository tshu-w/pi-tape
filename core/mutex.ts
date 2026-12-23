import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

export const processAlive = (pid: number) => { try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; } };

/**
 * A directory mutex shared by processes: an owner renames its staged directory, holding a marker named after its pid,
 * to `mutex`. A holder whose process is gone, or whose marker is older than `staleMs`, is reclaimed; a holder checks
 * `held()` before a change it must not make after losing the mutex. `close()` removes the owner's directory either way.
 */
function openMutex(mutex: string, staleMs: number) {
	const owner = `${process.pid}-${randomUUID()}`, staged = `${mutex}.${owner}`;
	const marker = () => path.join(acquired ? mutex : staged, owner);
	// The marker's mtime is the holder's last sign of life: set on acquisition, as it may have waited longer than `staleMs`.
	const touch = () => { try { const now = new Date(); fs.utimesSync(marker(), now, now); } catch {} };
	const tryAcquire = () => { try { fs.renameSync(staged, mutex); acquired = true; touch(); return true; } catch { return false; } };
	let acquired = false;
	fs.mkdirSync(staged); fs.writeFileSync(path.join(staged, owner), "");
	return {
		attempt(): boolean {
			acquired = tryAcquire();
			if (!acquired) {
				try {
					const [holder] = fs.readdirSync(mutex);
					if (holder) {
						const marker = path.join(mutex, holder);
						if (!(processAlive(Number(holder.split("-", 1)[0])) && Date.now() - fs.statSync(marker).mtimeMs < staleMs)) { fs.unlinkSync(marker); fs.rmdirSync(mutex); }
					} else fs.rmdirSync(mutex);
				} catch {}
				acquired = tryAcquire();
			}
			return acquired;
		},
		held: () => fs.existsSync(path.join(mutex, owner)),
		touch,
		close() { try { const dir = acquired ? mutex : staged; fs.unlinkSync(path.join(dir, owner)); fs.rmdirSync(dir); } catch {} },
	};
}

/** `fn` holding `mutex`, trying `retries` more times 5ms apart; undefined when not acquired or on any error. */
export function withMutexSync<T>(mutex: string, staleMs: number, retries: number, fn: (held: () => boolean) => T): T | undefined {
	fs.mkdirSync(path.dirname(mutex), { recursive: true });
	let m: ReturnType<typeof openMutex> | undefined;
	try {
		m = openMutex(mutex, staleMs);
		for (let i = 0; i <= retries; i++) {
			if (m.attempt()) return fn(m.held);
			if (i < retries) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
		}
		return undefined;
	} catch { return undefined; } finally { m?.close(); }
}

/** `fn` holding `mutex`, waiting for it up to `waitMs`; rejects when the wait ends or `signal` aborts. */
export async function withMutex<T>(mutex: string, staleMs: number, waitMs: number, fn: (held: () => boolean) => Promise<T>, signal?: AbortSignal): Promise<T> {
	await fs.promises.mkdir(path.dirname(mutex), { recursive: true });
	const m = openMutex(mutex, staleMs);
	try {
		for (const end = Date.now() + waitMs; !m.attempt(); ) {
			if (signal?.aborted) throw new Error("Operation aborted");
			if (Date.now() > end) throw new Error(`Timed out waiting for ${mutex}.`);
			await new Promise(resolve => setTimeout(resolve, 10));
		}
		// A holder still working renews its marker, so a slow write is not reclaimed as a stalled one.
		const beat = setInterval(m.touch, Math.max(1, Math.floor(staleMs / 3)));
		beat.unref();
		try { return await fn(m.held); } finally { clearInterval(beat); }
	} finally { m.close(); }
}
