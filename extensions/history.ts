import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { StringEnum } from "@earendil-works/pi-ai";
import {
	buildSessionProjection, DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, formatSize, getAgentDir, truncateHead,
	type ExtensionContext, type SessionProjection, type TruncationResult,
} from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";
import { legacyVisibleEntryIds } from "./legacy.js";

const HISTORY_BATCH = 512;
const KINDS = ["message", "tool_result", "tool_call", "compaction", "branch_summary", "custom"] as const;
const SCOPES = ["branch", "tree", "cwd", "all"] as const;
export const stringEnum = <const T extends readonly string[]>(values: T, options?: { description?: string }) => Type.Unsafe<T[number]>(StringEnum(values, options));
export const isSubpath = (root: string, target: string) => { const r = path.relative(root, target); return !!r && r !== ".." && !r.startsWith(`..${path.sep}`) && !path.isAbsolute(r); };

export const historyParameterProperties = {
	query: Type.Optional(Type.String({ description: "Case-insensitive substring query for search; spaces mean AND, | means OR. Optional when kinds, start, or end is set." })),
	kinds: Type.Optional(Type.Array(stringEnum(KINDS), { description: "Entry kinds for search: message, tool_result, tool_call, compaction, branch_summary, or custom (default: message, tool_call, and tool_result)." })),
	start: Type.Optional(Type.String({ description: "Inclusive start time for search: ISO timestamp or YYYY-MM-DD." })),
	end: Type.Optional(Type.String({ description: "Inclusive end time for search: ISO timestamp or YYYY-MM-DD." })),
	scope: Type.Optional(stringEnum(SCOPES, { description: "Scope for search (default: branch). branch uses the current branch; tree uses the current Session's whole tree; cwd uses Sessions in the current working directory; all uses all Sessions." })),
	entryId: Type.Optional(Type.String({ description: "Entry ID for view." })),
	sessionFile: Type.Optional(Type.String({ description: "Session file of the entry for view (default: the current Session)." })),
	around: Type.Optional(Type.Integer({ minimum: 0, maximum: 20, description: "Entries to list on each side of the entry for view (default: 0, max: 20)." })),
	limit: Type.Optional(Type.Integer({ minimum: 1, description: "Maximum results for search, or lines to read for view (default: 10 results, all lines)." })),
	offset: Type.Optional(Type.Integer({ minimum: 0, description: "Number of search results to skip (default: 0), or the line to start from for view (1-indexed, default: 1)." })),
};
const historySchema = Type.Object({ action: stringEnum(["search", "view"] as const), ...historyParameterProperties });
type Kind = typeof KINDS[number];
export type HistoryParams = Static<typeof historySchema>;
export interface HistoryExclusions { entryIds: Set<string>; entries: SessionProjection["entries"] }
interface Item { entryId: string; timestamp?: string; kind: Kind; role: string; toolName?: string; text: string; sessionFile?: string }
export type ItemMetadata = Omit<Item, "text">;
export type TapeToolDetails =
	| { results: ItemMetadata[]; total: number; offset: number; limit: number }
	| { entryId: string; sessionFile?: string; around: number; results: ItemMetadata[]; total: number; shown: number }
	| { entryId: string; sessionFile?: string; offset: number; limit: number | null; totalLines: number; shownLines: number; truncation?: TruncationResult; fullOutputPath?: string }
	| Record<string, never>;

const yieldTick = () => new Promise<void>(r => setImmediate(r));
const aborted = (s?: AbortSignal) => { if (s?.aborted) throw new Error("Operation cancelled."); };
const resolved = (f: string) => { try { return fs.realpathSync.native(f); } catch { return path.resolve(f); } };
const displayPath = (f: string) => { const h = os.homedir(); return f.startsWith(h + path.sep) ? "~" + f.slice(h.length) : f; };
const escapeRx = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const parseTs = (v: unknown) => { if (typeof v !== "string" && typeof v !== "number") return undefined; const ms = typeof v === "number" ? Math.trunc(v) + 0 : Date.parse(v); return Number.isFinite(ms) && Math.abs(ms) <= 8.64e15 ? ms : undefined; };
const makeResult = (text: string, details: TapeToolDetails) => ({ content: [{ type: "text" as const, text }], details });
const integer = (v: number | undefined, name: string, min: number, fallback: number) => {
	if (v === undefined) return fallback;
	if (!Number.isInteger(v) || v < min) throw new Error(`\`${name}\` must be an integer of at least ${min}.`);
	return v;
};
const countLines = (s: string) => { let n = 1; for (let i = s.indexOf("\n"); i !== -1; i = s.indexOf("\n", i + 1)) n++; return n; };

function textContent(content: any, calls = false): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	let out = "";
	for (const b of content) {
		const p = typeof b === "string" ? b : b?.type === "text" ? b.text : calls && b?.type === "toolCall" && b.name !== "tape" ? `${b.name}(${JSON.stringify(b.arguments ?? {})})` : "";
		if (p) out = out ? `${out}\n\n${p}` : String(p);
	}
	return out;
}

function items(entry: any, sessionFile?: string, timestamp?: string, kindSet?: Set<Kind>): Item[] {
	const base = { entryId: entry.id, ...(timestamp !== undefined && { timestamp }), sessionFile };
	const anchor = entry.message?.details?.tapeAnchor;
	if (anchor?.version === 1 && typeof anchor.summary === "string") return !kindSet || kindSet.has("compaction") ? [{ ...base, kind: "compaction", role: "compaction", text: anchor.summary }] : [];
	if (entry.type === "compaction" || entry.type === "branch_summary") return !kindSet || kindSet.has(entry.type) ? [{ ...base, kind: entry.type, role: entry.type, text: entry.summary ?? "" }] : [];
	if (entry.type === "custom_message") return !kindSet || kindSet.has("custom") ? [{ ...base, kind: "custom", role: "custom", text: textContent(entry.content) }] : [];
	if (entry.type === "custom") return !kindSet || kindSet.has("custom") ? [{ ...base, kind: "custom", role: "custom", text: JSON.stringify(entry.data ?? {}) }] : [];
	if (entry.type !== "message" || !entry.message) return [];
	const m = entry.message;
	if (m.role === "toolResult") return m.toolName === "tape" || (kindSet && !kindSet.has("tool_result")) ? [] : [{ ...base, kind: "tool_result", role: m.role, toolName: m.toolName, text: textContent(m.content) }];
	const found: Item[] = [];
	if (!kindSet || kindSet.has("message")) {
		const text = textContent(m.content);
		if (text || m.role === "user" || (m.role === "assistant" && !m.content?.some?.((b: any) => b.type === "toolCall"))) found.push({ ...base, kind: "message", role: m.role, text });
	}
	if ((!kindSet || kindSet.has("tool_call")) && m.role === "assistant" && Array.isArray(m.content)) {
		for (const c of m.content) if (c?.type === "toolCall" && c.name !== "tape") found.push({ ...base, kind: "tool_call", role: "assistant", toolName: c.name, text: `${c.name}(${JSON.stringify(c.arguments ?? {})})` });
	}
	return found;
}

const header = (item: Item) => `${item.entryId}  ${item.kind === "message" ? item.role : item.kind === "tool_call" || item.kind === "tool_result" ? `${item.kind} ${item.toolName}` : item.kind}${item.timestamp ? `  ${item.timestamp.slice(0, 16).replace("T", " ")}` : ""}`;

function preview(text: string, term?: string): string {
	const collapsed = text.replace(/\s+/gu, " ").trim();
	let match = term ? Math.max(0, collapsed.toLowerCase().indexOf(term)) : 0;
	if (match > 0 && collapsed.includes("\u0130")) {
		let orig = 0;
		for (let low = 0; orig < collapsed.length && low < match; orig++) low += collapsed.charCodeAt(orig) === 0x0130 ? 2 : 1;
		match = orig;
	}
	let start = match, back = 50;
	while (start > 0 && back-- > 0) {
		const lo = collapsed.charCodeAt(start - 1), hi = start >= 2 ? collapsed.charCodeAt(start - 2) : 0;
		start -= lo >= 0xdc00 && lo <= 0xdfff && hi >= 0xd800 && hi <= 0xdbff ? 2 : 1;
	}
	const leading = start > 0 ? "…" : "", max = 200 - leading.length;
	let end = start, prev = start;
	for (let c = 0; end < collapsed.length && c < max; c++) { prev = end; end += collapsed.codePointAt(end)! > 0xffff ? 2 : 1; }
	return leading + collapsed.slice(start, end < collapsed.length ? prev : end) + (end < collapsed.length ? "…" : "");
}

const row = (item: Item, term?: string, showFile = false) => `${header(item)}\n  ${preview(item.text, term)}${showFile && item.sessionFile ? `\n  sessionFile: ${displayPath(item.sessionFile)}` : ""}`;

async function readSessionHeader(file: string, signal?: AbortSignal): Promise<{ hasHeader: boolean; cwd?: string } | undefined> {
	let handle: fs.promises.FileHandle;
	try { handle = await fs.promises.open(file, "r"); } catch (e: any) { if (e.code === "ENOENT") return undefined; throw e; }
	try {
		const buf = Buffer.allocUnsafe(4096), parts: Buffer[] = [];
		let total = 0, line = "";
		while (total < 65536) {
			aborted(signal);
			const { bytesRead } = await handle.read(buf, 0, buf.length, null);
			if (!bytesRead) { line = parts.length ? Buffer.concat(parts, total).toString("utf8") : ""; break; }
			const slice = buf.subarray(0, bytesRead), nl = slice.indexOf(0x0a);
			if (nl !== -1) { line = (parts.length ? Buffer.concat([...parts, slice.subarray(0, nl)], total + nl) : slice.subarray(0, nl)).toString("utf8"); break; }
			parts.push(Buffer.from(slice)); total += bytesRead;
		}
		try { const e = line.trim() ? JSON.parse(line) : null; return e?.type === "session" ? { hasHeader: true, cwd: e.cwd } : { hasHeader: false }; } catch { return { hasHeader: false }; }
	} finally { await handle.close(); }
}

const NON_CTRL_U_RX = /\\u(?:[^0]|0[^0]|00(?:[^01]|0[89aAcCdD]))/;
type Prefilter = { source: string; flags: string; test: (s: string) => boolean; line?: (s: string) => boolean };

function buildPrefilter(query: string[][], kindSet: Set<Kind>): Prefilter | undefined {
	const safeTerm = (t: string) => t.length <= 2000 && !"null".includes(t) && !/[\x00-\x20"\\\/():,{}\[\]]/.test(t) && !/^[0-9e.+-]+$/i.test(t) && [...t].every(c => c.toLowerCase() === c.toUpperCase() || /^[a-z]$/i.test(c));
	if (query.length) {
		const groups: RegExp[][] = [], coarse: string[] = [];
		let totalLen = 0, hasI = false, hasK = false;
		for (const g of query) {
			const safe = g.filter(safeTerm);
			if (!safe.length) return undefined;
			const best = escapeRx(safe.reduce((a, b) => (b.length > a.length ? b : a)));
			if ((totalLen += best.length) > 4000) return undefined;
			for (const t of safe) { if (t.includes("i") || t.includes("\u0307")) hasI = true; if (t.includes("k")) hasK = true; }
			groups.push(safe.map(t => new RegExp(escapeRx(t), "i")));
			coarse.push(best);
		}
		const source = [...coarse, ...(hasI ? ["\u0130"] : []), ...(hasK ? ["\u212a"] : [])].join("|");
		const rx = new RegExp(source, "i");
		const line = groups.some(g => g.length > 1)
			? (s: string) => (hasI && s.includes("\u0130")) || (hasK && s.includes("\u212a")) || groups.some(rxs => rxs.every(r => r.test(s)))
			: undefined;
		return { source, flags: "gi", test: (s: string) => rx.test(s), line };
	}
	const source = kindSet.size === 1 ? (kindSet.has("branch_summary") ? "branch_summary" : kindSet.has("compaction") ? "compaction|tapeAnchor" : kindSet.has("custom") ? "custom" : undefined) : undefined;
	if (!source) return undefined;
	const rx = new RegExp(source);
	return { source, flags: "g", test: (s: string) => rx.test(s) };
}

async function parsedSession(file: string, signal?: AbortSignal, prefilter?: Prefilter, needCwd = false) {
	let raw: string;
	try { raw = (await fs.promises.readFile(file, { signal })).toString("utf8"); } catch (e: any) { aborted(signal); if (e.code === "ENOENT") return undefined; throw e; }
	aborted(signal);
	const entries: any[] = [];
	let cwd: string | undefined, lines = 0;
	if (prefilter && !NON_CTRL_U_RX.test(raw)) {
		const rx = new RegExp(needCwd ? `${prefilter.source}|"session"` : prefilter.source, prefilter.flags);
		for (let m: RegExpExecArray | null; (m = rx.exec(raw)) !== null; ) {
			if (lines > 0 && lines % HISTORY_BATCH === 0) { await yieldTick(); aborted(signal); }
			lines++;
			const start = raw.lastIndexOf("\n", m.index) + 1, nl = raw.indexOf("\n", m.index), end = nl === -1 ? raw.length : nl;
			rx.lastIndex = end + 1;
			const line = raw.slice(start, end);
			const matched = (!needCwd || prefilter.test(line)) && (!prefilter.line || prefilter.line(line));
			if (matched || (needCwd && line.includes('"session"'))) {
				try { const e = JSON.parse(line); if (e.type === "session") cwd = e.cwd; else if (matched) entries.push(e); } catch {}
			}
			if (nl === -1) break;
		}
		return { cwd, entries };
	}
	for (let s = 0; s < raw.length; ) {
		if (lines > 0 && lines % HISTORY_BATCH === 0) { await yieldTick(); aborted(signal); }
		lines++;
		const nl = raw.indexOf("\n", s), line = raw.slice(s, nl === -1 ? raw.length : nl);
		s = nl === -1 ? raw.length : nl + 1;
		if (!line.length || (line.charCodeAt(0) <= 32 && !line.trim())) continue;
		if (prefilter && !NON_CTRL_U_RX.test(line) && (!prefilter.test(line) || (prefilter.line && !prefilter.line(line))) && !(needCwd && line.includes('"session"'))) continue;
		try { const e = JSON.parse(line); if (e.type === "session") cwd = e.cwd; else entries.push(e); } catch {}
	}
	return { cwd, entries };
}

function parseBound(value: string | undefined, name: string): number | undefined {
	if (value === undefined) return undefined;
	const parsed = Date.parse(value), date = Date.parse(value.slice(0, 10));
	if (!/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2}))?$/.test(value) || !Number.isFinite(parsed) || !Number.isFinite(date) || new Date(date).toISOString().slice(0, 10) !== value.slice(0, 10)) {
		throw new Error(`\`${name}\` is not a valid timestamp. Use an ISO timestamp or YYYY-MM-DD.`);
	}
	return name === "end" && value.length === 10 ? parsed + 86400000 - 1 : parsed;
}

function boundedRows(count: number, format: (i: number) => string, requiredIndex?: number) {
	if (requiredIndex === undefined) {
		const out: string[] = [];
		for (let i = 0, l = 0, b = 0; i < count; i++) {
			const r = format(i), nl = l + countLines(r) + (out.length ? 1 : 0), nb = b + Buffer.byteLength(r, "utf8") + (out.length ? 2 : 0);
			if (nl > DEFAULT_MAX_LINES || nb > DEFAULT_MAX_BYTES) break;
			l = nl; b = nb; out.push(r);
		}
		if (!out.length && count) throw new Error("Entry metadata exceeds the output limit.");
		return { text: out.join("\n\n"), start: 0, shown: out.length };
	}
	const rows = Array.from({ length: count }, (_, i) => format(i)), rL = rows.map(countLines), rB = rows.map(r => Buffer.byteLength(r, "utf8"));
	let start = 0, end = rows.length, l = Math.max(0, end - 1), b = 2 * Math.max(0, end - 1);
	for (let i = 0; i < end; i++) { l += rL[i]!; b += rB[i]!; }
	while (end > start && (l > DEFAULT_MAX_LINES || b > DEFAULT_MAX_BYTES)) {
		if (end - 1 <= requiredIndex) { l -= rL[start]! + (end - start > 1 ? 1 : 0); b -= rB[start]! + (end - start > 1 ? 2 : 0); start++; }
		else { end--; l -= rL[end]! + (end - start > 0 ? 1 : 0); b -= rB[end]! + (end - start > 0 ? 2 : 0); }
	}
	if (end === start && count) throw new Error("Entry metadata exceeds the output limit.");
	return { text: rows.slice(start, end).join("\n\n"), start, shown: end - start };
}

function neighbors(entries: any[], target: any, leafId: string | undefined, around: number, signal?: AbortSignal): any[] {
	const byId = new Map<string, any>(), children = new Map<string, any[]>();
	for (const e of entries) { aborted(signal); byId.set(e.id, e); if (e.parentId) { const c = children.get(e.parentId); if (c) c.push(e); else children.set(e.parentId, [e]); } }
	const leafPath = new Set<string>();
	for (let cur = byId.get(leafId!); cur && !leafPath.has(cur.id); cur = byId.get(cur.parentId)) leafPath.add(cur.id);
	const eligible = (e: any) => e.type === "message" && (e.message?.role === "user" || (e.message?.role === "assistant" && e.message.stopReason === "stop" && !e.message.content?.some?.((b: any) => b.type === "toolCall") && !!textContent(e.message.content)));
	const before: any[] = [], after: any[] = [], seen = new Set([target.id]);
	for (let cur = byId.get(target.parentId); cur && before.length < around && !seen.has(cur.id); cur = byId.get(cur.parentId)) { aborted(signal); seen.add(cur.id); if (eligible(cur)) before.unshift(cur); }
	for (let cur = target; after.length < around; ) {
		aborted(signal);
		const kids = children.get(cur.id), next = kids?.find(e => leafPath.has(e.id)) ?? kids?.at(-1);
		if (!next || seen.has(next.id)) break;
		seen.add(next.id); cur = next; if (eligible(cur)) after.push(cur);
	}
	return [...before, target, ...after];
}

export async function executeHistory(params: HistoryParams, signal: AbortSignal | undefined, ctx: ExtensionContext, exclusions?: HistoryExclusions) {
	aborted(signal);
	if (params.sessionFile !== undefined) {
		const f = params.sessionFile.replace(/^@/, "");
		params = { ...params, sessionFile: path.resolve(ctx.cwd, f.startsWith("~/") ? path.join(os.homedir(), f.slice(2)) : f) };
	}
	const manager = ctx.sessionManager, currentFile = manager.getSessionFile(), resolvedCurrent = currentFile ? resolved(currentFile) : undefined, currentEntries = manager.getEntries();
	const sessionDirs = () => [...new Set([manager.getSessionDir(), currentFile && path.dirname(currentFile)].filter((d): d is string => !!d).map(resolved))];
	const sameFile = (f?: string) => f === undefined || (!!resolvedCurrent && resolved(f) === resolvedCurrent);

	if (params.action === "search") {
		if (params.entryId !== undefined || params.sessionFile !== undefined || params.around !== undefined) throw new Error("`entryId`, `sessionFile`, and `around` are only valid for view.");
		const start = parseBound(params.start, "start"), end = parseBound(params.end, "end");
		const query = (params.query ?? "").toLowerCase().split("|").map(p => p.trim().split(/\s+/).filter(Boolean)).filter(p => p.length);
		if (params.query?.trim() && !query.length) throw new Error("`query` must contain a search term.");
		if (!query.length && params.kinds === undefined && start === undefined && end === undefined) throw new Error("`query`, `kinds`, `start`, or `end` is required for search.");
		if (start !== undefined && end !== undefined && start > end) throw new Error("`start` must be before or equal to `end`.");
		const kinds = params.kinds ?? ["message", "tool_call", "tool_result"];
		if (!kinds.length || kinds.some(k => !KINDS.includes(k))) throw new Error("`kinds` must contain supported entry kinds.");
		const kindSet = new Set<Kind>(kinds), scope = params.scope ?? "branch";
		if (!SCOPES.includes(scope)) throw new Error("`scope` must be branch, tree, cwd, or all.");
		const offset = integer(params.offset, "offset", 0, 0), limit = integer(params.limit, "limit", 1, 10);
		if (!exclusions) { const b = manager.getBranch(), p = buildSessionProjection(b); exclusions = { entryIds: legacyVisibleEntryIds(b, p), entries: p.entries }; }
		const recordKey = (item: Item) => JSON.stringify([item.kind, item.toolName, item.text]);
		const excludedRecords = new Map<string, Set<string>>();
		for (const { sourceEntry, messages } of exclusions.entries) {
			aborted(signal);
			if (!exclusions.entryIds.has(sourceEntry.id)) continue;
			const keys = new Set<string>();
			for (const message of messages) {
				const eff = sourceEntry.type === "message" ? { ...sourceEntry, message } : sourceEntry.type === "custom_message" && "content" in message ? { ...sourceEntry, content: message.content } : sourceEntry;
				for (const item of items(eff)) keys.add(recordKey(item));
			}
			excludedRecords.set(sourceEntry.id, keys);
		}
		const queryRxs = query.length && query.every(g => g.every(t => t.length <= 2000 && /^[\x00-\x7f]*$/.test(t))) ? query.map(g => g.map(t => new RegExp(escapeRx(t), "i"))) : undefined;
		const matchQuery = (text: string): string | undefined | null => {
			if (!query.length) return undefined;
			if (queryRxs && !text.includes("\u0130") && !text.includes("\u212a")) { for (let g = 0; g < queryRxs.length; g++) if (queryRxs[g]!.every(r => r.test(text))) return query[g]![0]; return null; }
			const lower = text.toLowerCase(), m = query.find(g => g.every(t => lower.includes(t)));
			return m ? m[0] : null;
		};
		const hasDate = start !== undefined || end !== undefined, hasMsg = kindSet.has("message") || kindSet.has("tool_call") || kindSet.has("tool_result") || kindSet.has("compaction");
		const scan = async (entries: any[], file?: string, isCurrent = sameFile(file), scanSignal = signal) => {
			const out: { item: Item; tsMs?: number; term?: string }[] = [];
			for (let i = 0; i < entries.length; i++) {
				if (i > 0 && i % HISTORY_BATCH === 0) await yieldTick();
				aborted(scanSignal);
				const entry = entries[i], t = entry.type;
				if (t === "message" ? !hasMsg : t === "compaction" ? !kindSet.has("compaction") : t === "branch_summary" ? !kindSet.has("branch_summary") : (t === "custom" || t === "custom_message") ? !kindSet.has("custom") : true) continue;
				let tsMs = hasDate ? parseTs(entry.timestamp) : undefined;
				if (hasDate && (tsMs === undefined || (start !== undefined && tsMs < start) || (end !== undefined && tsMs > end))) continue;
				for (const item of items(entry, file, undefined, kindSet)) {
					if (isCurrent && item.kind !== "compaction" && excludedRecords.get(entry.id)?.has(recordKey(item))) continue;
					const term = matchQuery(item.text);
					if (term === null) continue;
					if (!hasDate) tsMs = parseTs(entry.timestamp);
					out.push({ item, tsMs, term }); break;
				}
			}
			return out;
		};
		let matches: { item: Item; tsMs?: number; term?: string }[] = [];
		if (scope === "tree" || scope === "branch") {
			matches = await scan(scope === "branch" ? manager.getBranch() : currentEntries, currentFile, true);
		} else {
			const prefilter = buildPrefilter(query, kindSet), root = path.join(getAgentDir(), "sessions");
			const subdirs = fs.existsSync(root) ? fs.readdirSync(root, { withFileTypes: true }).filter(d => (aborted(signal), d.isDirectory())).map(d => path.join(root, d.name)) : [];
			const fileSet = new Set<string>(resolvedCurrent ? [resolvedCurrent] : []);
			for (const dir of [...subdirs, ...sessionDirs()]) { aborted(signal); if (fs.existsSync(dir)) for (const name of fs.readdirSync(dir)) if (name.endsWith(".jsonl")) fileSet.add(resolved(path.join(dir, name))); }
			const files = [...fileSet];
			const processFile = async (file: string, s?: AbortSignal) => {
				aborted(s);
				if (resolvedCurrent && file === resolvedCurrent) return scan(currentEntries, file, true, s);
				if (scope === "cwd") { const h = await readSessionHeader(file, s); if (!h || (h.hasHeader && h.cwd !== ctx.cwd)) return []; }
				const parsed = await parsedSession(file, s, prefilter, scope === "cwd");
				return parsed && (scope !== "cwd" || parsed.cwd === ctx.cwd) ? scan(parsed.entries, file, false, s) : [];
			};
			const sizes = files.map(f => { try { const st = fs.statSync(f); return st.isFile() ? st.size : -1; } catch { return -1; } });
			for (let i = 0; i < files.length; ) {
				aborted(signal);
				const group: string[] = [];
				for (let bytes = 0; i < files.length && group.length < 16 && (!group.length || (sizes[i]! >= 0 && bytes + sizes[i]! <= 4 * 1024 * 1024)); i++) {
					group.push(files[i]!);
					if (sizes[i]! < 0) { i++; break; }
					bytes += sizes[i]!;
				}
				const ac = new AbortController(), bs = signal ? AbortSignal.any([signal, ac.signal]) : ac.signal;
				const tasks = group.map(f => processFile(f, bs).catch(e => { ac.abort(); throw e; }));
				for (const batch of await Promise.all(tasks)) for (const m of batch) matches.push(m);
			}
		}
		aborted(signal);
		matches.sort((a, b) => (b.tsMs ?? -Infinity) - (a.tsMs ?? -Infinity));
		const seen = new Set<string>(), unique = matches.filter(({ item, tsMs }) => { const k = `${item.entryId}\0${item.kind}\0${tsMs}`; return !seen.has(k) && (seen.add(k), true); });
		const selected = unique.slice(offset, offset + limit), showFile = scope === "cwd" || scope === "all";
		const page = boundedRows(selected.length, i => { const m = selected[i]!; if (m.tsMs !== undefined) m.item.timestamp = new Date(m.tsMs).toISOString(); return row(m.item, m.term, showFile); });
		const next = offset + page.shown, notice = next < unique.length && page.shown ? `\n\n[${unique.length - next} more results. Use offset=${next} to continue.]` : "";
		return makeResult((page.text || "No matching entries.") + notice, { results: selected.slice(0, page.shown).map(({ item: { text, ...metadata } }) => metadata), total: unique.length, offset, limit });
	}
	if (params.action !== "view") throw new Error(`Unknown history action: ${params.action}`);
	if (!params.entryId) throw new Error(params.around !== undefined ? "`around` requires `entryId`." : params.sessionFile !== undefined ? "`sessionFile` requires `entryId`." : "`entryId` is required for view.");
	for (const name of ["query", "kinds", "start", "end", "scope"] as const) if (params[name] !== undefined) throw new Error(`\`${name}\` is only valid for search.`);
	const around = integer(params.around, "around", 0, 0), offset = integer(params.offset, "offset", 1, 1);
	if (around > 20) throw new Error("`around` must not exceed 20.");
	if (params.limit !== undefined) integer(params.limit, "limit", 1, 1);
	let entries = currentEntries, leafId = manager.getLeafId() ?? manager.getBranch().at(-1)?.id;
	if (!sameFile(params.sessionFile)) {
		const file = params.sessionFile!;
		if (![path.join(getAgentDir(), "sessions"), ...sessionDirs()].some(d => isSubpath(resolved(d), resolved(file))) || path.extname(file) !== ".jsonl") throw new Error("`sessionFile` must be within the configured session directories.");
		entries = (await parsedSession(file, signal))?.entries ?? []; leafId = entries.at(-1)?.id;
	}
	const exact = entries.find(e => e.id === params.entryId), candidates = exact ? [exact] : entries.filter(e => e.id?.startsWith(params.entryId!));
	if (candidates.length > 1) throw new Error(`\`entryId\` is ambiguous: ${candidates.slice(0, 20).map(e => e.id).join(", ")}${candidates.length > 20 ? ` (${candidates.length - 20} more)` : ""}`);
	const entry = candidates[0], tsMs = entry ? parseTs(entry.timestamp) : undefined, file = params.sessionFile ?? currentFile;
	const item = entry && items(entry, file, tsMs !== undefined ? new Date(tsMs).toISOString() : undefined)[0];
	if (!item) throw new Error(`No entry ${params.entryId} in ${params.sessionFile ? displayPath(params.sessionFile) : "this Session"}.`);
	if (around) {
		const range = neighbors(entries, entry, leafId, around, signal);
		const records = range.map(c => { const t = parseTs(c.timestamp); return items(c, file, t !== undefined ? new Date(t).toISOString() : undefined)[0]!; });
		const page = boundedRows(records.length, i => row(records[i]!), range.indexOf(entry));
		return makeResult(page.text, { entryId: entry.id, sessionFile: file, around, results: records.slice(page.start, page.start + page.shown).map(({ text, ...metadata }) => metadata), total: records.length, shown: page.shown });
	}
	const body = entry.type === "message" && "content" in entry.message && item.kind !== "compaction" ? textContent(entry.message.content, true) : item.text;
	const lines = body.split("\n");
	if (offset > lines.length) throw new Error(`\`offset\` ${offset} is beyond end of entry (${lines.length} lines total).`);
	const end = Math.min(lines.length, offset - 1 + (params.limit ?? lines.length)), selected = lines.slice(offset - 1, end).join("\n"), truncation = truncateHead(selected);
	aborted(signal);
	if (truncation.firstLineExceedsLimit) {
		const fullOutputPath = path.join(await fs.promises.mkdtemp(path.join(os.tmpdir(), "pi-tape-")), "output.txt");
		await fs.promises.writeFile(fullOutputPath, selected, "utf8");
		const notice = `[Line ${offset} is ${formatSize(Buffer.byteLength(lines[offset - 1]))}, exceeds ${formatSize(truncation.maxBytes)} limit. Full output: ${fullOutputPath} (entry lines ${offset}-${end})]`;
		return makeResult(`${header(item)}\n${notice}${end < lines.length ? `\n\n[Read the full page file before continuing. Use offset=${end + 1} to continue.]` : ""}`, { entryId: entry.id, sessionFile: file, offset, limit: params.limit ?? null, totalLines: lines.length, shownLines: 0, truncation, fullOutputPath });
	}
	const shownLines = truncation.truncated ? truncation.outputLines : end - offset + 1, next = offset + shownLines;
	const notice = next <= lines.length ? `\n\n[Showing lines ${offset}-${next - 1} of ${lines.length}${truncation.truncatedBy === "bytes" ? ` (${formatSize(truncation.maxBytes)} limit)` : ""}. Use offset=${next} to continue.]` : "";
	return makeResult(`${header(item)}\n${truncation.content}${notice}`, { entryId: entry.id, sessionFile: file, offset, limit: params.limit ?? null, totalLines: lines.length, shownLines, ...(truncation.truncated ? { truncation } : {}) });
}
