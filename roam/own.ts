// The memory plugin's own documents: not its public API.
import { defineDoc } from "@earendil-works/pi-roam/v1/worker";
import { memoryPlugin } from "./plugin.ts";

/** A memory file a Dream run changed: its path in the memory directory, and whether it was there before. */
export type DreamOriginal = { label: string; existed: boolean };

/**
 * A Dream conversation's run (`run` empty in every other conversation): its id, the range it reviews, where its batch
 * moves the cursors, whether entries are left for another batch, what the runs before it in this series did, and the
 * files it changed.
 */
export type DreamMarkState = {
	run: string;
	since: string;
	until: string;
	startedAt: string;
	advance: Record<string, string>;
	more: boolean;
	done: { reports: string[]; changed: string[]; suggestions: number };
	originals: DreamOriginal[];
	finished: boolean;
	/** The session's `lastAttempt` before this series, restored when its model is not available (no attempt). */
	previousAttempt?: string;
	/** The model the series runs on, chosen at its start. */
	model?: { provider: string; modelId: string };
	thinkingLevel?: string;
};

export const DreamMark = defineDoc<DreamMarkState>({
	kind: memoryPlugin.id("dream-run"),
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ run: "", since: "", until: "", startedAt: "", advance: {}, more: false, done: { reports: [], changed: [], suggestions: 0 }, originals: [], finished: false }),
	checkpointWhen: () => true,
});

/** The session's Dream conversations, which Dream never reviews. */
export const DreamConversations = defineDoc<{ ids: number[] }>({
	kind: memoryPlugin.id("dream-conversations"),
	version: 1,
	scope: "session",
	initial: () => ({ ids: [] }),
	checkpointWhen: () => true,
});
