// Dream checked at a worker's start, on a session whose model comes from its agent thing (a held model provider, as a
// live session's): it runs only once the session's models are applied, so its run gets the model.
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
const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "tape-roam-start-"));
process.env.PI_CODING_AGENT_DIR = agentDir;

let t: TestServer;
let h: TestHarness;
before(async () => {
	t = await testServer({ plugins: [ROOT, TEST_MODEL_PROVIDER] }, context);
	h = await testHarness(t, { plugins: [ROOT], settings: "agent thing" }, context);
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
	return first.startsWith("# Dream input") ? say("## Changes\nNo changes\n## Suggestions\n") : say("ok");
};

it("a Dream checked at the worker's start runs on the session's model", async () => {
	h.respond(Array(50).fill(router));
	await h.ask("I like tea", context);
	await h.ask("I like green tea", context);
	// Dream is switched on only now, so the worker's start is the first check.
	fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({ "pi-tape": { dream: { enabled: true, minHours: 1, minMessages: 2 } } }));
	await h.restart(context);
	h.respond(Array(50).fill(router));
	const main = (await (await h.harness(context)).durable.root(context))!;
	const start = Date.now();
	let notice: any;
	while (notice === undefined) {
		notice = (await main.entries({}, 50, undefined, context)).items.find((e) => e.kind === "tshuw.memory.dream");
		if (Date.now() - start > 60_000) throw new Error("no Dream notice");
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
	assert.deepEqual(notice.data, { text: notice.data.text, failed: false }, notice.data.text);
	assert.match(notice.data.text, /^Dream: no changes · report: /);
});
