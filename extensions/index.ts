import * as fs from "node:fs";
import * as path from "node:path";
import {
	buildSessionProjection, getAgentDir,
	type ContextWithSystemEvent, type ExtensionAPI, type ExtensionContext, type SessionProjection,
} from "@earendil-works/pi-coding-agent";
import { getKeybindings, matchesKey } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { branchSummary, keptEntryId, nativeSettings, summarize } from "./compaction.js";
import { DREAM_ENV, dreamHooks, getDreamSettingsWarnings, maybeStartDream, registerDreamRenderer, showDreamNotice } from "./dream.js";
import { executeHistory, historyParameterProperties, stringEnum, type TapeToolDetails } from "./history.js";
import { legacyContext, legacyVisibleEntryIds, prepareProjectedAnchorCompaction } from "./legacy.js";
import { createMemory, registerMemoryTool, renderTextResult, renderToolCall } from "./memory.js";

export { prepareProjectedAnchorCompaction } from "./legacy.js";

function compactSetting(): { compactAt?: number; warning?: string } {
	try {
		const section = JSON.parse(fs.readFileSync(path.join(getAgentDir(), "settings.json"), "utf8"))["pi-tape"];
		if (section !== undefined && (!section || typeof section !== "object" || Array.isArray(section))) return { warning: "Invalid pi-tape settings; turn-end threshold disabled." };
		const value = section?.compactAt;
		return value === undefined ? {} : Number.isSafeInteger(value) && value > 0 ? { compactAt: value } : { warning: "Invalid pi-tape.compactAt; turn-end threshold disabled." };
	} catch (e) {
		return (e as NodeJS.ErrnoException).code === "ENOENT" ? {} : { warning: "Invalid pi-tape settings; turn-end threshold disabled." };
	}
}

export default function (pi: ExtensionAPI) {
	const memory = createMemory(pi);
	registerMemoryTool(pi);
	let requested = false, revision = 0;
	type Fallback = { sessionId: string; leafId: string | null; revision: number; signal: AbortSignal };
	let requestSnapshot: { messages: ContextWithSystemEvent["messages"]; entryIds: Set<string> } | undefined;
	let pendingFallback: Fallback | undefined, yieldingFallback: Fallback | undefined;
	const clearFallback = () => { pendingFallback = undefined; yieldingFallback = undefined; revision++; };
	const matchesFallback = (fb: Fallback, ctx: ExtensionContext) => {
		if (fb.revision !== revision || fb.signal.aborted || fb.sessionId !== ctx.sessionManager.getSessionId()) return false;
		const branch = ctx.sessionManager.getBranch(), idx = branch.findIndex(e => e.id === fb.leafId);
		return idx >= 0 && !branch.slice(idx + 1).some(e => e.type === "compaction");
	};
	const projectContext = (ctx: ExtensionContext, source?: { messages: ContextWithSystemEvent["messages"] } | { projection: SessionProjection; edited?: boolean }) => {
		const branch = ctx.sessionManager.getBranch();
		if (source && "messages" in source) {
			const messages = memory.context(legacyContext(source.messages, branch), ctx);
			requestSnapshot = { messages: structuredClone(messages), entryIds: new Set(ctx.sessionManager.getBranch().map(e => e.id)) };
			return messages;
		}
		const projection = source?.projection ?? buildSessionProjection(branch), branchIds = new Set(branch.map(e => e.id));
		const draftIdx = projection.entries.findIndex(e => !branchIds.has(e.sourceEntry.id));
		const committed = draftIdx >= 0 ? projection.entries.slice(0, draftIdx) : projection.entries;
		const draftMsgs = draftIdx >= 0 ? projection.entries.slice(draftIdx).flatMap(e => e.messages) : [];
		const snap = requestSnapshot;
		if (snap && !(source?.edited ?? false) && !branch.some(e => !snap.entryIds.has(e.id) && (e.type === "context_edit" || e.type === "compaction")) && projection.entries.some(e => snap.entryIds.has(e.sourceEntry.id))) {
			return [...memory.replaySuffix(snap.messages, committed.filter(e => !snap.entryIds.has(e.sourceEntry.id)), ctx), ...draftMsgs];
		}
		const committedProj = draftIdx >= 0 ? { ...projection, entries: committed, messages: committed.flatMap(e => e.messages) } : projection;
		return [...memory.context(legacyContext(committedProj.messages, branch, committedProj), ctx), ...draftMsgs];
	};
	const cutFor = (ctx: ExtensionContext, projection = buildSessionProjection(ctx.sessionManager.getBranch())) => keptEntryId(
		projection.entries, legacyVisibleEntryIds(ctx.sessionManager.getBranch(), projection), nativeSettings(pi).getCompactionSettings(ctx.model).keepRecentTokens,
	);

	const tapeParameters = Type.Object({ action: stringEnum(["compact", "search", "view"] as const, { description: "Action to perform" }), ...historyParameterProperties });
	pi.registerTool<typeof tapeParameters, TapeToolDetails>({
		name: "tape", label: "Tape", constrainedSampling: { type: "json_schema", strict: "prefer" },
		description: "Compact the context and search history. `compact` replaces the conversation so far with a summary; `search` finds entries by text, kind, or time; `view` displays an entry, or the entries around it.",
		promptSnippet: "Compact context and search history",
		promptGuidelines: [
			"Use tape(action='compact') when a piece of work is finished or its details no longer need to stay in context.",
			"Use tape(action='search', query=...) to find what memory and the summary leave out.",
		],
		parameters: tapeParameters,
		renderCall: (args, theme, context) => renderToolCall("tape", args, theme, !context.isPartial, context.lastComponent),
		renderResult: (result, { expanded }, theme, context) => renderTextResult(result, expanded, theme, context, text => {
			const details = result.details && typeof result.details === "object" ? result.details : undefined;
			let body = text, suffix = "", visible: string | undefined, hidden: string | undefined;
			if (details && "results" in details && Array.isArray(details.results) && details.results.length) {
				const blocks = text.split("\n\n"), n = details.results.length;
				body = blocks.slice(0, n).join("\n\n"); suffix = text.slice(body.length);
				if (n > 5) { visible = blocks.slice(0, 5).join("\n\n"); hidden = blocks.slice(5, n).join("\n\n"); }
			} else if (details && "shownLines" in details && typeof details.shownLines === "number") {
				const lines = text.split("\n"), n = details.shownLines;
				body = lines.slice(0, n + 1).join("\n"); suffix = text.slice(body.length);
				if (n > 15) { visible = lines.slice(0, 16).join("\n"); hidden = lines.slice(16, n + 1).join("\n"); }
			}
			const truncated = Boolean(details && "truncation" in details && details.truncation?.truncated);
			const styledSuffix = suffix.split(/(\n\n)/).map(p => !p || /^\n+$/.test(p) ? p : theme.fg(truncated && (p.startsWith("[Showing lines ") || p.trimStart().startsWith("[Line ") || p.startsWith("[Output truncated:")) ? "warning" : "dim", p)).join("");
			return { body, styledSuffix, visible, hidden };
		}),
		async execute(_id, params, signal, _onUpdate, ctx) {
			if (signal?.aborted) throw new Error("Operation cancelled.");
			if (params.action !== "compact") return executeHistory({ ...params, action: params.action }, signal, ctx);
			for (const [name, value] of Object.entries(params)) if (name !== "action" && value !== undefined) throw new Error(`\`${name}\` is not valid for compact.`);
			if (!cutFor(ctx)) throw new Error("Nothing to compact.");
			requested = true;
			return { content: [{ type: "text", text: "Compacting the context after this turn." }], details: {} };
		},
	});

	pi.on("before_agent_start", (event, ctx) => { memory.beforeAgentStart(event, ctx); const d = dreamHooks.promptSection(); if (d) event.systemPromptOptions.sections.dream = d; });
	pi.on("tool_call", dreamHooks.toolCall);
	pi.on("tool_result", memory.toolResult);
	pi.on("context_with_system", (event, ctx) => { const m = projectContext(ctx, { messages: event.messages }); return m === event.messages ? undefined : { messages: m }; });
	pi.on("turn_end", async (event, ctx) => {
		dreamHooks.turnEnd(event, ctx);
		const explicit = requested; requested = false;
		if (event.entries.some(e => e.type === "compaction")) { clearFallback(); return; }
		if (pendingFallback || yieldingFallback) { if (matchesFallback((pendingFallback ?? yieldingFallback)!, ctx)) return; clearFallback(); }
		if (event.outcome !== "completed") return;
		const settings = nativeSettings(pi).getCompactionSettings(ctx.model), compactAt = compactSetting().compactAt;
		if (!explicit && (!settings.enabled || compactAt === undefined || (ctx.getContextUsage()?.tokens ?? 0) < compactAt)) return;
		const projection = { ...buildSessionProjection(ctx.sessionManager.getBranch()), entries: event.context.contextEntries, messages: event.context.contextMessages };
		const firstKeptEntryId = cutFor(ctx, projection);
		if (!firstKeptEntryId) return;
		const controller = new AbortController(), signal = ctx.signal ? AbortSignal.any([ctx.signal, controller.signal]) : controller.signal;
		const fallback = { sessionId: ctx.sessionManager.getSessionId(), leafId: ctx.sessionManager.getLeafId(), revision, signal };
		const kb = ctx.mode === "tui" ? getKeybindings() : undefined;
		const unsub = ctx.mode === "tui" ? ctx.ui.onTerminalInput(data => { if (matchesKey(data, "escape") || kb!.matches(data, "app.interrupt")) { controller.abort(); return { consume: true }; } }) : undefined;
		if (ctx.hasUI) ctx.ui.setWorkingMessage(`Compacting context... (${kb?.getKeys("app.interrupt").join("/") || "esc"} to cancel)`);
		try {
			const result = await summarize(pi, ctx, projectContext(ctx, { projection, edited: event.entries.some(e => e.type === "context_edit") }), signal);
			requestSnapshot = undefined;
			return { entries: [...event.entries, { type: "compaction" as const, ...result, firstKeptEntryId }] };
		} catch (error) {
			if (signal.aborted || (error instanceof Error && error.name === "AbortError")) return;
			if (!ctx.model) ctx.ui.notify(`Compaction failed: ${error instanceof Error ? error.message : String(error)}`, "error");
			else if (matchesFallback(fallback, ctx)) pendingFallback = fallback;
		} finally { unsub?.(); if (ctx.hasUI) ctx.ui.setWorkingMessage(); }
	});
	pi.on("session_before_compact", async (event, ctx) => {
		const fallback = pendingFallback ?? yieldingFallback, yieldToCore = fallback && matchesFallback(fallback, ctx);
		if (fallback) clearFallback();
		const legacy = prepareProjectedAnchorCompaction(event.branchEntries, event.preparation.settings, ctx.getContextUsage()?.tokens ?? event.preparation.tokensBefore, event.preparation.fileOps);
		if (legacy) Object.assign(event.preparation, legacy);
		if (event.reason === "overflow" || yieldToCore) return;
		try {
			const result = await summarize(pi, ctx, projectContext(ctx), event.signal, event.customInstructions);
			return { compaction: { ...result, firstKeptEntryId: event.preparation.firstKeptEntryId, tokensBefore: event.preparation.tokensBefore } };
		} catch (error) {
			if (event.signal?.aborted || (error instanceof Error && error.name === "AbortError")) return { cancel: true };
			if (!ctx.model) { ctx.ui.notify(`Compaction failed: ${error instanceof Error ? error.message : String(error)}`, "error"); return { cancel: true }; }
		}
	});
	pi.on("session_compact", () => { requestSnapshot = undefined; clearFallback(); });
	pi.on("session_compact_failed", () => clearFallback());
	pi.on("session_before_tree", (event, ctx) => branchSummary(pi, ctx, event, () => projectContext(ctx)));
	pi.on("session_tree", () => { requestSnapshot = undefined; requested = false; clearFallback(); });

	registerDreamRenderer(pi);
	let noticeCtx: ExtensionContext | undefined;
	const showNotice = () => { if (noticeCtx?.isIdle()) try { showDreamNotice(pi); } catch {} };
	const startDream = () => { if (noticeCtx) void maybeStartDream(noticeCtx.mode, Date.now(), showNotice).catch(() => {}); };
	pi.on("session_start", (_event, ctx) => {
		clearFallback(); requestSnapshot = undefined; requested = false;
		for (const w of [compactSetting().warning, ...getDreamSettingsWarnings()]) if (w) ctx.ui.notify(w, "warning");
		dreamHooks.sessionStart();
		if (ctx.mode !== "tui" || process.env[DREAM_ENV]) return;
		noticeCtx = ctx; showNotice(); startDream();
	});
	pi.on("agent_settled", async (event, ctx) => {
		const fb = pendingFallback;
		if (fb) {
			if (event.aborted || !matchesFallback(fb, ctx)) clearFallback();
			else if (!ctx.model) { clearFallback(); ctx.ui.notify("Compaction failed: No model selected.", "error"); }
			else if (ctx.isIdle() && !ctx.hasPendingMessages()) {
				pendingFallback = undefined; yieldingFallback = fb;
				await new Promise<void>(resolve => {
					const done = () => { if (pendingFallback === fb || yieldingFallback === fb) clearFallback(); resolve(); };
					try { ctx.compact({ onComplete: done, onError: done }); }
					catch (e) { done(); ctx.ui.notify(`Compaction failed: ${e instanceof Error ? e.message : String(e)}`, "error"); }
				});
			}
		}
		dreamHooks.agentSettled(event); showNotice(); startDream();
	});
	pi.on("agent_end", dreamHooks.agentEnd);
	pi.on("input", event => { const text = dreamHooks.inputMessage(event.text); return text === undefined ? undefined : { action: "transform" as const, text }; });
	pi.on("session_shutdown", () => { clearFallback(); noticeCtx = undefined; dreamHooks.sessionShutdown(); });
}
