import "./isolated.mjs";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { makeAgentDir } from "./harness.mjs";

const agentDir = makeAgentDir();
const memory = path.join(agentDir, "tape", "memory");
const remote = fs.mkdtempSync(path.join(path.dirname(agentDir), "pi-tape-remote-"));
process.env.PI_TAPE_TEST_REMOTE = remote;
const pi = await import("@earendil-works/pi-coding-agent");
const ai = await import("@earendil-works/pi-ai");

/** A Session with pi-tape and, after it, read, write, and edit that act elsewhere, as pi-exec's in a remote environment. */
async function start() {
	const cwd = fs.mkdtempSync(path.join(path.dirname(agentDir), "pi-tape-cwd-"));
	const faux = ai.fauxProvider({ provider: "faux", models: [{ id: "model" }], tokensPerSecond: 0 });
	const modelRuntime = await pi.ModelRuntime.create({ authPath: path.join(cwd, "auth.json"), modelsPath: null });
	modelRuntime.registerNativeProvider(faux.provider);
	const settingsManager = pi.SettingsManager.create(cwd, agentDir, { projectTrusted: true });
	const extensions = ["../extensions/index.ts", "./fixtures/remote-tools.ts"].map((file) => fileURLToPath(new URL(file, import.meta.url)));
	const resourceLoader = new pi.DefaultResourceLoader({ cwd, agentDir, settingsManager, noExtensions: true, noSkills: true, additionalExtensionPaths: extensions });
	await resourceLoader.reload();
	const { session } = await pi.createAgentSession({ cwd, agentDir, settingsManager, resourceLoader, modelRuntime, model: faux.getModel(), sessionManager: pi.SessionManager.inMemory(cwd) });
	await session.bindExtensions({ mode: "print" });
	const call = async (name, args) => {
		const id = `test-${Math.random().toString(36).slice(2)}`;
		const signal = new AbortController().signal;
		const result = await session.getToolDefinition(name).execute(id, args, signal, undefined, session.extensionRunner.createToolContext(id, signal));
		return result.content.filter((part) => part.type === "text").map((part) => part.text).join("\n");
	};
	return { session, call };
}

test("memory lists, reads, writes, and edits files in the memory directory on this machine, while read and write act remotely", async () => {
	const { session, call } = await start();
	try {
		assert.equal(await call("memory", { action: "list" }), "No memory files.");
		assert.match(await call("memory", { action: "write", path: "MEMORY.md", content: "- see topic.md\n" }), /Successfully wrote/);
		await call("memory", { action: "write", path: "notes/topic.md", content: "one\ntwo\n" });
		assert.match(await call("memory", { action: "edit", path: "notes/topic.md", edits: [{ oldText: "two", newText: "three" }] }), /Successfully replaced/);
		assert.equal(fs.readFileSync(path.join(memory, "notes", "topic.md"), "utf8"), "one\nthree\n");
		assert.equal(await call("memory", { action: "read", path: "notes/topic.md" }), "one\nthree\n");
		assert.match(await call("memory", { action: "list" }), /^MEMORY\.md  1 lines  \S+  \d{4}-\d\d-\d\d \d\d:\d\d\nnotes\/topic\.md  2 lines  /);

		// The tools pi-exec replaces act elsewhere; memory's did not.
		await call("write", { path: path.join(memory, "MEMORY.md"), content: "remote\n" });
		assert.equal(fs.readFileSync(path.join(remote, memory, "MEMORY.md"), "utf8"), "remote\n");
		assert.equal(fs.readFileSync(path.join(memory, "MEMORY.md"), "utf8"), "- see topic.md\n");
		assert.equal(fs.existsSync(path.join(remote, memory, "notes")), false);

		await assert.rejects(call("memory", { action: "read", path: "../outside.md" }), /`path` must be a file in the memory directory\./);
		await assert.rejects(call("memory", { action: "read" }), /`path` is required for read\./);
		await assert.rejects(call("memory", { action: "list", content: "x" }), /`content` is only valid for write\./);
		await assert.rejects(call("memory", { action: "write", path: "MEMORY.md", content: "x\n".repeat(101) }), /MEMORY\.md would be 101\/100 lines, 0\.2KB\/10KB\. Keep it within the limit: move details to other files\./);
		assert.equal(await call("memory", { action: "write", path: "MEMORY.md", content: "x\n".repeat(90) }), `Successfully wrote to MEMORY.md\n\n[MEMORY.md is at 90/100 lines, 0.2KB/10KB. Tidy it: move details to other files.]`);
	} finally {
		session.dispose();
	}
});
