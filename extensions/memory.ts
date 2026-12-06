import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	buildSessionProjection, getAgentDir,
	type BeforeAgentStartEvent, type ContextWithSystemEvent, type ExtensionAPI, type ExtensionContext,
	type SessionEntry, type SessionProjection, type ToolResultEvent, type ToolResultEventResult,
} from "@earendil-works/pi-coding-agent";

const ENTRY_TYPE = "tape-memory";
export const MAX_LINES = 100;
export const MAX_BYTES = 10 * 1024;
export const INDEX = "MEMORY.md";
const CUT_NOTICE = "[MEMORY.md is cut at 100 lines/10KB; the rest is not loaded. Move details to other files.]";
const INSTRUCTIONS = [
	"Memory from past sessions: what you learned and should know without searching for it, such as the user's preferences and corrections, lasting facts and decisions, and where things live. It is shared by all sessions, in every project and environment.",
	"Read a file in the memory directory when its index line matches the task. Update memory when you learn something worth keeping.",
	"AGENTS.md takes precedence over memory.",
].join("\n");

type BaseSnapshot = {
	boundary: string | null;
	kind: "base";
	section: string;
	timestamp: number;
};

type UpdateSnapshot = {
	boundary: string | null;
	kind: "update";
	role: "system" | "user";
	section: string;
	timestamp: number;
};

type Snapshot = BaseSnapshot | UpdateSnapshot;

export const memoryDir = () => path.join(getAgentDir(), "tape", "memory");

function indexPath(): string {
	return path.join(memoryDir(), INDEX);
}

export function size(content: string) {
	return { lines: content ? content.split("\n").length - (content.endsWith("\n") ? 1 : 0) : 0, bytes: Buffer.byteLength(content) };
}

export const usage = ({ lines, bytes }: { lines: number; bytes: number }) => `${lines}/${MAX_LINES} lines, ${(bytes / 1024).toFixed(1)}KB/10KB`;

/** A notice for `MEMORY.md` near its limits. */
export function nearLimit(): string | undefined {
	const { lines, bytes } = readIndex();
	if (lines >= MAX_LINES * 0.9 || bytes >= MAX_BYTES * 0.9) return `[${INDEX} is at ${usage({ lines, bytes })}. Tidy it: move details to other files.]`;
}

function readIndex(): { section: string; lines: number; bytes: number } {
	let content: string;
	try {
		content = fs.readFileSync(indexPath(), "utf-8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		content = "";
	}
	const lines = content ? content.split("\n").length - (content.endsWith("\n") ? 1 : 0) : 0;
	const bytes = Buffer.byteLength(content, "utf-8");
	let retained = "";
	let retainedBytes = 0;
	for (const line of (content.match(/[^\n]*\n|[^\n]+$/g) ?? []).slice(0, MAX_LINES)) {
		const nextBytes = retainedBytes + Buffer.byteLength(line, "utf-8");
		if (nextBytes > MAX_BYTES) break;
		retained += line;
		retainedBytes = nextBytes;
	}
	if (lines > MAX_LINES || bytes > MAX_BYTES) retained = `${retained}\n${CUT_NOTICE}`;
	return {
		// The path relative to the memory directory, which only the `memory` tool reads and writes.
		section: `${INSTRUCTIONS}\n\n<memory path="${INDEX}">\n${retained.trimEnd()}\n</memory>`,
		lines, bytes,
	};
}

function isSnapshot(value: unknown): value is Snapshot {
	if (!value || typeof value !== "object") return false;
	const data = value as Record<string, unknown>;
	if (data.boundary !== null && typeof data.boundary !== "string") return false;
	if (typeof data.section !== "string" || typeof data.timestamp !== "number") return false;
	if (data.kind === "base") return true;
	return data.kind === "update" && (data.role === "system" || data.role === "user");
}

function snapshot(entry: SessionEntry): Snapshot | undefined {
	return entry.type === "custom" && entry.customType === ENTRY_TYPE && isSnapshot(entry.data) ? entry.data : undefined;
}

function patch(data: UpdateSnapshot): ContextWithSystemEvent["messages"][number] {
	return data.role === "user"
		? { role: "user", content: data.section, timestamp: data.timestamp }
		: { role: "system", content: "", sections: { memory: data.section }, timestamp: data.timestamp };
}

/** Persist placement, not model messages: replay updates at their original branch positions. */
export function createMemory(pi: ExtensionAPI) {
	function state(ctx: ExtensionContext) {
		const branch = ctx.sessionManager.getBranch();
		const boundary = branch.findLast((entry) => entry.type === "compaction")?.id ?? null;
		const snapshots = branch.map(snapshot).filter((data): data is Snapshot => !!data && data.boundary === boundary);
		let base = snapshots.find((data) => data.kind === "base");
		if (!base) {
			// A compaction starts a new stable prefix. Before it, preserve the persisted head on reload.
			const initial = boundary === null
				? branch.find((entry) => entry.type === "message" && entry.message.role === "system" && entry.message.sections?.memory)
				: undefined;
			const initialSection = initial?.type === "message" && initial.message.role === "system" ? initial.message.sections?.memory : undefined;
			base = { boundary, kind: "base", section: initialSection ?? readIndex().section, timestamp: Date.now() };
			pi.appendEntry(ENTRY_TYPE, base);
		}
		return { branch, boundary, base, snapshots };
	}

	function appendUpdate(messages: ContextWithSystemEvent["messages"], ctx: ExtensionContext): ContextWithSystemEvent["messages"] {
		if (messages.length === 0) return messages;
		const { boundary, base, snapshots } = state(ctx);
		const current = readIndex().section;
		const latest = snapshots.filter((data) => data.kind === "update").at(-1) ?? base;
		if (current === latest.section) return messages;
		const supportsSystem = (ctx.model?.compat as { supportsMidConvoSystemMessages?: boolean } | undefined)?.supportsMidConvoSystemMessages === true;
		const update: Snapshot = {
			boundary, kind: "update", section: current,
			role: supportsSystem ? "system" : "user",
			timestamp: Math.max(Date.now(), latest.timestamp + 1),
		};
		pi.appendEntry(ENTRY_TYPE, update);
		return [...messages, patch(update)];
	}

	return {
		beforeAgentStart(event: BeforeAgentStartEvent, ctx: ExtensionContext): void {
			event.systemPromptOptions.sections.memory = state(ctx).base.section;
		},

		replaySuffix(
			prefix: ContextWithSystemEvent["messages"],
			suffixEntries: SessionProjection["entries"],
			ctx: ExtensionContext,
		): ContextWithSystemEvent["messages"] {
			const { boundary } = state(ctx);
			const result = prefix.slice();
			for (const projected of suffixEntries) {
				const data = snapshot(projected.sourceEntry);
				if (data && data.boundary === boundary && data.kind === "update") result.push(patch(data));
				result.push(...projected.messages);
			}
			return appendUpdate(result, ctx);
		},

		context(messages: ContextWithSystemEvent["messages"], ctx: ExtensionContext): ContextWithSystemEvent["messages"] {
			if (messages.length === 0) return messages;
			const { branch, boundary, base, snapshots } = state(ctx);
			const result = messages.slice();
			if (result[0]?.role === "system") {
				result[0] = { ...result[0], sections: { ...result[0].sections, memory: base.section } };
			}
			if (!snapshots.some(data => data.kind === "update")) return appendUpdate(result, ctx);
			const insertions: Array<{ at: number; message: ContextWithSystemEvent["messages"][number] }> = [];
			let cursor = 1;
			for (const projected of buildSessionProjection(branch).entries) {
				const data = snapshot(projected.sourceEntry);
				if (data && data.boundary === boundary && data.kind === "update") {
					insertions.push({ at: cursor, message: patch(data) });
				}
				for (const message of projected.messages) {
					const encoded = JSON.stringify(message);
					for (let index = cursor; index < messages.length; index++) {
						if (JSON.stringify(messages[index]) !== encoded) continue;
						cursor = index + 1;
						break;
					}
				}
			}
			for (const insertion of insertions.reverse()) result.splice(insertion.at, 0, insertion.message);
			return appendUpdate(result, ctx);
		},

		toolResult(event: ToolResultEvent, ctx: ExtensionContext): ToolResultEventResult | undefined {
			if (event.isError || (event.toolName !== "write" && event.toolName !== "edit") || typeof event.input?.path !== "string") return;
			const requested = path.resolve(ctx.cwd, event.input.path.replace(/[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g, " ").replace(/^@/, "").replace(/^~(?=$|\/)/, os.homedir()));
			let target: string;
			try { target = fs.realpathSync(requested); } catch { return; }
			let index: string;
			try { index = fs.realpathSync(indexPath()); } catch { return; }
			if (target !== index) return;
			const notice = nearLimit();
			if (!notice) return;
			// As Pi's notices: after a blank line, in the result's text.
			const last = event.content.findLastIndex((part) => part.type === "text");
			return { content: event.content.map((part, i) => i === last && part.type === "text" ? { ...part, text: `${part.text}\n\n${notice}` } : part) };
		},
	};
}
