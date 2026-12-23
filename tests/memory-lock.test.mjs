import "./isolated.mjs";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { loadExtension, makeAgentDir } from "./harness.mjs";

const agentDir = makeAgentDir();
const memory = path.join(agentDir, "tape", "memory");
const core = await loadExtension("../core/memory");
const writer = fileURLToPath(new URL("./fixtures/memory-writer.mjs", import.meta.url));

const run = (args) => new Promise((resolve, reject) => {
	const child = spawn(process.execPath, [writer, ...args], { stdio: ["ignore", "inherit", "inherit"] });
	child.on("error", reject);
	child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`writer exited ${code}`))));
});

test("writers in separate processes, each reading and changing a file within the memory lock, lose no update", async () => {
	const names = ["a", "b", "c", "d"], count = 25;
	await Promise.all(names.map((name) => run([memory, "notes/log.md", name, String(count)])));
	const lines = fs.readFileSync(path.join(memory, "notes", "log.md"), "utf8").trimEnd().split("\n");
	assert.equal(lines.length, names.length * count);
	for (const name of names) assert.deepEqual(lines.filter((line) => line.startsWith(`${name} `)), Array.from({ length: count }, (_, i) => `${name} ${i}`));
	assert.deepEqual(core.memoryFiles(memory), ["notes/log.md"]);
	assert.equal(fs.existsSync(`${memory}.lock`), false);
});

test("a write replaces the file whole, keeps its mode, and leaves no temporary file", async () => {
	const file = path.join(memory, "mode.md");
	fs.mkdirSync(memory, { recursive: true });
	fs.writeFileSync(file, "old\n");
	fs.chmodSync(file, 0o600);
	const before = fs.statSync(file).ino;
	await core.withMemoryLock(memory, () => core.writeMemoryFile(memory, "mode.md", "new\n"));
	assert.equal(fs.readFileSync(file, "utf8"), "new\n");
	assert.equal(fs.statSync(file).mode & 0o777, 0o600);
	assert.notEqual(fs.statSync(file).ino, before, "renamed over, not written in place");
	assert.deepEqual(fs.readdirSync(memory).filter((name) => name.endsWith(".tmp")), []);
});

test("a write outside the memory lock is refused", async () => {
	await assert.rejects(core.writeMemoryFile(memory, "outside.md", "x\n"), /only within the memory lock/);
	assert.equal(fs.existsSync(path.join(memory, "outside.md")), false);
});

test("a holder that lost the lock to a reclaimer leaves the file unchanged", async () => {
	const file = path.join(memory, "lost.md");
	fs.writeFileSync(file, "kept\n");
	await assert.rejects(core.withMemoryLock(memory, async () => {
		// Another process reclaims the lock while this holder is stalled.
		const lock = `${memory}.lock`;
		for (const name of fs.readdirSync(lock)) fs.unlinkSync(path.join(lock, name));
		fs.writeFileSync(path.join(lock, `${process.pid}-other`), "");
		await core.writeMemoryFile(memory, "lost.md", "lost\n");
	}), /memory lock was lost/);
	assert.equal(fs.readFileSync(file, "utf8"), "kept\n");
	assert.deepEqual(fs.readdirSync(memory).filter((name) => name.endsWith(".tmp")), []);
	fs.rmSync(`${memory}.lock`, { recursive: true, force: true });
});

test("a lock held by a process that is gone is reclaimed", async () => {
	const lock = `${memory}.lock`;
	fs.mkdirSync(lock);
	fs.writeFileSync(path.join(lock, "2147483647-dead"), "");
	await core.withMemoryLock(memory, () => core.writeMemoryFile(memory, "after-crash.md", "ok\n"));
	assert.equal(fs.readFileSync(path.join(memory, "after-crash.md"), "utf8"), "ok\n");
	assert.equal(fs.existsSync(lock), false);
});

test.after(() => fs.rmSync(agentDir, { recursive: true, force: true }));

test("a holder working past the stale time keeps the lock, and a waiter that acquires after it is not reclaimed at once", async () => {
	const { withMutex } = await loadExtension("../core/mutex");
	const mutex = path.join(agentDir, "beat.lock"), STALE = 200;
	const order = [];
	let bHeld;
	const a = withMutex(mutex, STALE, 5000, async (held) => {
		order.push("a");
		await new Promise((resolve) => setTimeout(resolve, 3 * STALE));
		assert.equal(held(), true, "a's heartbeat kept the lock past the stale time");
		order.push("a-end");
	});
	await new Promise((resolve) => setTimeout(resolve, 20));
	// b waits longer than the stale time before it acquires; c then tries at once.
	const b = withMutex(mutex, STALE, 5000, async (held) => {
		order.push("b");
		bHeld = held;
		await new Promise((resolve) => setTimeout(resolve, 50));
		assert.equal(held(), true, "c did not reclaim b");
		order.push("b-end");
	});
	const c = (async () => {
		while (!bHeld) await new Promise((resolve) => setTimeout(resolve, 5));
		return withMutex(mutex, STALE, 5000, async () => { order.push("c"); });
	})();
	await Promise.all([a, b, c]);
	assert.deepEqual(order, ["a", "a-end", "b", "b-end", "c"]);
	assert.equal(fs.existsSync(mutex), false);
});
