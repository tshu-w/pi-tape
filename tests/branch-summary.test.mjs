import "./isolated.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { loadTape, makeAgentDir, textMessage } from "./harness.mjs";

makeAgentDir();
const { createJiti } = await import("jiti");
const { SUMMARY_RULES, COMPACTION_OPENING } = await createJiti(import.meta.url).import("../extensions/compaction.ts");
const usage = { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const THIRD = "The conversation will continue from there on another branch, so write it as a record of this one, not as instructions.";

/** A Session of `turns`, [user, assistant] texts, and what a navigation that leaves from the entry `leave` on asks for. */
async function navigate(turns, { leave, edit, reply = { stopReason: "stop", content: [{ type: "text", text: "What happened." }], usage }, preparation = {}, aborted = false } = {}) {
	const session = SessionManager.inMemory("/work");
	const ids = turns.flatMap(([user, assistant]) => [session.appendMessage(textMessage("user", user)), session.appendMessage(textMessage("assistant", assistant))]);
	if (edit) session.appendContextEdit(ids[edit.at], edit.replacement);
	const requests = [];
	const ctx = {
		cwd: "/work",
		sessionManager: session,
		model: { compat: {} },
		modelRegistry: { streamSimple(_model, context) { requests.push(context.messages); return { result: async () => reply }; } },
		getContextUsage: () => ({ tokens: 0, contextWindow: 1000000 }),
	};
	const { handlers } = await loadTape();
	const branch = session.getBranch();
	const from = branch.findIndex((entry) => entry.id === ids[leave]);
	const controller = new AbortController();
	if (aborted) controller.abort();
	const result = await handlers.session_before_tree({ type: "session_before_tree", signal: controller.signal, preparation: { targetId: ids[leave], oldLeafId: session.getLeafId(), commonAncestorId: ids[leave - 1] ?? null, entriesToSummarize: branch.slice(from), userWantsSummary: true, ...preparation } }, ctx);
	const task = requests[0]?.at(-1)?.content;
	return { result, requests, task, branch };
}

test("a branch summary asks as the branch's next request, quoting the first message it leaves, and carries Pi's preamble and usage", async () => {
	const { result, requests, task } = await navigate([["first question", "answer one"], ["second question", "answer two"]], { leave: 2, preparation: { customInstructions: "Keep IDs" } });
	assert.equal(requests.length, 1);
	assert.deepEqual(requests[0].slice(0, 4).map((message) => message.content[0].text), ["first question", "answer one", "second question", "answer two"]);
	assert.equal(task, `# Branch summary\n\nThe conversation above, from the user's message that begins "second question" to the end, is about to be replaced by a summary you write now. Everything before that message will remain. ${THIRD}\n\n${SUMMARY_RULES}\n\nAdditional focus: Keep IDs\n\nWrite the summary now.`);
	assert.match(result.summary.summary, /^The user explored a different conversation branch before returning here\.\nSummary of that exploration:\n\nWhat happened\./);
	assert.deepEqual(result.summary.usage, usage);
	assert.deepEqual(result.summary.details, { readFiles: [], modifiedFiles: [] });
});

test("a part whose first message's start is not one of a kind is quoted after the last message it keeps; from the start, the compaction's opening", async () => {
	const after = await navigate([["same", "reply one"], ["same", "reply two"]], { leave: 2 });
	assert.match(after.task, /^# Branch summary\n\nThe conversation above, from right after your message that begins "reply one" to the end, is about to be replaced by a summary you write now\. That message and everything before it will remain\. /);
	const start = await navigate([["first question", "answer one"]], { leave: 0 });
	assert.ok(start.task.startsWith(`# Branch summary\n\n${COMPACTION_OPENING} ${THIRD}\n\n${SUMMARY_RULES}`));
});

test("a context edit decides what the task quotes; a part whose start the model does not see is Pi's", async () => {
	const replaced = await navigate([["first question", "answer one"], ["second question", "answer two"]], { leave: 2, edit: { at: 2, replacement: { content: "corrected question" } } });
	assert.match(replaced.task, /from the user's message that begins "corrected question" to the end/);
	const omitted = await navigate([["first question", "answer one"], ["second question", "answer two"]], { leave: 2, edit: { at: 2, replacement: null } });
	assert.deepEqual([omitted.result, omitted.requests.length], [undefined, 0]);
});

test("without a summary, with instructions in place of the task, with a compaction in the part, cancelled, or failed, Pi writes its own", async () => {
	const turns = [["first question", "answer one"], ["second question", "answer two"]];
	for (const options of [{ preparation: { userWantsSummary: false } }, { preparation: { entriesToSummarize: [{ type: "compaction", id: "c", summary: "Earlier." }] } }, { preparation: { replaceInstructions: true, customInstructions: "Mine" } }, { aborted: true }]) {
		const { result, requests } = await navigate(turns, { leave: 2, ...options });
		assert.deepEqual([result, requests.length], [undefined, 0], JSON.stringify(options));
	}
	const failed = await navigate(turns, { leave: 2, reply: { stopReason: "error", errorMessage: "down", content: [] } });
	assert.equal(failed.result, undefined);
	assert.ok(failed.requests.length > 0);
});
