import { setTimeout as delay } from "node:timers/promises";
import {
	convertToLlm, estimateTokens, findCutPoint, SettingsManager,
	type ContextWithSystemEvent, type ExtensionAPI, type ExtensionContext, type SessionEntry, type SessionProjection,
} from "@earendil-works/pi-coding-agent";
import { retryDelayMs } from "@earendil-works/pi-ai";
import { billedFactor, cjkSurcharge } from "./token-estimate.js";

/** What a compaction's summary and a branch summary ask for after their opening, word for word the same. */
export const SUMMARY_RULES = `Write it so you can keep working without what it replaces. Keep the user's requests, constraints, decisions, and corrections, in their words where it matters. Copy names, paths, ids, and numbers exactly. Say what is done and what is still open, including what is still running or awaited, and mark what the user has not confirmed as tentative.

Output only the summary. Do not continue the work or call tools.`;

/** The opening of a compaction's summary task. */
export const COMPACTION_OPENING = `The conversation above is about to be replaced by a summary you write now. The system prompt will remain.`;

export const SUMMARY_TASK = `# Context compaction

${COMPACTION_OPENING} If the conversation starts with an earlier summary, it will be replaced too, so carry over what still matters from it.

${SUMMARY_RULES}`;

export function nativeSettings(pi: ExtensionAPI) {
	return SettingsManager.inMemory(pi.getSettings());
}

export function keptEntryId(projected: SessionProjection["entries"], visible: Set<string>, keepRecentTokens: number): string | undefined {
	const entries: SessionEntry[] = projected.flatMap(({ sourceEntry, messages }) => {
		if (!visible.has(sourceEntry.id) || sourceEntry.type === "compaction") return [];
		return messages.filter(message => message.role !== "system").map(message => ({ ...sourceEntry, type: "message" as const, message }));
	});
	if (!entries.length) return undefined;
	// Pi estimates what to keep, which it may count several times short of: as many times less of it as the conversation
	// was billed for after the compaction in effect, which Pi puts first, as the requests before it were billed for a
	// context it cut; before it was billed for enough, as much as Pi estimates of the newest messages that, with a token
	// for each CJK character, take it.
	const messages = entries.map(entry => (entry as Extract<SessionEntry, { type: "message" }>).message);
	const compacted = projected[0]?.sourceEntry.type === "compaction" ? Date.parse(projected[0].sourceEntry.timestamp) : -Infinity;
	const factor = billedFactor(messages, estimateTokens, compacted);
	let budget = factor === undefined ? 0 : keepRecentTokens / factor;
	let taken = 0;
	for (let index = messages.length - 1; factor === undefined && index >= 0 && taken < keepRecentTokens; index--) {
		budget += estimateTokens(messages[index]);
		taken += estimateTokens(messages[index]) + cjkSurcharge(messages[index]);
	}
	// All of it fits.
	if (factor === undefined && budget >= messages.reduce((sum, message) => sum + estimateTokens(message), 0)) return undefined;
	const cut = findCutPoint(entries, 0, entries.length, Math.round(budget));
	if (cut.firstKeptEntryIndex === 0) return undefined;
	return entries[cut.firstKeptEntryIndex]?.id;
}

/** A summary asked for after the conversation, so that it may reuse its prompt cache; by default a compaction's. */
export async function summarize(pi: ExtensionAPI, ctx: ExtensionContext, messages: ContextWithSystemEvent["messages"], signal?: AbortSignal, instructions?: string, text = SUMMARY_TASK) {
	if (!ctx.model) throw new Error("No model selected.");
	const task = text + (instructions ? `\n\nAdditional focus: ${instructions}` : "");
	const timestamp = Date.now();
	const supportsSystem = (ctx.model.compat as { supportsMidConvoSystemMessages?: boolean } | undefined)?.supportsMidConvoSystemMessages === true;
	const suffix = supportsSystem
		? [{ role: "system" as const, content: task, timestamp }, { role: "user" as const, content: "Write the summary now.", timestamp }]
		: [{ role: "user" as const, content: `${task}\n\nWrite the summary now.`, timestamp }];
	const context = { messages: [...convertToLlm(messages), ...suffix] };
	const settings = nativeSettings(pi);
	const thinking = pi.getThinkingLevel();
	const retry = settings.getRetrySettings();
	const retries = retry.enabled ? retry.maxRetries : 0;
	for (let attempt = 0; ; attempt++) {
		if (signal?.aborted) throw new DOMException("Operation aborted", "AbortError");
		try {
			const options = {
				...settings.getProviderRetrySettings(),
				signal,
				sessionId: ctx.sessionManager.getSessionId(),
				reasoning: thinking === "off" ? undefined : thinking,
				disableContinuation: true,
			};
			const response = await ctx.modelRegistry.streamSimple(ctx.model, context, options).result();
			if (signal?.aborted || response.stopReason === "aborted") throw new DOMException("Operation aborted", "AbortError");
			if (response.stopReason === "error" || response.stopReason === "length") throw new Error(response.errorMessage || `Summary ended with ${response.stopReason}.`);
			if (response.content.some(block => block.type === "toolCall")) throw new Error("Summary called a tool.");
			const summary = response.content.filter(block => block.type === "text").map(block => block.text).join("\n");
			if (!summary.trim()) throw new Error("Summary was empty.");
			return { summary, usage: response.usage };
		} catch (error) {
			if (signal?.aborted || (error instanceof Error && (error.name === "AbortError" || error.message === "Operation aborted"))) throw new DOMException("Operation aborted", "AbortError");
			if (attempt >= retries) throw error;
			try {
				await delay(retryDelayMs(retry, attempt + 1), undefined, { signal });
			} catch {
				throw new DOMException("Operation aborted", "AbortError");
			}
		}
	}
}
