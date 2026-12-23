// A Dream run whose model is not available (a session's model provider not applied yet) counts as no attempt: no
// failed notice, the lock released, no cursor moved, and the session tried again at the next check.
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
const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "tape-roam-nomodel-"));
process.env.PI_CODING_AGENT_DIR = agentDir;
const statePath = path.join(agentDir, "tape", "dream-roam", "state.json");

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
let dreams = 0;
const router = (ctx: any) => {
	const first = textOf(ctx.messages.find((m: any) => m.role === "user") ?? { content: "" });
	if (first.startsWith("# Dream input")) {
		dreams++;
		return say("## Changes\nNo changes\n## Suggestions\n");
	}
	return say("ok");
};
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const dreamIds = async () => {
	const { DreamConversations } = await import("../own.ts");
	return (await (await h.harness(context)).durable.snapshot(DreamConversations, context))?.ids ?? [];
};
const notices = async () => {
	const main = (await (await h.harness(context)).durable.root(context))!;
	return (await main.entries({}, 200, undefined, context)).items.filter((e) => e.kind === "tshuw.memory.dream");
};
const stateOf = () => { try { return JSON.parse(fs.readFileSync(statePath, "utf8")).sessions[h.session] ?? {}; } catch { return {}; } };

it("a Dream run without its model is no attempt, at a run's end and at the worker's start, and runs once the model is back", async () => {
	h.respond(Array(80).fill(router));
	await h.ask("I like tea", context);
	fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({ "pi-tape": { dream: { enabled: true, minHours: 1, minMessages: 1 } } }));
	let main = (await (await h.harness(context)).durable.root(context))!;
	const model = (await main.agent(context)).model!;
	// The main conversation's model points at a provider not there.
	await main.configure({ model: { ...model, provider: "missing-provider" } } as never, context);

	// At a run's end the model is checked first: no Dream conversation, however many runs end.
	for (const text of ["I like green tea", "and black tea", "and white tea"]) await h.ask(text, context);
	await sleep(200);
	assert.deepEqual(await dreamIds(), []);
	assert.deepEqual(await notices(), []);
	assert.equal(stateOf().lastAttempt, undefined);

	// At the worker's start nothing is there to check against: its run ends `no_model`, which counts as no attempt.
	await h.restart(context);
	h.respond(Array(80).fill(router));
	const { DreamMark } = await import("../own.ts");
	const durable = (await h.harness(context)).durable;
	for (const end = Date.now() + 30_000; ; ) {
		const ids = await dreamIds();
		if (ids.length > 0 && ((await durable.snapshot(DreamMark, ids[0] as never, context)) as any)?.finished) break;
		if (Date.now() > end) throw new Error("no Dream run at the worker's start");
		await sleep(25);
	}
	await sleep(200);
	assert.equal((await dreamIds()).length, 1);
	assert.deepEqual(await notices(), [], "no failed notice");
	assert.equal(fs.existsSync(path.join(agentDir, "tape", "dream", "lock")), false);
	assert.equal(stateOf().lastAttempt, undefined, "the attempt is not counted");
	assert.equal(stateOf().cursors, undefined);

	// With the model back, the next run's end runs it and it succeeds.
	main = (await durable.root(context))!;
	await main.configure({ model } as never, context);
	await h.ask("and oolong", context);
	let notice: any;
	for (const end = Date.now() + 30_000; notice === undefined; ) {
		notice = (await notices())[0];
		if (Date.now() > end) throw new Error("no Dream notice");
		await sleep(25);
	}
	assert.equal(notice.data.failed, false, notice.data.text);
	assert.equal(dreams, 1);
	assert.equal((await dreamIds()).length, 2);
});
