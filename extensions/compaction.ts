import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import {
	buildSessionProjection, calculateContextTokens, convertToLlm, estimateTokens, findCutPoint, getPackageDir,
	prepareBranchEntries, SettingsManager,
	type ContextWithSystemEvent, type ExtensionAPI, type ExtensionContext, type SessionBeforeTreeEvent, type SessionEntry, type SessionProjection,
} from "@earendil-works/pi-coding-agent";
import { retryDelayMs } from "@earendil-works/pi-ai";

type Messages = ContextWithSystemEvent["messages"];
export const SUMMARY_RULES = "Write it so you can keep working without what it replaces. Keep the user's requests, constraints, decisions, and corrections, in their words where it matters. Copy names, paths, ids, and numbers exactly. Say what is done and what is still open, including what is still running or awaited, and mark what the user has not confirmed as tentative.\n\nOutput only the summary. Do not continue the work or call tools.";
export const COMPACTION_OPENING = "The conversation above is about to be replaced by a summary you write now. The system prompt will remain.";
export const SUMMARY_TASK = `# Context compaction\n\n${COMPACTION_OPENING} If the conversation starts with an earlier summary, it will be replaced too, so carry over what still matters from it.\n\n${SUMMARY_RULES}`;
const BRANCH_PREAMBLE = "The user explored a different conversation branch before returning here.\nSummary of that exploration:\n\n";

export const nativeSettings = (pi: ExtensionAPI) => SettingsManager.inMemory(pi.getSettings());
const billed = (m: any) => m?.role === "assistant" && m.stopReason !== "error" && m.stopReason !== "aborted" && m.usage && calculateContextTokens(m.usage) > 0;
const ctxTokens = (u: any) => (u.input ?? 0) + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0);
function cjkCount(s: unknown): number {
	if (typeof s !== "string") return 0;
	let n = 0;
	for (let i = 0; i < s.length; i++) {
		const c = s.charCodeAt(i);
		if (c >= 0x3000 && (c <= 0x303f || (c >= 0x3400 && c <= 0x4dbf) || (c >= 0x4e00 && c <= 0x9fff) || (c >= 0xf900 && c <= 0xfaff) || (c >= 0xff00 && c <= 0xffef))) n++;
	}
	return n;
}
function cjkSurcharge(m: any): number {
	if (typeof m.content === "string") return 0.75 * cjkCount(m.content);
	let n = 0;
	for (const b of m.content ?? []) n += b.type === "text" ? cjkCount(b.text) : b.type === "thinking" ? cjkCount(b.thinking) : b.type === "toolCall" ? cjkCount(JSON.stringify(b.arguments ?? {})) : 0;
	return 0.75 * n;
}

function billedFactor(all: readonly any[], est: (i: number) => number, since: number): number | undefined {
	const idx: number[] = [];
	for (let i = 0; i < all.length; i++) if (all[i].timestamp > since) idx.push(i);
	let last = idx.length - 1;
	while (last >= 0 && !billed(all[idx[last]])) last--;
	if (last <= 0) return undefined;
	const ref = all[idx[last]];
	let paid = 0, estimated = 0;
	for (let next = last; next > 0 && estimated < 2000; ) {
		let prev = next - 1;
		while (prev >= 0 && !billed(all[idx[prev]]) && (all[idx[prev]].role === "user" || all[idx[prev]].role === "toolResult")) prev--;
		if (prev < 0 || !billed(all[idx[prev]])) { for (next = prev - 1; next >= 0 && !billed(all[idx[next]]); next--); continue; }
		const from = all[idx[prev]], to = all[idx[next]];
		if (from.provider !== ref.provider || from.model !== ref.model || to.provider !== ref.provider || to.model !== ref.model) break;
		const added = ctxTokens(to.usage) - ctxTokens(from.usage);
		if (added > 0) { paid += added; for (let k = prev; k < next; k++) estimated += est(idx[k]!); }
		next = prev;
	}
	return estimated >= 1000 ? Math.min(5, Math.max(1, Math.round((paid / estimated) * 10) / 10)) : undefined;
}

export function keptEntryId(projected: SessionProjection["entries"], visible: Set<string>, keepRecentTokens: number): string | undefined {
	const entries: SessionEntry[] = [], messages: any[] = [];
	for (const { sourceEntry, messages: msgs } of projected) {
		if (!visible.has(sourceEntry.id) || sourceEntry.type === "compaction") continue;
		for (const message of msgs) if (message.role !== "system") { entries.push({ ...sourceEntry, type: "message", message }); messages.push(message); }
	}
	if (!entries.length) return undefined;
	const cache = new Array<number | undefined>(messages.length);
	const est = (i: number) => (cache[i] ??= estimateTokens(messages[i]!));
	const compacted = projected[0]?.sourceEntry.type === "compaction" ? Date.parse(projected[0].sourceEntry.timestamp) : -Infinity;
	const factor = billedFactor(messages, est, compacted);
	let budget = factor === undefined ? 0 : keepRecentTokens / factor;
	if (factor === undefined) {
		for (let i = messages.length - 1, taken = 0; i >= 0 && taken < keepRecentTokens; i--) { const t = est(i); budget += t; taken += t + cjkSurcharge(messages[i]); }
		let total = 0;
		for (let i = 0; i < messages.length && total <= budget; i++) total += est(i);
		if (budget >= total) return undefined;
	}
	const cut = findCutPoint(entries, 0, entries.length, Math.round(budget));
	return cut.firstKeptEntryIndex === 0 ? undefined : entries[cut.firstKeptEntryIndex]?.id;
}

export async function summarize(pi: ExtensionAPI, ctx: ExtensionContext, messages: Messages, signal?: AbortSignal, instructions?: string, text = SUMMARY_TASK) {
	if (!ctx.model) throw new Error("No model selected.");
	const task = text + (instructions ? `\n\nAdditional focus: ${instructions}` : ""), timestamp = Date.now();
	const supportsSystem = (ctx.model.compat as { supportsMidConvoSystemMessages?: boolean } | undefined)?.supportsMidConvoSystemMessages === true;
	const suffix = supportsSystem
		? [{ role: "system" as const, content: task, timestamp }, { role: "user" as const, content: "Write the summary now.", timestamp }]
		: [{ role: "user" as const, content: `${task}\n\nWrite the summary now.`, timestamp }];
	const context = { messages: [...convertToLlm(messages), ...suffix] };
	const settings = nativeSettings(pi), thinking = pi.getThinkingLevel(), retry = settings.getRetrySettings(), retries = retry.enabled ? retry.maxRetries : 0;
	for (let attempt = 0; ; attempt++) {
		if (signal?.aborted) throw new DOMException("Operation aborted", "AbortError");
		try {
			const res = await ctx.modelRegistry.streamSimple(ctx.model, context, { ...settings.getProviderRetrySettings(), signal, sessionId: ctx.sessionManager.getSessionId(), reasoning: thinking === "off" ? undefined : thinking, disableContinuation: true }).result();
			if (signal?.aborted || res.stopReason === "aborted") throw new DOMException("Operation aborted", "AbortError");
			if (res.stopReason === "error" || res.stopReason === "length") throw new Error(res.errorMessage || `Summary ended with ${res.stopReason}.`);
			if (res.content.some(b => b.type === "toolCall")) throw new Error("Summary called a tool.");
			const summary = res.content.filter(b => b.type === "text").map(b => b.text).join("\n");
			if (!summary.trim()) throw new Error("Summary was empty.");
			return { summary, usage: res.usage };
		} catch (error) {
			if (signal?.aborted || (error instanceof Error && (error.name === "AbortError" || error.message === "Operation aborted"))) throw new DOMException("Operation aborted", "AbortError");
			if (attempt >= retries) throw error;
			try { await delay(retryDelayMs(retry, attempt + 1), undefined, { signal }); } catch { throw new DOMException("Operation aborted", "AbortError"); }
		}
	}
}

const said = (m: Messages[number] | undefined) => {
	if (m?.role !== "user" && m?.role !== "assistant") return undefined;
	const text = (typeof m.content === "string" ? m.content : Array.isArray(m.content) ? m.content.filter(b => b?.type === "text").map(b => b.text).join("") : "").trim();
	return text ? { text, whose: m.role === "user" ? "the user's" : "your" } : undefined;
};
let fileLists: Promise<{ computeFileLists(fileOps: object): { readFiles: string[]; modifiedFiles: string[] }; formatFileOperations(r: string[], m: string[]): string }> | undefined;

export async function branchSummary(pi: ExtensionAPI, ctx: ExtensionContext, event: SessionBeforeTreeEvent, context: () => Messages) {
	const { entriesToSummarize, userWantsSummary, customInstructions, replaceInstructions } = event.preparation;
	if (!userWantsSummary || replaceInstructions || event.signal.aborted || !entriesToSummarize.length || entriesToSummarize.some(e => e.type === "compaction")) return undefined;
	const first = entriesToSummarize.find(e => e.type === "message" || e.type === "custom_message");
	if (!first) return undefined;
	try {
		const messages = context();
		const contributions = buildSessionProjection(ctx.sessionManager.getBranch()).entries.map(e => ({ id: e.sourceEntry.id, messages: e.messages.filter(m => m.role !== "system") })).filter(e => e.messages.length);
		const index = contributions.findIndex(e => e.id === first.id);
		if (index < 0) return undefined;
		const tail = "The conversation will continue from there on another branch, so write it as a record of this one, not as instructions.";
		let opening = `${COMPACTION_OPENING} ${tail}`;
		if (index > 0) {
			const seen = messages.map(said).filter((s): s is NonNullable<typeof s> => !!s).map(s => s.text);
			const once = (text: string) => { const q = text.slice(0, 200); let h = 0; for (const o of seen) if (o.startsWith(q) && ++h > 1) return false; return h === 1; };
			const leaving = said(contributions[index]!.messages[0]), kept = said(contributions[index - 1]!.messages.at(-1));
			if (leaving && once(leaving.text)) opening = `The conversation above, from ${leaving.whose} message that begins "${leaving.text.slice(0, 200)}" to the end, is about to be replaced by a summary you write now. Everything before that message will remain. ${tail}`;
			else if (kept && once(kept.text)) opening = `The conversation above, from right after ${kept.whose} message that begins "${kept.text.slice(0, 200)}" to the end, is about to be replaced by a summary you write now. That message and everything before it will remain. ${tail}`;
			else return undefined;
		}
		const { summary, usage } = await summarize(pi, ctx, messages, event.signal, customInstructions, `# Branch summary\n\n${opening}\n\n${SUMMARY_RULES}`);
		if (event.signal.aborted) return undefined;
		const { computeFileLists, formatFileOperations } = await (fileLists ??= import(pathToFileURL(join(getPackageDir(), "dist", "core", "compaction", "utils.js")).href));
		const { readFiles, modifiedFiles } = computeFileLists(prepareBranchEntries(entriesToSummarize).fileOps);
		return { summary: { summary: BRANCH_PREAMBLE + summary + formatFileOperations(readFiles, modifiedFiles), details: { readFiles, modifiedFiles }, usage } };
	} catch { return undefined; }
}
