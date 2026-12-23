// The memory plugin on a test server and one session's worker, with a faux model: the memory tool on the shared
// memory directory, the memory section as a context's snapshot, and a Dream run of this session's conversations.
// One server and one worker for the file: the cases run in order, each on what the cases before it left.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, before, it } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import { TEST_MODEL_PROVIDER, type TestHarness, type TestServer, testHarness, testServer } from "@earendil-works/pi-roam/v1/testing";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-roam/v1/worker";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "tape-roam-"));
const memory = path.join(agentDir, "tape", "memory");
const dreamRoam = path.join(agentDir, "tape", "dream-roam");
process.env.PI_CODING_AGENT_DIR = agentDir;

let t: TestServer;
let h: TestHarness;
before(async () => {
	t = await testServer({ plugins: [ROOT, TEST_MODEL_PROVIDER] }, context);
	h = await testHarness(t, { plugins: [ROOT] }, context);
});
after(async () => {
	try {
		await h?.close(context);
	} finally {
		await t?.close(context);
		fs.rmSync(agentDir, { recursive: true, force: true });
	}
});

const textOf = (m: any) => (typeof m.content === "string" ? m.content : m.content.filter((b: any) => b.type === "text").map((b: any) => b.text).join(""));
const say = (text: string) => fauxAssistantMessage([fauxText(text)]);
const call = (name: string, args: Record<string, any>) => fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" });
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function eventually<T>(f: () => T | undefined | false | Promise<T | undefined | false>, ms = 30_000): Promise<T> {
	for (const end = Date.now() + ms; ; ) {
		const v = await f();
		if (v) return v;
		if (Date.now() > end) throw new Error("timed out");
		await sleep(25);
	}
}

/** The model's answers: Dream's input gets `dream`'s steps in turn, every other request the queue's next. */
const queue: unknown[] = [];
const dream: unknown[] = [];
const dreamRequests: string[] = [];
const router = (ctx: any) => {
	const firstUser = textOf(ctx.messages.find((m: any) => m.role === "user") ?? { content: "" });
	if (firstUser.startsWith("# Dream input")) {
		dreamRequests.push(firstUser);
		return (dream.shift() as never) ?? say("## Changes\nNo changes\n## Suggestions\n");
	}
	return (queue.shift() as never) ?? say("(empty)");
};
const tool = async (args: Record<string, any>) => {
	queue.push(call("memory", args), say("ok"));
	await h.ask("use memory", context);
	return h.results().at(-1)!;
};

it("lists, writes, edits, and reads files in the shared memory directory", async () => {
	h.respond(Array(200).fill(router));
	assert.equal((await tool({ action: "list" })).text, "No memory files.");
	assert.match((await tool({ action: "write", path: "MEMORY.md", content: "- see topic.md\n" })).text, /Successfully wrote to MEMORY\.md/);
	await tool({ action: "write", path: "notes/topic.md", content: "one\ntwo\n" });
	assert.match((await tool({ action: "edit", path: "notes/topic.md", edits: [{ oldText: "two", newText: "three" }] })).text, /Successfully replaced 1 block\(s\) in notes\/topic\.md\./);
	assert.equal(fs.readFileSync(path.join(memory, "notes", "topic.md"), "utf8"), "one\nthree\n");
	assert.equal((await tool({ action: "read", path: "notes/topic.md" })).text, "one\nthree\n");
	assert.match((await tool({ action: "list" })).text, /^MEMORY\.md  1 lines  \S+  \d{4}-\d\d-\d\d \d\d:\d\d\nnotes\/topic\.md  2 lines  /);
	const outside = await tool({ action: "read", path: "../outside.md" });
	assert.equal(outside.isError, true);
	assert.match(outside.text, /`path` must be a file in the memory directory\./);
	assert.match((await tool({ action: "read" })).text, /`path` is required for read\./);
	assert.match((await tool({ action: "write", path: "MEMORY.md", content: "x\n".repeat(101) })).text, /MEMORY\.md would be 101\/100 lines, 0\.2KB\/10KB\. Keep it within the limit: move details to other files\./);
	assert.equal(
		(await tool({ action: "write", path: "MEMORY.md", content: "x\n".repeat(90) })).text,
		"Successfully wrote to MEMORY.md\n\n[MEMORY.md is at 90/100 lines, 0.2KB/10KB. Tidy it: move details to other files.]",
	);
	assert.equal(fs.existsSync(`${memory}.lock`), false);
});

it("keeps the memory section the context first showed, while MEMORY.md changes", async () => {
	fs.writeFileSync(path.join(memory, "MEMORY.md"), "- first\n");
	queue.push(say("a"));
	await h.ask("one", context);
	// The context showed the index as it was at its first request, before the first case wrote MEMORY.md.
	const first = h.sections().get("memory")!;
	assert.match(first, /<memory path="MEMORY.md">\n\n<\/memory>/);
	queue.push(say("b"));
	await h.ask("two", context);
	assert.equal(h.sections().get("memory"), first);
	assert.match(first, /^<memory>\nMemory from past sessions: /);
});

it("Dream reviews this session's conversations once due, changes memory with the memory tool, and leaves a notice", async () => {
	fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({ "pi-tape": { dream: { enabled: true, minHours: 1, minMessages: 1 } } }));
	dream.push(call("memory", { action: "write", path: "dream.md", content: "learned\n" }), say("## Changes\n- dream.md: new\n## Suggestions\n- AGENTS.md: one"));
	queue.push(say("noted"));
	await h.ask("remember that I like tea", context);
	const state = await eventually(() => {
		try {
			const s = JSON.parse(fs.readFileSync(path.join(dreamRoam, "state.json"), "utf8")).sessions[h.session];
			return s?.lastSuccess && s;
		} catch {
			return undefined;
		}
	});
	assert.match(dreamRequests[0]!, /^# Dream input\nRange: [^\n]+\n\n## conversation=1\n\n### entryId=\d+ · [^\n]+\n\[User\]: use memory\n/);
	assert.match(dreamRequests[0]!, /\n### entryId=\d+ · [^\n]+\n\[User\]: remember that I like tea$/);
	assert.doesNotMatch(dreamRequests[0]!, /<sender/, "the sender block is left out");
	assert.ok(Object.keys(state.cursors).length > 0);
	assert.equal(fs.readFileSync(path.join(memory, "dream.md"), "utf8"), "learned\n");
	assert.equal(fs.existsSync(path.join(agentDir, "tape", "dream", "lock")), false);
	const reports = fs.readdirSync(dreamRoam).filter((name) => name.endsWith(".md"));
	assert.equal(reports.length, 1);
	const durable = (await h.harness(context)).durable;
	const main = (await durable.root(context))!;
	const notice = await eventually(async () => {
		const entries = (await main.entries({}, 50, undefined, context)).items;
		return entries.find((e) => e.kind === "tshuw.memory.dream");
	});
	assert.deepEqual(notice.data, { text: `Dream: 1 file changed · 1 suggestion · report: ${path.join(dreamRoam, reports[0]!)}`, failed: false });
	assert.equal(notice.model, undefined);
});

it("the Dream conversation has only the memory tool", async () => {
	const durable = (await h.harness(context)).durable;
	const { DreamConversations } = await import("../own.ts");
	const ids = (await durable.snapshot(DreamConversations, context))!.ids;
	assert.equal(ids.length, 1);
	const agent = await (await durable.conversation(ids[0] as never, context))!.agent(context);
	assert.deepEqual(agent.tools.map((tool) => tool.name), ["memory"]);
});

it("a failed run releases the lock, moves no cursor, and leaves a failed notice; its input leaves Dream's own conversations out", async () => {
	const statePath = path.join(dreamRoam, "state.json");
	const all = JSON.parse(fs.readFileSync(statePath, "utf8"));
	const before = all.sessions[h.session];
	all.sessions[h.session] = { ...before, lastAttempt: new Date(Date.now() - 2 * 3_600_000).toISOString() };
	fs.writeFileSync(statePath, JSON.stringify(all));
	queue.push(say("noted"));
	await h.ask("I prefer green tea", context);
	dream.push(fauxAssistantMessage([], { stopReason: "error", errorMessage: "invalid request" }));
	const requests = dreamRequests.length;
	// A new worker checks at its start (the old one checked within the hour).
	await h.restart(context);
	const durable = (await h.harness(context)).durable;
	const main = (await durable.root(context))!;
	const failed = await eventually(async () => (await main.entries({}, 50, undefined, context)).items.find((e) => e.kind === "tshuw.memory.dream" && (e.data as { failed: boolean }).failed));
	assert.match((failed.data as { text: string }).text, /^Dream failed: /);
	const input = dreamRequests[requests]!;
	assert.match(input, /\n\[User\]: I prefer green tea\n/);
	assert.doesNotMatch(input, /remember that I like tea/, "the cursor moved past the first run's entries");
	assert.doesNotMatch(input, /# Dream input[\s\S]*# Dream input/, "Dream's own conversation is left out");
	assert.deepEqual(JSON.parse(fs.readFileSync(statePath, "utf8")).sessions[h.session].cursors, before.cursors);
	assert.equal(fs.existsSync(path.join(agentDir, "tape", "dream", "lock")), false);
});
