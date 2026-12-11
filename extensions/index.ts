import * as fs from "node:fs";
import * as path from "node:path";
import {
	buildSessionProjection, getAgentDir, keyText,
	type ContextWithSystemEvent, type ExtensionAPI, type ExtensionContext, type SessionEntry, type SessionProjection,
} from "@earendil-works/pi-coding-agent";
import { getKeybindings, matchesKey, Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { renderToolCall } from "./render-call.js";
import { executeHistory, historyParameterProperties, stringEnum, type TapeToolDetails } from "./history.js";
import { legacyContext, legacyVisibleEntryIds, prepareProjectedAnchorCompaction } from "./legacy.js";
import { keptEntryId, nativeSettings, summarize } from "./compaction.js";
import { branchSummary } from "./branch-summary.js";
import { createMemory } from "./memory.js";
import { registerMemoryTool } from "./memory-tool.js";
import {
	DREAM_ENV, dreamAgentEnd, dreamAgentSettled, dreamPromptSection, dreamSessionShutdown,
	dreamInputMessage, dreamSessionStart, dreamToolCall, dreamTurnEnd, getDreamSettingsWarnings, maybeStartDream, registerDreamRenderer, showDreamNotice,
} from "./dream.js";

export { prepareProjectedAnchorCompaction } from "./legacy.js";

function compactSetting(): { compactAt?: number; warning?: string } {
	try {
		const settings = JSON.parse(fs.readFileSync(path.join(getAgentDir(), "settings.json"), "utf8"));
		const section = settings["pi-tape"];
		if (section !== undefined && (!section || typeof section !== "object" || Array.isArray(section))) {
			return { warning: "Invalid pi-tape settings; turn-end threshold disabled." };
		}
		const value = section?.compactAt;
		if (value === undefined) return {};
		if (Number.isSafeInteger(value) && value > 0) return { compactAt: value };
		return { warning: "Invalid pi-tape.compactAt; turn-end threshold disabled." };
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
		return { warning: "Invalid pi-tape settings; turn-end threshold disabled." };
	}
}

export default function (pi: ExtensionAPI) {
	const memory = createMemory(pi);
	registerMemoryTool(pi);
	let requested = false;
	type RequestSnapshot = { messages: ContextWithSystemEvent["messages"]; entryIds: Set<string> };
	let requestSnapshot: RequestSnapshot | undefined;
	type Fallback = { sessionId: string; leafId: string | null; revision: number; signal: AbortSignal };
	let revision = 0;
	let pendingFallback: Fallback | undefined;
	let yieldingFallback: Fallback | undefined;
	const clearFallback = () => { pendingFallback = undefined; yieldingFallback = undefined; revision++; };
	const matchesFallback = (fallback: Fallback, ctx: ExtensionContext) => {
		if (fallback.revision !== revision || fallback.signal.aborted || fallback.sessionId !== ctx.sessionManager.getSessionId()) return false;
		const branch = ctx.sessionManager.getBranch();
		const index = branch.findIndex(entry => entry.id === fallback.leafId);
		return index >= 0 && !branch.slice(index + 1).some(entry => entry.type === "compaction");
	};
	const canReuseSnapshot = (
		snapshot: RequestSnapshot | undefined,
		branch: SessionEntry[],
		projection: SessionProjection,
		edited: boolean,
	): snapshot is RequestSnapshot => {
		if (!snapshot || edited) return false;
		if (branch.some(entry => !snapshot.entryIds.has(entry.id) && (entry.type === "context_edit" || entry.type === "compaction"))) return false;
		return projection.entries.some(entry => snapshot.entryIds.has(entry.sourceEntry.id));
	};
	const projectContext = (
		ctx: ExtensionContext,
		source?: { messages: ContextWithSystemEvent["messages"] } | { projection: SessionProjection; edited?: boolean },
	) => {
		const branch = ctx.sessionManager.getBranch();
		if (source && "messages" in source) {
			const messages = memory.context(legacyContext(source.messages, branch), ctx);
			requestSnapshot = { messages: structuredClone(messages), entryIds: new Set(ctx.sessionManager.getBranch().map(entry => entry.id)) };
			return messages;
		}
		const projection = source?.projection ?? buildSessionProjection(branch);
		const branchIds = new Set(branch.map(entry => entry.id));
		const draftIndex = projection.entries.findIndex(entry => !branchIds.has(entry.sourceEntry.id));
		const committedEntries = draftIndex >= 0 ? projection.entries.slice(0, draftIndex) : projection.entries;
		const draftMessages = draftIndex >= 0 ? projection.entries.slice(draftIndex).flatMap(entry => entry.messages) : [];
		const snapshot = requestSnapshot;
		if (canReuseSnapshot(snapshot, branch, projection, source?.edited ?? false)) {
			const suffixEntries = committedEntries.filter(entry => !snapshot.entryIds.has(entry.sourceEntry.id));
			return [...memory.replaySuffix(snapshot.messages, suffixEntries, ctx), ...draftMessages];
		}
		const committedProjection = draftIndex >= 0
			? { ...projection, entries: committedEntries, messages: committedEntries.flatMap(entry => entry.messages) }
			: projection;
		return [...memory.context(legacyContext(committedProjection.messages, branch, committedProjection), ctx), ...draftMessages];
	};
	const cutFor = (ctx: ExtensionContext, projection = buildSessionProjection(ctx.sessionManager.getBranch())) => keptEntryId(
		projection.entries, legacyVisibleEntryIds(ctx.sessionManager.getBranch(), projection), nativeSettings(pi).getCompactionSettings(ctx.model).keepRecentTokens,
	);

	const tapeParameters = Type.Object({
		action: stringEnum(["compact", "search", "view"] as const, { description: "Action to perform" }),
		...historyParameterProperties,
	});

	pi.registerTool<typeof tapeParameters, TapeToolDetails>({
		name: "tape",
		label: "Tape",
		constrainedSampling: { type: "json_schema", strict: "prefer" },
		description: "Compact the context and search history. `compact` replaces the conversation so far with a summary; `search` finds entries by text, kind, or time; `view` displays an entry, or the entries around it.",
		promptSnippet: "Compact context and search history",
		promptGuidelines: [
			"Use tape(action='compact') when a piece of work is finished or its details no longer need to stay in context.",
			"Use tape(action='search', query=...) to find what memory and the summary leave out.",
		],
		parameters: tapeParameters,
		renderCall(args, theme, context) {
			return renderToolCall("tape", args, theme, !context.isPartial, context.lastComponent);
		},
		renderResult(result, { expanded }, theme, context) {
			const text = result.content.filter(part => part.type === "text").map(part => part.text).join("\n");
			if (context.isError) return new Text(theme.fg("error", text), 0, 0);
			const details = result.details && typeof result.details === "object" ? result.details : undefined;
			let body = text;
			let suffix = "";
			let visible = text;
			let hidden = "";
			let collapsed = false;
			if (details && "results" in details && Array.isArray(details.results) && details.results.length) {
				const blocks = text.split("\n\n");
				body = blocks.slice(0, details.results.length).join("\n\n");
				suffix = text.slice(body.length);
				visible = blocks.slice(0, Math.min(5, details.results.length)).join("\n\n");
				hidden = blocks.slice(5, details.results.length).join("\n\n");
				collapsed = details.results.length > 5;
			} else if (details && "shownLines" in details && typeof details.shownLines === "number") {
				const lines = text.split("\n");
				body = lines.slice(0, details.shownLines + 1).join("\n");
				suffix = text.slice(body.length);
				visible = lines.slice(0, Math.min(15, details.shownLines) + 1).join("\n");
				hidden = lines.slice(16, details.shownLines + 1).join("\n");
				collapsed = details.shownLines > 15;
			}
			const truncated = Boolean(details && "truncation" in details && details.truncation?.truncated);
			const styledSuffix = suffix.split(/(\n\n)/).map(part => {
				if (!part || /^\n+$/.test(part)) return part;
				const warning = truncated && (part.startsWith("[Showing lines ") || part.trimStart().startsWith("[Line ") || part.startsWith("[Output truncated:"));
				return theme.fg(warning ? "warning" : "dim", part);
			}).join("");
			if (expanded || !collapsed) return new Text(theme.fg("toolOutput", body) + styledSuffix, 0, 0);
			return {
				render(width: number) {
					const count = Math.max(hidden.split("\n").length, new Text(hidden, 0, 0).render(width).length);
					const hint = theme.fg("muted", `... (${count} more lines, ${(context as { keyText?: typeof keyText }).keyText?.("app.tools.expand") ?? keyText("app.tools.expand")} to expand)`);
					return new Text(`${theme.fg("toolOutput", visible)}\n\n${hint}${styledSuffix}`, 0, 0).render(width);
				},
				invalidate() {},
			};
		},
		async execute(_id, params, signal, _onUpdate, ctx) {
			if (signal?.aborted) throw new Error("Operation cancelled.");
			if (params.action !== "compact") return executeHistory({ ...params, action: params.action }, signal, ctx);
			for (const [name, value] of Object.entries(params)) {
				if (name !== "action" && value !== undefined) throw new Error(`\`${name}\` is not valid for compact.`);
			}
			if (!cutFor(ctx)) throw new Error("Nothing to compact.");
			requested = true;
			return { content: [{ type: "text", text: "Compacting the context after this turn." }], details: {} };
		},
	});

	pi.on("before_agent_start", (event, ctx) => {
		memory.beforeAgentStart(event, ctx);
		const dream = dreamPromptSection();
		if (dream) event.systemPromptOptions.sections.dream = dream;
	});
	pi.on("tool_call", dreamToolCall);
	pi.on("tool_result", memory.toolResult);
	pi.on("context_with_system", (event, ctx) => {
		const messages = projectContext(ctx, { messages: event.messages });
		return messages === event.messages ? undefined : { messages };
	});

	pi.on("turn_end", async (event, ctx) => {
		dreamTurnEnd(event, ctx);
		const explicit = requested;
		requested = false;
		if (event.entries.some(entry => entry.type === "compaction")) { clearFallback(); return; }
		if (pendingFallback || yieldingFallback) {
			if (matchesFallback((pendingFallback ?? yieldingFallback)!, ctx)) return;
			clearFallback();
		}
		if (event.outcome !== "completed") return;
		const settings = nativeSettings(pi).getCompactionSettings(ctx.model);
		const compactAt = compactSetting().compactAt;
		if (!explicit && (!settings.enabled || compactAt === undefined || (ctx.getContextUsage()?.tokens ?? 0) < compactAt)) return;
		const projection = { ...buildSessionProjection(ctx.sessionManager.getBranch()), entries: event.context.contextEntries, messages: event.context.contextMessages };
		const firstKeptEntryId = cutFor(ctx, projection);
		if (!firstKeptEntryId) return;
		const controller = new AbortController();
		const signal = ctx.signal ? AbortSignal.any([ctx.signal, controller.signal]) : controller.signal;
		const fallback = { sessionId: ctx.sessionManager.getSessionId(), leafId: ctx.sessionManager.getLeafId(), revision, signal };
		const keybindings = ctx.mode === "tui" ? getKeybindings() : undefined;
		const unsubscribe = ctx.mode === "tui" ? ctx.ui.onTerminalInput(data => {
			if (matchesKey(data, "escape") || keybindings!.matches(data, "app.interrupt")) {
				controller.abort();
				return { consume: true };
			}
		}) : undefined;
		if (ctx.hasUI) ctx.ui.setWorkingMessage(`Compacting context... (${keybindings?.getKeys("app.interrupt").join("/") || "esc"} to cancel)`);
		try {
			const result = await summarize(pi, ctx, projectContext(ctx, { projection, edited: event.entries.some(entry => entry.type === "context_edit") }), signal);
			requestSnapshot = undefined;
			return { entries: [...event.entries, { type: "compaction" as const, ...result, firstKeptEntryId }] };
		} catch (error) {
			if (signal.aborted || (error instanceof Error && error.name === "AbortError")) return;
			if (!ctx.model) ctx.ui.notify(`Compaction failed: ${error instanceof Error ? error.message : String(error)}`, "error");
			else if (matchesFallback(fallback, ctx)) pendingFallback = fallback;
		} finally {
			unsubscribe?.();
			if (ctx.hasUI) ctx.ui.setWorkingMessage();
		}
	});

	pi.on("session_before_compact", async (event, ctx) => {
		const fallback = pendingFallback ?? yieldingFallback;
		const yieldToCore = fallback && matchesFallback(fallback, ctx);
		if (fallback) clearFallback();
		// Old anchors remain an effective boundary until replaced by a native compaction.
		const legacy = prepareProjectedAnchorCompaction(event.branchEntries, event.preparation.settings, ctx.getContextUsage()?.tokens ?? event.preparation.tokensBefore, event.preparation.fileOps);
		if (legacy) Object.assign(event.preparation, legacy);
		if (event.reason === "overflow" || yieldToCore) return;
		try {
			const result = await summarize(pi, ctx, projectContext(ctx), event.signal, event.customInstructions);
			return { compaction: { ...result, firstKeptEntryId: event.preparation.firstKeptEntryId, tokensBefore: event.preparation.tokensBefore } };
		} catch (error) {
			if (event.signal?.aborted || (error instanceof Error && error.name === "AbortError")) return { cancel: true };
			if (!ctx.model) {
				ctx.ui.notify(`Compaction failed: ${error instanceof Error ? error.message : String(error)}`, "error");
				return { cancel: true };
			}
		}
	});
	pi.on("session_compact", () => { requestSnapshot = undefined; clearFallback(); });
	pi.on("session_compact_failed", () => { clearFallback(); });
	pi.on("session_before_tree", (event, ctx) => branchSummary(pi, ctx, event, () => projectContext(ctx)));
	pi.on("session_tree", () => { requestSnapshot = undefined; requested = false; clearFallback(); });

	registerDreamRenderer(pi);
	let noticeCtx: ExtensionContext | undefined;
	const showNotice = () => {
		if (!noticeCtx?.isIdle()) return;
		try { showDreamNotice(pi); } catch { /* Dream state must not interrupt the session. */ }
	};
	const startDream = () => {
		if (noticeCtx) void maybeStartDream(noticeCtx.mode, Date.now(), showNotice).catch(() => {});
	};
	pi.on("session_start", (_event, ctx) => {
		clearFallback();
		requestSnapshot = undefined;
		requested = false;
		for (const warning of [compactSetting().warning, ...getDreamSettingsWarnings()]) {
			if (warning) ctx.ui.notify(warning, "warning");
		}
		dreamSessionStart();
		if (ctx.mode !== "tui" || process.env[DREAM_ENV]) return;
		noticeCtx = ctx;
		showNotice();
		startDream();
	});
	pi.on("agent_settled", async (event, ctx) => {
		const fallback = pendingFallback;
		if (fallback) {
			if (event.aborted || !matchesFallback(fallback, ctx)) clearFallback();
			else if (!ctx.model) {
				clearFallback();
				ctx.ui.notify("Compaction failed: No model selected.", "error");
			} else if (ctx.isIdle() && !ctx.hasPendingMessages()) {
				pendingFallback = undefined;
				yieldingFallback = fallback;
				await new Promise<void>(resolve => {
					const done = () => {
						if (pendingFallback === fallback || yieldingFallback === fallback) clearFallback();
						resolve();
					};
					try { ctx.compact({ onComplete: done, onError: done }); }
					catch (error) {
						done();
						ctx.ui.notify(`Compaction failed: ${error instanceof Error ? error.message : String(error)}`, "error");
					}
				});
			}
		}
		dreamAgentSettled(event); showNotice(); startDream();
	});
	pi.on("agent_end", dreamAgentEnd);
	pi.on("input", (event) => {
		const text = dreamInputMessage(event.text);
		return text === undefined ? undefined : { action: "transform" as const, text };
	});
	pi.on("session_shutdown", () => { clearFallback(); noticeCtx = undefined; dreamSessionShutdown(); });
}
