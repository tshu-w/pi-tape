// A Dream run whose answer is no report (no `## Changes` section) fails: a failed notice, no cursor moved.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, before, it } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import { TEST_MODEL_PROVIDER, type TestHarness, type TestServer, testHarness, testServer } from "@earendil-works/pi-roam/v1/testing";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-roam/v1/worker";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "tape-roam-report-"));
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
const router = (ctx: any) => {
	const first = textOf(ctx.messages.find((m: any) => m.role === "user") ?? { content: "" });
	return first.startsWith("# Dream input") ? say("I'm ready to help. What would you like me to do?") : say("ok");
};

it("an answer without the report's sections fails the run", async () => {
	h.respond(Array(50).fill(router));
	fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({ "pi-tape": { dream: { enabled: true, minHours: 1, minMessages: 1 } } }));
	await h.ask("I like tea", context);
	const main = (await (await h.harness(context)).durable.root(context))!;
	let notice: any;
	for (const end = Date.now() + 30_000; notice === undefined; ) {
		notice = (await main.entries({}, 50, undefined, context)).items.find((e) => e.kind === "tshuw.memory.dream");
		if (Date.now() > end) throw new Error("no Dream notice");
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
	assert.equal(notice.data.failed, true, notice.data.text);
	assert.match(notice.data.text, /^Dream failed: the run ended without a complete report · /);
	const state = JSON.parse(fs.readFileSync(path.join(agentDir, "tape", "dream-roam", "state.json"), "utf8")).sessions[h.session];
	assert.equal(state.cursors, undefined);
	assert.equal(state.lastSuccess, undefined);
});

it("a report under translated headings succeeds", async () => {
	h.respond(Array(50).fill((ctx: any) => {
		const first = textOf(ctx.messages.find((m: any) => m.role === "user") ?? { content: "" });
		return first.startsWith("# Dream input") ? say("## 变更\n无\n## 建议\n") : say("ok");
	}));
	const all = JSON.parse(fs.readFileSync(path.join(agentDir, "tape", "dream-roam", "state.json"), "utf8"));
	all.sessions[h.session] = { ...all.sessions[h.session], lastAttempt: new Date(Date.now() - 2 * 3_600_000).toISOString() };
	fs.writeFileSync(path.join(agentDir, "tape", "dream-roam", "state.json"), JSON.stringify(all));
	await h.restart(context);
	h.respond(Array(50).fill((ctx: any) => {
		const first = textOf(ctx.messages.find((m: any) => m.role === "user") ?? { content: "" });
		return first.startsWith("# Dream input") ? say("## 变更\n无\n## 建议\n") : say("ok");
	}));
	const main = (await (await h.harness(context)).durable.root(context))!;
	let notice: any;
	for (const end = Date.now() + 30_000; notice === undefined; ) {
		notice = (await main.entries({}, 100, undefined, context)).items.find((e) => e.kind === "tshuw.memory.dream" && !(e.data as any).failed);
		if (Date.now() > end) throw new Error("no successful Dream notice");
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
	assert.match(notice.data.text, /^Dream: no changes · report: /);
});
