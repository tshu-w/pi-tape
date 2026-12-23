// Run ends after a check that found too few inputs: with a short `minHours`, the next check comes after `minHours`,
// not after an hour, so inputs sent since are reviewed.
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
const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "tape-roam-idle-"));
process.env.PI_CODING_AGENT_DIR = agentDir;

let t: TestServer;
let h: TestHarness;
before(async () => {
	t = await testServer({ plugins: [ROOT, TEST_MODEL_PROVIDER] }, context);
	h = await testHarness(t, { plugins: [ROOT] }, context);
});
after(async () => {
	try { await h?.close(context); } finally { await t?.close(context); fs.rmSync(agentDir, { recursive: true, force: true }); }
});

const textOf = (m: any) => (typeof m.content === "string" ? m.content : m.content.filter((b: any) => b.type === "text").map((b: any) => b.text).join(""));
const say = (text: string) => fauxAssistantMessage([fauxText(text)]);
const router = (ctx: any) => textOf(ctx.messages.find((m: any) => m.role === "user") ?? { content: "" }).startsWith("# Dream input") ? say("## Changes\nNo changes\n## Suggestions\n") : say("ok");
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

it("a check that found too few inputs throttles the next one by minHours when that is under an hour", async () => {
	fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({ "pi-tape": { dream: { enabled: true, minHours: 0.001, minMessages: 2 } } }));
	h.respond(Array(50).fill(router));
	await h.ask("I like tea", context);
	await sleep(4000);
	await h.ask("I am allergic to peanuts", context);
	await h.ask("and to shellfish", context);
	const main = (await (await h.harness(context)).durable.root(context))!;
	let notice: any;
	for (const end = Date.now() + 30_000; notice === undefined; ) {
		notice = (await main.entries({}, 100, undefined, context)).items.find((e) => e.kind === "tshuw.memory.dream");
		if (Date.now() > end) throw new Error("no Dream notice");
		await sleep(25);
	}
	assert.equal(notice.data.failed, false, notice.data.text);
});
