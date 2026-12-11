// The branch summary of a `/tree` navigation (docs/SPEC.md "Branch summary"), as pi-domo's memory writes it: the branch
// it leaves, summarized as its next request, so that it may reuse its prompt cache, with a task that names where the part
// it leaves starts, in place of Pi's, which Pi writes when this does not: a part it cannot quote where it starts, or one
// with a compaction, or a summary that fails. Pi's preamble and file lists go with it (core/compaction/branch-summarization.ts,
// MIT, © Mario Zechner).
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
	buildSessionProjection, getPackageDir, prepareBranchEntries,
	type ContextWithSystemEvent, type ExtensionAPI, type ExtensionContext, type SessionBeforeTreeEvent, type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { COMPACTION_OPENING, SUMMARY_RULES, summarize } from "./compaction.js";

type Messages = ContextWithSystemEvent["messages"];

/** Pi's, before a branch summary (core/compaction/branch-summarization.ts, MIT, © Mario Zechner). */
const BRANCH_SUMMARY_PREAMBLE = `The user explored a different conversation branch before returning here.
Summary of that exploration:

`;

/** How much of a message the task quotes to say where the part it leaves starts. */
const QUOTED = 200;

/**
 * The task, by where the part the branch leaves starts: `from` a quoted message, the first it leaves, or, `after`, the
 * last it keeps; or, from the conversation's start, none.
 */
export function branchSummaryTask(from: { from: string; after?: boolean } | undefined) {
	const opening =
		from === undefined
			? `${COMPACTION_OPENING} The conversation will continue from there on another branch, so write it as a record of this one, not as instructions.`
			: `The conversation above, ${from.from} to the end, is about to be replaced by a summary you write now. ${from.after ? "That message and everything before it will remain." : "Everything before that message will remain."} The conversation will continue from there on another branch, so write it as a record of this one, not as instructions.`;
	return `# Branch summary\n\n${opening}\n\n${SUMMARY_RULES}`;
}

/** A message's text: a string's, or its text blocks' run together. */
const textOf = (content: unknown): string =>
	typeof content === "string" ? content : Array.isArray(content) ? content.filter((block) => block?.type === "text").map((block) => block.text).join("") : "";

/** A message's text and whose it is, as the task quotes it: the user's or the model's own. */
const said = (message: Messages[number] | undefined) => {
	if (message?.role !== "user" && message?.role !== "assistant") return undefined;
	const text = textOf(message.content).trim();
	return text ? { text, whose: message.role === "user" ? "the user's" : "your" } : undefined;
};

/**
 * Where the part a branch leaves starts, as the task names it: the first message of entry `first`, as `from <whose>
 * message that begins "…"`, else, when it has no text or its start is not one of a kind in what the model sees (`messages`),
 * `from right after <whose> message that begins "…"`, the one just before it; `undefined` from the conversation's start;
 * `null` when it can say neither, or the model does not see where it starts.
 */
export function boundary(branch: SessionEntry[], messages: Messages, first: string): { from: string; after?: boolean } | undefined | null {
	const contributions = buildSessionProjection(branch).entries.map((entry) => ({ id: entry.sourceEntry.id, messages: entry.messages.filter((message) => message.role !== "system") })).filter((entry) => entry.messages.length > 0);
	const index = contributions.findIndex((entry) => entry.id === first);
	if (index < 0) return null;
	if (index === 0) return undefined;
	const seen = messages.map((message) => said(message)?.text).filter((text): text is string => text !== undefined);
	const quote = (text: string) => text.slice(0, QUOTED);
	const once = (text: string) => seen.filter((other) => other.startsWith(quote(text))).length === 1;
	const leaving = said(contributions[index]!.messages[0]);
	if (leaving && once(leaving.text)) return { from: `from ${leaving.whose} message that begins "${quote(leaving.text)}"` };
	const kept = said(contributions[index - 1]!.messages.at(-1));
	if (kept && once(kept.text)) return { from: `from right after ${kept.whose} message that begins "${quote(kept.text)}"`, after: true };
	return null;
}

type FileLists = {
	computeFileLists(fileOps: object): { readFiles: string[]; modifiedFiles: string[] };
	formatFileOperations(readFiles: string[], modifiedFiles: string[]): string;
};
let fileLists: Promise<FileLists> | undefined;
/** Pi's file lists of a summary, which its package entry does not export. */
const loadFileLists = () => (fileLists ??= import(pathToFileURL(join(getPackageDir(), "dist", "core", "compaction", "utils.js")).href));

/** `session_before_tree`: the summary, or none, for Pi's own. */
export async function branchSummary(pi: ExtensionAPI, ctx: ExtensionContext, event: SessionBeforeTreeEvent, context: () => Messages) {
	const { entriesToSummarize, userWantsSummary, customInstructions, replaceInstructions } = event.preparation;
	// Without a summary, or with instructions in place of the task, as Pi's own prompt takes them, Pi's.
	if (!userWantsSummary || replaceInstructions || event.signal.aborted) return undefined;
	// A part with a compaction: where it starts is gone from the context the model sees.
	if (!entriesToSummarize.length || entriesToSummarize.some((entry) => entry.type === "compaction")) return undefined;
	const first = entriesToSummarize.find((entry) => entry.type === "message" || entry.type === "custom_message");
	if (!first) return undefined;
	try {
		const messages = context();
		const from = boundary(ctx.sessionManager.getBranch(), messages, first.id);
		if (from === null) return undefined;
		const { summary, usage } = await summarize(pi, ctx, messages, event.signal, customInstructions, branchSummaryTask(from));
		if (event.signal.aborted) return undefined;
		const { computeFileLists, formatFileOperations } = await loadFileLists();
		const { readFiles, modifiedFiles } = computeFileLists(prepareBranchEntries(entriesToSummarize).fileOps);
		return { summary: { summary: BRANCH_SUMMARY_PREAMBLE + summary + formatFileOperations(readFiles, modifiedFiles), details: { readFiles, modifiedFiles }, usage } };
	} catch {
		// None: Pi's summary, unless the navigation was cancelled, which then fails with it.
		return undefined;
	}
}
