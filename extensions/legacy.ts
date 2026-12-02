import { getCurrentSystemMessage } from "@earendil-works/pi-ai";
import {
	buildSessionProjection, findCutPoint, sessionEntryToContextMessages,
	type ContextWithSystemEvent, type FileOperations, type SessionBeforeCompactEvent, type SessionEntry, type SessionProjection,
} from "@earendil-works/pi-coding-agent";

type ContextMessage = ContextWithSystemEvent["messages"][number];
const DEFAULT_KEEP_RECENT_TOKENS = 20000;
interface TapeAnchorData { name: string; summary: string; createdAt: string; keepRecentTokens?: number }
function anchorFromMessage(message: ContextMessage): TapeAnchorData | null {
	if (message.role !== "toolResult" || message.toolName !== "tape") return null;
	const data = (message.details as { tapeAnchor?: unknown } | undefined)?.tapeAnchor;
	if (!data || typeof data !== "object") return null;
	const candidate = data as Partial<TapeAnchorData> & { version?: unknown };
	return candidate.version === 1 && typeof candidate.name === "string" && candidate.name && typeof candidate.summary === "string" && candidate.summary && typeof candidate.createdAt === "string"
		? { name: candidate.name, summary: candidate.summary, createdAt: candidate.createdAt, ...(typeof candidate.keepRecentTokens === "number" ? { keepRecentTokens: candidate.keepRecentTokens } : {}) }
		: null;
}

function entriesFromMessages(messages: ContextMessage[]): SessionEntry[] {
	return messages.map((message, index) => ({
		type: "message",
		id: `context-message-${index}`,
		parentId: index > 0 ? `context-message-${index - 1}` : null,
		timestamp: "1970-01-01T00:00:00.000Z",
		message,
	}));
}

function findLatestAnchorIndex(messages: ContextMessage[]): { index: number; anchor: TapeAnchorData } | null {
	for (let i = messages.length - 1; i >= 0; i--) {
		const anchor = anchorFromMessage(messages[i]!);
		if (anchor) return { index: i, anchor };
	}
	return null;
}

function findAnchorToolCallStartIndex(messages: ContextMessage[], anchorIndex: number): number {
	const anchorMessage = messages[anchorIndex];
	const toolCallId = anchorMessage?.role === "toolResult" ? anchorMessage.toolCallId : undefined;
	for (let i = anchorIndex - 1; i >= 0; i--) {
		const message = messages[i];
		if (message?.role === "assistant") {
			if (!toolCallId) return i;
			const hasMatchingCall = Array.isArray(message.content) && message.content.some(
				(block) => block.type === "toolCall" && block.id === toolCallId,
			);
			return hasMatchingCall ? i : anchorIndex;
		}
		if (message?.role !== "toolResult") return anchorIndex;
	}
	return anchorIndex;
}

function findAnchorToolCallStartEntryIndex(entries: SessionEntry[], anchorIndex: number): number {
	const flattened: Array<{ entryIndex: number; message: ContextMessage }> = [];
	for (let i = 0; i <= anchorIndex; i++) {
		for (const message of sessionEntryToContextMessages(entries[i]!)) flattened.push({ entryIndex: i, message });
	}
	const flattenedAnchorIndex = flattened.findLastIndex(({ entryIndex, message }) => entryIndex === anchorIndex && !!anchorFromMessage(message));
	if (flattenedAnchorIndex < 0) return anchorIndex;
	const start = findAnchorToolCallStartIndex(flattened.map(({ message }) => message), flattenedAnchorIndex);
	return flattened[start]?.entryIndex ?? anchorIndex;
}

function makeSummaryMessage(anchor: TapeAnchorData): ContextMessage {
	return {
		role: "custom",
		customType: "tape-summary",
		content: `[Previous conversation summary — ${anchor.name}]\n\n${anchor.summary}`,
		display: true,
		timestamp: new Date(anchor.createdAt).getTime(),
	};
}

interface ActiveAnchorBoundary {
	entry: SessionEntry;
	anchor: TapeAnchorData;
}

function findActiveAnchorBoundary(entries: SessionEntry[], projection: SessionProjection = buildSessionProjection(entries)): ActiveAnchorBoundary | null {
	const projected = new Map(projection.entries.map(({ sourceEntry, messages }) => [sourceEntry.id, messages]));
	let active: ActiveAnchorBoundary | null = null;
	for (const entry of entries) {
		if (entry.type === "compaction") {
			active = null;
			continue;
		}
		for (const message of projected.get(entry.id) ?? []) {
			const anchor = anchorFromMessage(message);
			if (anchor) active = { entry, anchor };
		}
	}
	return active;
}

function projectedContextEntries(branchEntries: SessionEntry[], projection: SessionProjection = buildSessionProjection(branchEntries)): SessionEntry[] {
	return projection.entries.flatMap<SessionEntry>(({ sourceEntry, messages }) => {
		// Keep native compaction checkpoints atomic and ineligible as cut points.
		if (sourceEntry.type === "compaction") return messages.length > 0 ? [sourceEntry] : [];
		return messages.map((message) => ({ ...sourceEntry, type: "message", message }));
	});
}

function messagesFromEntries(entries: SessionEntry[], start: number, end: number): ContextMessage[] {
	const messages: ContextMessage[] = [];
	for (let i = start; i < end; i++) {
		messages.push(...sessionEntryToContextMessages(entries[i]!));
	}
	return messages;
}

export function prepareProjectedAnchorCompaction(
	branchEntries: SessionEntry[],
	settings: SessionBeforeCompactEvent["preparation"]["settings"],
	tokensBefore: number,
	fileOps: FileOperations,
): SessionBeforeCompactEvent["preparation"] | undefined {
	const active = findActiveAnchorBoundary(branchEntries);
	if (!active) return undefined;

	const contextEntries = projectedContextEntries(branchEntries);
	const anchorIndex = contextEntries.findIndex((entry) => entry.id === active.entry.id);
	if (anchorIndex < 0) return undefined;

	const anchorStartIndex = findAnchorToolCallStartEntryIndex(contextEntries, anchorIndex);

	const historyCut = findCutPoint(contextEntries, 0, anchorStartIndex, active.anchor.keepRecentTokens ?? DEFAULT_KEEP_RECENT_TOKENS);
	const historyKeepFrom = historyCut.isSplitTurn && historyCut.turnStartIndex >= 0
		? historyCut.turnStartIndex
		: historyCut.firstKeptEntryIndex;

	const postAnchorStart = anchorIndex + 1;
	const hasPostAnchorCutPoint = contextEntries.slice(postAnchorStart).some((entry) =>
		sessionEntryToContextMessages(entry).some((message) => message.role !== "toolResult"),
	);
	const recentCut = hasPostAnchorCutPoint
		? findCutPoint(contextEntries, postAnchorStart, contextEntries.length, settings.keepRecentTokens)
		: { firstKeptEntryIndex: anchorStartIndex, turnStartIndex: -1, isSplitTurn: false };
	const firstKeptEntry = contextEntries[recentCut.firstKeptEntryIndex];
	if (!firstKeptEntry?.id || sessionEntryToContextMessages(firstKeptEntry).every((message) => message.role === "toolResult")) return undefined;

	const historyEnd = recentCut.isSplitTurn ? recentCut.turnStartIndex : recentCut.firstKeptEntryIndex;
	const messagesToSummarize = [
		makeSummaryMessage(active.anchor),
		...messagesFromEntries(contextEntries, historyKeepFrom, anchorStartIndex),
		...messagesFromEntries(contextEntries, postAnchorStart, historyEnd),
	];
	const turnPrefixMessages = recentCut.isSplitTurn
		? messagesFromEntries(contextEntries, recentCut.turnStartIndex, recentCut.firstKeptEntryIndex)
		: [];

	return {
		firstKeptEntryId: firstKeptEntry.id,
		messagesToSummarize,
		turnPrefixMessages,
		isSplitTurn: recentCut.isSplitTurn,
		tokensBefore,
		previousSummary: undefined,
		fileOps,
		settings,
	};
}

export function legacyContext(messages: ContextMessage[], branch: SessionEntry[], projection: SessionProjection = buildSessionProjection(branch)): ContextMessage[] {
	const active = findActiveAnchorBoundary(branch, projection);
	if (!active) return messages;
	const latest = findLatestAnchorIndex(messages);
	if (!latest || latest.anchor.name !== active.anchor.name || latest.anchor.createdAt !== active.anchor.createdAt) return messages;
	const anchorStart = findAnchorToolCallStartIndex(messages, latest.index);
	const cut = findCutPoint(entriesFromMessages(messages), 0, anchorStart, latest.anchor.keepRecentTokens ?? DEFAULT_KEEP_RECENT_TOKENS);
	const keep = cut.isSplitTurn && cut.turnStartIndex >= 0 ? cut.turnStartIndex : cut.firstKeptEntryIndex;
	if (keep === 0) return messages;
	const system = getCurrentSystemMessage(messages.slice(0, keep));
	return [...(system ? [system] : []), makeSummaryMessage(latest.anchor), ...messages.slice(keep)];
}

export function legacyVisibleEntryIds(branch: SessionEntry[], projection: SessionProjection = buildSessionProjection(branch)): Set<string> {
	const entries = projectedContextEntries(branch, projection);
	const active = findActiveAnchorBoundary(branch, projection);
	if (!active) return new Set(entries.map(entry => entry.id));
	const anchorIndex = entries.findIndex(entry => entry.id === active.entry.id);
	const start = findAnchorToolCallStartEntryIndex(entries, anchorIndex);
	const cut = findCutPoint(entries, 0, start, active.anchor.keepRecentTokens ?? DEFAULT_KEEP_RECENT_TOKENS);
	const keep = cut.isSplitTurn && cut.turnStartIndex >= 0 ? cut.turnStartIndex : cut.firstKeptEntryIndex;
	return new Set(entries.slice(keep).map(entry => entry.id));
}
