// What Pi's estimate leaves out: Pi counts every character as a quarter of a token, which CJK text takes several times
// more of. Upstream: Pi #10583, #12572; to go once Pi's estimate counts them. The same as pi-domo's token-estimate.ts.
import { calculateContextTokens } from "@earendil-works/pi-coding-agent";

const CJK = /[\u3000-\u303f\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef]/g;
/** Of the billed requests, as much as is enough to tell the factor by, and what is too little. */
const ENOUGH = 2000;
const TOO_LITTLE = 1000;

export const billed = (message: any) => message?.role === "assistant" && message.stopReason !== "error" && message.stopReason !== "aborted" && message.usage && calculateContextTokens(message.usage) > 0;
const contextOf = (usage: any) => (usage.input ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0);
const textOf = (message: any) =>
	typeof message.content === "string"
		? message.content
		: (message.content ?? []).map((block: any) => (block.type === "text" ? block.text : block.type === "thinking" ? block.thinking : block.type === "toolCall" ? JSON.stringify(block.arguments ?? {}) : "")).join("");
const bounded = (factor: number) => Math.min(5, Math.max(1, Math.round(factor * 10) / 10));

/**
 * How many times Pi's estimate (`estimate`) `all`, a conversation's messages, take: what the newest model was billed
 * for the messages after `since` between two of its billed requests over their estimate, between 1 and 5; or, before it
 * was billed for enough, Pi's estimate of all of them with a token for each CJK character, where Pi counts a quarter.
 */
export function keepFactor(all: readonly any[], estimate: (message: any) => number, since = -Infinity) {
	const messages = all.filter(message => message.timestamp > since);
	const last = messages.findLastIndex(billed);
	let [paid, estimated] = [0, 0];
	for (let next = last; next > 0 && estimated < ENOUGH; ) {
		let previous = next - 1;
		while (previous >= 0 && !billed(messages[previous]) && (messages[previous].role === "user" || messages[previous].role === "toolResult")) previous--;
		if (previous < 0 || !billed(messages[previous])) {
			next = messages.slice(0, Math.max(previous, 0)).findLastIndex(billed);
			continue;
		}
		const [from, to] = [messages[previous], messages[next]];
		// Another model's requests tell nothing of the newest one's.
		if ([from, to].some(message => message.provider !== messages[last].provider || message.model !== messages[last].model)) break;
		const added = contextOf(to.usage) - contextOf(from.usage);
		// A context that grew by what came between, not one an edit cut.
		if (added > 0) {
			paid += added;
			estimated += messages.slice(previous, next).reduce((sum, message) => sum + estimate(message), 0);
		}
		next = previous;
	}
	if (estimated >= TOO_LITTLE) return bounded(paid / estimated);
	const total = all.reduce((sum, message) => sum + estimate(message), 0);
	if (!total) return 1;
	const cjk = all.map(textOf).join("").match(CJK)?.length ?? 0;
	return bounded((total + 0.75 * cjk) / total);
}
