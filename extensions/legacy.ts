import { getCurrentSystemMessage } from "@earendil-works/pi-ai";
import {
	buildSessionProjection, findCutPoint, sessionEntryToContextMessages,
	type ContextWithSystemEvent, type FileOperations, type SessionBeforeCompactEvent, type SessionEntry, type SessionProjection,
} from "@earendil-works/pi-coding-agent";

type ContextMessage = ContextWithSystemEvent["messages"][number];
interface TapeAnchorData { name: string; summary: string; createdAt: string; keepRecentTokens?: number }
const DEFAULT_KEEP = 20000;

function anchorFrom(m: ContextMessage | undefined): TapeAnchorData | null {
	if (m?.role !== "toolResult" || m.toolName !== "tape") return null;
	const c = (m.details as { tapeAnchor?: any } | undefined)?.tapeAnchor;
	return c && typeof c === "object" && c.version === 1 && typeof c.name === "string" && c.name && typeof c.summary === "string" && c.summary && typeof c.createdAt === "string"
		? { name: c.name, summary: c.summary, createdAt: c.createdAt, ...(typeof c.keepRecentTokens === "number" && { keepRecentTokens: c.keepRecentTokens }) } : null;
}
function callStart(getMsg: (i: number) => ContextMessage | undefined, anchorIdx: number): number {
	const a = getMsg(anchorIdx), callId = a?.role === "toolResult" ? a.toolCallId : undefined;
	for (let i = anchorIdx - 1; i >= 0; i--) {
		const m = getMsg(i);
		if (m?.role === "assistant") return !callId || (Array.isArray(m.content) && m.content.some(b => b.type === "toolCall" && b.id === callId)) ? i : anchorIdx;
		if (m?.role !== "toolResult") return anchorIdx;
	}
	return anchorIdx;
}
const summaryMsg = (a: TapeAnchorData): ContextMessage => ({ role: "custom", customType: "tape-summary", content: `[Previous conversation summary — ${a.name}]\n\n${a.summary}`, display: true, timestamp: new Date(a.createdAt).getTime() });
const msgsIn = (entries: SessionEntry[], s: number, e: number) => entries.slice(s, e).flatMap(sessionEntryToContextMessages);

function activeAnchor(entries: SessionEntry[], projection: SessionProjection) {
	let any = false;
	outer: for (const { messages } of projection.entries) for (const m of messages) if (anchorFrom(m)) { any = true; break outer; }
	if (!any) return null;
	const projected = new Map(projection.entries.map(({ sourceEntry, messages }) => [sourceEntry.id, messages]));
	let active: { entry: SessionEntry; anchor: TapeAnchorData } | null = null;
	for (const entry of entries) {
		if (entry.type === "compaction") active = null;
		else for (const m of projected.get(entry.id) ?? []) { const a = anchorFrom(m); if (a) active = { entry, anchor: a }; }
	}
	return active;
}
function anchorWindow(branch: SessionEntry[], projection: SessionProjection) {
	const active = activeAnchor(branch, projection);
	if (!active) return null;
	const entries = projection.entries.flatMap<SessionEntry>(({ sourceEntry, messages }) =>
		sourceEntry.type === "compaction" ? (messages.length ? [sourceEntry] : []) : messages.map(message => ({ ...sourceEntry, type: "message", message })),
	);
	const anchorIdx = entries.findIndex(e => e.id === active.entry.id);
	if (anchorIdx < 0) return null;
	const start = callStart(i => (entries[i]?.type === "message" ? entries[i].message : undefined), anchorIdx);
	const cut = findCutPoint(entries, 0, start, active.anchor.keepRecentTokens ?? DEFAULT_KEEP);
	return { entries, active, anchorIdx, start, keep: cut.isSplitTurn && cut.turnStartIndex >= 0 ? cut.turnStartIndex : cut.firstKeptEntryIndex };
}

export function prepareProjectedAnchorCompaction(branchEntries: SessionEntry[], settings: SessionBeforeCompactEvent["preparation"]["settings"], tokensBefore: number, fileOps: FileOperations): SessionBeforeCompactEvent["preparation"] | undefined {
	const win = anchorWindow(branchEntries, buildSessionProjection(branchEntries));
	if (!win) return undefined;
	const { entries, active, anchorIdx, start, keep } = win, post = anchorIdx + 1;
	const hasPost = entries.slice(post).some(e => sessionEntryToContextMessages(e).some(m => m.role !== "toolResult"));
	const recent = hasPost ? findCutPoint(entries, post, entries.length, settings.keepRecentTokens) : { firstKeptEntryIndex: start, turnStartIndex: -1, isSplitTurn: false };
	const firstKept = entries[recent.firstKeptEntryIndex];
	if (!firstKept?.id || sessionEntryToContextMessages(firstKept).every(m => m.role === "toolResult")) return undefined;
	const historyEnd = recent.isSplitTurn ? recent.turnStartIndex : recent.firstKeptEntryIndex;
	return {
		firstKeptEntryId: firstKept.id, isSplitTurn: recent.isSplitTurn, tokensBefore, previousSummary: undefined, fileOps, settings,
		messagesToSummarize: [summaryMsg(active.anchor), ...msgsIn(entries, keep, start), ...msgsIn(entries, post, historyEnd)],
		turnPrefixMessages: recent.isSplitTurn ? msgsIn(entries, recent.turnStartIndex, recent.firstKeptEntryIndex) : [],
	};
}

export function legacyContext(messages: ContextMessage[], branch: SessionEntry[], projection?: SessionProjection): ContextMessage[] {
	let idx = -1, latest: TapeAnchorData | null = null;
	for (let i = messages.length - 1; i >= 0; i--) { latest = anchorFrom(messages[i]); if (latest) { idx = i; break; } }
	if (!latest) return messages;
	const active = activeAnchor(branch, projection ?? buildSessionProjection(branch));
	if (!active || latest.name !== active.anchor.name || latest.createdAt !== active.anchor.createdAt) return messages;
	const fake: SessionEntry[] = messages.map((message, i) => ({ type: "message", id: `context-message-${i}`, parentId: i ? `context-message-${i - 1}` : null, timestamp: "1970-01-01T00:00:00.000Z", message }));
	const cut = findCutPoint(fake, 0, callStart(i => messages[i], idx), latest.keepRecentTokens ?? DEFAULT_KEEP);
	const keep = cut.isSplitTurn && cut.turnStartIndex >= 0 ? cut.turnStartIndex : cut.firstKeptEntryIndex;
	if (keep === 0) return messages;
	const system = getCurrentSystemMessage(messages.slice(0, keep));
	return [...(system ? [system] : []), summaryMsg(latest), ...messages.slice(keep)];
}

export function legacyVisibleEntryIds(branch: SessionEntry[], projection: SessionProjection = buildSessionProjection(branch)): Set<string> {
	const win = anchorWindow(branch, projection);
	if (win) return new Set(win.entries.slice(win.keep).map(e => e.id));
	const ids = new Set<string>();
	for (const { sourceEntry, messages } of projection.entries) if (messages.length) ids.add(sourceEntry.id);
	return ids;
}
