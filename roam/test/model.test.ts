// The model a Dream run takes: the session's default model, not the main conversation's own; `pi-tape.dream.model`
// when it names one model provider here, by its name; else the session's, with the setting reported.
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
const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "tape-roam-model-"));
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
const router = (ctx: any) =>
	textOf(ctx.messages.find((m: any) => m.role === "user") ?? { content: "" }).startsWith("# Dream input") ? say("## Changes\nNo changes\n## Suggestions\n") : say("ok");
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const settings = (dream: object) =>
	fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({ "pi-tape": { dream: { enabled: true, minHours: 0.0001, minMessages: 1, ...dream } } }));
const durable = async () => (await h.harness(context)).durable;
const dreamIds = async () => {
	const { DreamConversations } = await import("../own.ts");
	return ((await (await durable()).snapshot(DreamConversations, context))?.ids ?? []) as number[];
};
/** With `dream` settings, once the Dream runs before ended and `minHours` passed, asks once; the next Dream run's model. */
async function nextDream(text: string, dream: object) {
	const { DreamMark } = await import("../own.ts");
	for (const id of await dreamIds())
		while (!((await (await durable()).snapshot(DreamMark, id as never, context)) as any)?.finished) await sleep(25);
	settings(dream);
	await sleep(600);
	const before = (await dreamIds()).length;
	await h.ask(text, context);
	for (const end = Date.now() + 30_000; (await dreamIds()).length === before; ) {
		if (Date.now() > end) throw new Error("no Dream run");
		await sleep(25);
	}
	const id = (await dreamIds()).at(-1)!;
	return (await (await (await durable()).conversation(id as never, context))!.agent(context)).model!;
}

let sessionModel: { provider: string; modelId: string };

it("takes the session's default model, not the main conversation's own", async () => {
	h.respond(Array(100).fill(router));
	await h.ask("hello", context);
	const main = (await (await durable()).root(context))!;
	sessionModel = (await main.agent(context)).model!;
	await main.configure({ model: { ...sessionModel, modelId: "faux-thinking" } } as never, context);
	assert.deepEqual(await nextDream("I like tea", {}), sessionModel);
	await main.configure({ model: sessionModel } as never, context);
});

it("takes pi-tape.dream.model, its provider named by its name", async () => {
	assert.deepEqual(await nextDream("I like green tea", { model: "Faux/faux-thinking" }), { provider: sessionModel.provider, modelId: "faux-thinking" });
});

it("reports a pi-tape.dream.model no provider here offers, and takes the session's model", async () => {
	const errors: string[] = [];
	const original = console.error;
	console.error = (...args: unknown[]) => {
		errors.push(args.join(" "));
		original(...args);
	};
	try {
		assert.deepEqual(await nextDream("I like oolong", { model: "nobody/some-model" }), sessionModel);
	} finally {
		console.error = original;
	}
	assert.ok(errors.some((e) => e.includes(`pi-tape.dream.model "nobody/some-model" matches no model provider here; Dream uses the session's model.`)), errors.join("\n"));
});
