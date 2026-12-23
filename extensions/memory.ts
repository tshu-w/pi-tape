import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import {
	buildSessionProjection, createEditToolDefinition, createReadToolDefinition, createWriteToolDefinition,
	formatSize, getAgentDir, getPackageDir, keyText,
	type BeforeAgentStartEvent, type ContextWithSystemEvent, type ExtensionAPI, type ExtensionContext,
	type SessionEntry, type SessionProjection, type ToolResultEvent, type ToolResultEventResult,
} from "@earendil-works/pi-coding-agent";
import { type Component, Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { isSubpath, stringEnum } from "./history.js";

const ENTRY_TYPE = "tape-memory", MAX_LINES = 100, MAX_BYTES = 10 * 1024, INDEX = "MEMORY.md";
const CUT_NOTICE = "[MEMORY.md is cut at 100 lines/10KB; the rest is not loaded. Move details to other files.]";
const INSTRUCTIONS = "Memory from past sessions: what you learned and should know without searching for it, such as the user's preferences and corrections, lasting facts and decisions, and where things live. It is shared by all sessions, in every project and environment.\nRead a file in the memory directory when its index line matches the task. Update memory when you learn something worth keeping.\nAGENTS.md takes precedence over memory.";
type Snapshot = { boundary: string | null; kind: "base"; section: string; timestamp: number } | { boundary: string | null; kind: "update"; role: "system" | "user"; section: string; timestamp: number };

export const memoryDir = () => path.join(getAgentDir(), "tape", "memory");
// Pi's own path resolution (dist/core/tools/path-utils.js); from 1.11.0 with the spellings `edit` tries in turn.
const pathUtils = createRequire(import.meta.url)(path.join(getPackageDir(), "dist/core/tools/path-utils.js")) as {
	resolveToCwd(filePath: string, cwd: string): string; readCandidates?(filePath: string, cwd: string): { absolutePath: string }[];
};
/** The file `write` takes a path to, as Pi resolves it. */
export const normalizePath = (cwd: string, raw: string) => pathUtils.resolveToCwd(raw, cwd);
/** The file `edit` takes a path to: the first of Pi's spellings that names an entry, else the path as written. */
export function editPath(cwd: string, raw: string) {
	const candidates = pathUtils.readCandidates?.(raw, cwd) ?? [];
	// As Pi's lookup: an entry, or an error other than absence, ends it there.
	return candidates.find(c => { try { fs.lstatSync(c.absolutePath); return true; } catch (e) { return (e as NodeJS.ErrnoException).code !== "ENOENT"; } })?.absolutePath ?? normalizePath(cwd, raw);
}
export function memoryFiles(dir = memoryDir()): string[] {
	try { return (fs.readdirSync(dir, { recursive: true, withFileTypes: true }) as fs.Dirent[]).filter(d => d.isFile()).map(d => path.relative(dir, path.join(d.parentPath, d.name)).split(path.sep).join("/")).sort(); }
	catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return []; throw e; }
}
export function renderToolCall(name: string, args: unknown, theme: { bold(t: string): string; fg(c: "toolTitle" | "text", t: string): string }, resultReady = false, last?: unknown): Text {
	const entries = Object.entries((args ?? {}) as Record<string, unknown>).filter(([, v]) => v !== undefined);
	let text = theme.fg("toolTitle", theme.bold(name)) + theme.fg("text", "(");
	for (let i = 0; i < entries.length; i++) text += (i ? theme.fg("text", ", ") : "") + theme.fg("text", `${entries[i]![0]}=${JSON.stringify(entries[i]![1]) ?? String(entries[i]![1])}`);
	const c = last instanceof Text ? last : new Text("", 0, 0);
	c.setText(text + theme.fg("text", ")") + (resultReady ? "\n" : ""));
	return c;
}
export function renderTextResult(result: { content: { type: string; text?: string }[] }, expanded: boolean, theme: any, context: any, split: (text: string) => { body: string; styledSuffix: string; visible?: string; hidden?: string }): Component {
	const text = result.content.filter(p => p.type === "text").map(p => p.text).join("\n");
	if (context.isError) return new Text(theme.fg("error", text), 0, 0);
	const { body, styledSuffix, visible, hidden } = split(text);
	if (expanded || hidden === undefined) return new Text(theme.fg("toolOutput", body) + styledSuffix, 0, 0);
	return {
		render(width: number) {
			const count = Math.max(hidden.split("\n").length, new Text(hidden, 0, 0).render(width).length);
			const hint = theme.fg("muted", `... (${count} more lines, ${(context as { keyText?: typeof keyText }).keyText?.("app.tools.expand") ?? keyText("app.tools.expand")} to expand)`);
			return new Text(`${theme.fg("toolOutput", visible!)}\n\n${hint}${styledSuffix}`, 0, 0).render(width);
		},
		invalidate() {},
	};
}

const indexPath = () => path.join(memoryDir(), INDEX);
const sizeOf = (s: string) => ({ lines: s ? s.split("\n").length - (s.endsWith("\n") ? 1 : 0) : 0, bytes: Buffer.byteLength(s) });
const usageText = ({ lines, bytes }: { lines: number; bytes: number }) => `${lines}/${MAX_LINES} lines, ${(bytes / 1024).toFixed(1)}KB/10KB`;
const appendNotice = <T extends { type: string; text?: string }>(content: T[], notice: string): T[] => {
	const last = content.findLastIndex(p => p.type === "text");
	return content.map((p, i) => (i === last && p.type === "text" ? { ...p, text: `${p.text}\n\n${notice}` } : p));
};
function readIndex() {
	let content = "";
	try { content = fs.readFileSync(indexPath(), "utf-8"); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
	const { lines, bytes } = sizeOf(content);
	let retained = content;
	if (lines > MAX_LINES || bytes > MAX_BYTES) {
		retained = "";
		for (let i = 0, s = 0, retainedBytes = 0; i < MAX_LINES && s < content.length; i++) {
			const nl = content.indexOf("\n", s), e = nl === -1 ? content.length : nl + 1, line = content.slice(s, e);
			const next = retainedBytes + Buffer.byteLength(line, "utf-8");
			if (next > MAX_BYTES) break;
			retained += line; retainedBytes = next; s = e;
		}
		retained = `${retained}\n${CUT_NOTICE}`;
	}
	return { section: `${INSTRUCTIONS}\n\n<memory path="${INDEX}">\n${retained.trimEnd()}\n</memory>`, lines, bytes };
}
const nearLimit = () => { const m = readIndex(); return m.lines >= MAX_LINES * 0.9 || m.bytes >= MAX_BYTES * 0.9 ? `[${INDEX} is at ${usageText(m)}. Tidy it: move details to other files.]` : undefined; };
function snapshot(entry: SessionEntry): Snapshot | undefined {
	if (entry.type !== "custom" || entry.customType !== ENTRY_TYPE) return undefined;
	const d = entry.data as Record<string, unknown> | undefined;
	if (!d || typeof d !== "object" || (d.boundary !== null && typeof d.boundary !== "string") || typeof d.section !== "string" || typeof d.timestamp !== "number") return undefined;
	return d.kind === "base" || (d.kind === "update" && (d.role === "system" || d.role === "user")) ? d as Snapshot : undefined;
}
const patch = (d: Extract<Snapshot, { kind: "update" }>): ContextWithSystemEvent["messages"][number] =>
	d.role === "user" ? { role: "user", content: d.section, timestamp: d.timestamp } : { role: "system", content: "", sections: { memory: d.section }, timestamp: d.timestamp };

export function createMemory(pi: ExtensionAPI) {
	function state(ctx: ExtensionContext) {
		const branch = ctx.sessionManager.getBranch(), boundary = branch.findLast(e => e.type === "compaction")?.id ?? null;
		const snapshots: Snapshot[] = [];
		let base: Extract<Snapshot, { kind: "base" }> | undefined;
		for (const e of branch) {
			const s = snapshot(e);
			if (s && s.boundary === boundary) { snapshots.push(s); if (!base && s.kind === "base") base = s; }
		}
		if (!base) {
			const init = boundary === null ? branch.find(e => e.type === "message" && e.message.role === "system" && e.message.sections?.memory) : undefined;
			const stored = init?.type === "message" && init.message.role === "system" ? init.message.sections?.memory : undefined;
			// Pi stores a section inside its own tag; the base is the section as given to Pi.
			const section = stored?.startsWith("<memory>\n") && stored.endsWith("\n</memory>") ? stored.slice(9, -10) : stored;
			base = { boundary, kind: "base", section: section ?? readIndex().section, timestamp: Date.now() };
			pi.appendEntry(ENTRY_TYPE, base);
		}
		return { branch, boundary, base, snapshots };
	}
	function appendUpdate(messages: ContextWithSystemEvent["messages"], ctx: ExtensionContext, st = state(ctx)) {
		if (!messages.length) return messages;
		const current = readIndex().section, latest = st.snapshots.findLast(s => s.kind === "update") ?? st.base;
		if (current === latest.section) return messages;
		const role = (ctx.model?.compat as { supportsMidConvoSystemMessages?: boolean } | undefined)?.supportsMidConvoSystemMessages === true ? "system" as const : "user" as const;
		const update: Extract<Snapshot, { kind: "update" }> = { boundary: st.boundary, kind: "update", section: current, role, timestamp: Math.max(Date.now(), latest.timestamp + 1) };
		pi.appendEntry(ENTRY_TYPE, update);
		return [...messages, patch(update)];
	}
	return {
		beforeAgentStart(event: BeforeAgentStartEvent, ctx: ExtensionContext) { event.systemPromptOptions.sections.memory = state(ctx).base.section; },
		replaySuffix(prefix: ContextWithSystemEvent["messages"], suffixEntries: SessionProjection["entries"], ctx: ExtensionContext) {
			const st = state(ctx), result = prefix.slice();
			for (const projected of suffixEntries) {
				const d = snapshot(projected.sourceEntry);
				if (d && d.boundary === st.boundary && d.kind === "update") result.push(patch(d));
				result.push(...projected.messages);
			}
			return appendUpdate(result, ctx, st);
		},
		context(messages: ContextWithSystemEvent["messages"], ctx: ExtensionContext) {
			if (!messages.length) return messages;
			const st = state(ctx), { branch, boundary, base, snapshots } = st, result = messages.slice();
			if (result[0]?.role === "system") result[0] = { ...result[0], sections: { ...result[0].sections, memory: base.section } };
			if (!snapshots.some(s => s.kind === "update")) return appendUpdate(result, ctx, st);
			const insertions: Array<{ at: number; message: ContextWithSystemEvent["messages"][number] }> = [], encodedCache = new Array<string | undefined>(messages.length);
			let cursor = 1;
			for (const projected of buildSessionProjection(branch).entries) {
				const d = snapshot(projected.sourceEntry);
				if (d && d.boundary === boundary && d.kind === "update") insertions.push({ at: cursor, message: patch(d) });
				for (const message of projected.messages) {
					let encoded: string | undefined;
					const ts = (message as { timestamp?: unknown }).timestamp;
					for (let i = cursor; i < messages.length; i++) {
						const c = messages[i]!;
						if (c === message) { cursor = i + 1; break; }
						const cts = (c as { timestamp?: unknown }).timestamp;
						if (c.role !== message.role || (cts !== ts && !(Number.isNaN(cts) && Number.isNaN(ts)))) continue;
						encoded ??= JSON.stringify(message);
						if ((encodedCache[i] ??= JSON.stringify(c)) !== encoded) continue;
						cursor = i + 1; break;
					}
				}
			}
			for (let i = insertions.length - 1; i >= 0; i--) result.splice(insertions[i]!.at, 0, insertions[i]!.message);
			return appendUpdate(result, ctx, st);
		},
		toolResult(event: ToolResultEvent, ctx: ExtensionContext): ToolResultEventResult | undefined {
			if (event.isError || (event.toolName !== "write" && event.toolName !== "edit") || typeof event.input?.path !== "string") return;
			try { if (fs.realpathSync((event.toolName === "edit" ? editPath : normalizePath)(ctx.cwd, event.input.path)) !== fs.realpathSync(indexPath())) return; } catch { return; }
			const notice = nearLimit();
			return notice ? { content: appendNotice(event.content, notice) } : undefined;
		},
	};
}

function guard(file: string): { full: string; rel: string } {
	const outside = () => new Error("`path` must be a file in the memory directory.");
	const root = memoryDir(), full = path.resolve(root, file);
	if (!isSubpath(root, full)) throw outside();
	const rel = path.relative(root, full);
	for (let at = root, parts = rel.split(path.sep), i = 0; i < parts.length; i++) {
		at = path.join(at, parts[i]!);
		try { if (fs.lstatSync(at).isSymbolicLink()) throw new Error(`\`path\` must not go through a symbolic link: ${path.relative(root, at).split(path.sep).join("/")}`); }
		catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") break; throw e; }
	}
	if (fs.existsSync(root)) {
		const realRoot = fs.realpathSync(root);
		for (let cur = full; ; cur = path.dirname(cur)) {
			try { const real = fs.realpathSync(cur); if (real !== realRoot && !real.startsWith(realRoot + path.sep)) throw outside(); break; }
			catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") continue; throw e; }
		}
	}
	return { full, rel: rel.split(path.sep).join("/") };
}

const isIndex = (file: string) => guard(file).rel.toLowerCase() === INDEX.toLowerCase();
async function writeMemoryFile(file: string, content: string) {
	const m = sizeOf(content);
	if (isIndex(file) && (m.lines > MAX_LINES || m.bytes > MAX_BYTES)) throw new Error(`${INDEX} would be ${usageText(m)}. Keep it within the limit: move details to other files.`);
	await fs.promises.mkdir(path.dirname(guard(file).full), { recursive: true });
	await fs.promises.writeFile(guard(file).full, content);
}
const memoryOps = {
	read: { readFile: (f: string) => fs.promises.readFile(guard(f).full), access: (f: string) => fs.promises.access(guard(f).full, fs.constants.R_OK) },
	write: { writeFile: writeMemoryFile, mkdir: async () => {} },
	edit: { readFile: (f: string) => fs.promises.readFile(guard(f).full), access: (f: string) => fs.promises.access(guard(f).full, fs.constants.R_OK | fs.constants.W_OK), writeFile: writeMemoryFile },
};

export function registerMemoryTool(pi: ExtensionAPI) {
	const [read, write, edit] = [createReadToolDefinition("/"), createWriteToolDefinition("/"), createEditToolDefinition("/")];
	const prop = (tool: { parameters: unknown }, name: string) => (tool.parameters as { properties: Record<string, any> }).properties[name];
	const parameters = Type.Object({
		action: stringEnum(["list", "read", "write", "edit"] as const, { description: "Action to perform" }),
		path: Type.Optional(Type.String({ description: "Path to the file for read, write, and edit, relative to the memory directory" })),
		offset: Type.Optional(prop(read, "offset")), limit: Type.Optional(prop(read, "limit")),
		content: Type.Optional(prop(write, "content")), edits: Type.Optional(prop(edit, "edits")),
	});
	const FOR = { path: "read, write, and edit", offset: "read", limit: "read", content: "write", edits: "edit" } as const;
	const REQUIRED = { list: [], read: ["path"], write: ["path", "content"], edit: ["path", "edits"] } as const;

	pi.registerTool({
		name: "memory", label: "Memory", constrainedSampling: { type: "json_schema", strict: "prefer" },
		description: "Read and update memory files. `list` lists them; `read` reads one; `write` creates or overwrites one; `edit` replaces exact text in one.",
		promptSnippet: "Read and update memory files", parameters,
		prepareArguments: (args: unknown) => { const { action, ...rest } = args as { action?: unknown }; return (action === "edit" ? { action, ...(edit.prepareArguments!(rest) as object) } : args) as never; },
		renderCall: (args, theme, context) => renderToolCall("memory", args, theme, !context.isPartial, context.lastComponent),
		renderResult: (result, { expanded }, theme, context) => renderTextResult(result, expanded, theme, context, text => {
			const action = (context.args as { action?: string } | undefined)?.action;
			if (action !== "list" && action !== "read") return { body: text, styledSuffix: "" };
			const body = text.replace(/\n\n\[[^\n]*\]$/, ""), suffix = text.slice(body.length), lines = body.replace(/\n$/, "").split("\n");
			const limit = action === "list" ? 5 : 15, truncated = Boolean((result.details as { truncation?: { truncated?: boolean } } | undefined)?.truncation?.truncated);
			return { body, styledSuffix: suffix && theme.fg(truncated ? "warning" : "dim", suffix), ...(lines.length > limit && { visible: lines.slice(0, limit).join("\n"), hidden: lines.slice(limit).join("\n") }) };
		}),
		async execute(id, params, signal, onUpdate, ctx) {
			const { action, ...args } = params;
			for (const [name, value] of Object.entries(args) as [keyof typeof FOR, unknown][]) if (value !== undefined && !FOR[name].includes(action)) throw new Error(`\`${name}\` is only valid for ${FOR[name]}.`);
			for (const name of REQUIRED[action]) if (args[name] === undefined) throw new Error(`\`${name}\` is required for ${action}.`);
			if (action === "list") {
				const rows = memoryFiles().map(file => {
					const full = path.join(memoryDir(), file), { lines, bytes } = sizeOf(fs.readFileSync(full, "utf8"));
					return `${file}  ${lines} lines  ${formatSize(bytes)}  ${fs.statSync(full).mtime.toISOString().slice(0, 16).replace("T", " ")}`;
				});
				return { content: [{ type: "text" as const, text: rows.length ? rows.join("\n") : "No memory files." }], details: undefined };
			}
			const cwd = memoryDir();
			const tool = action === "read" ? createReadToolDefinition(cwd, { operations: memoryOps.read }) : action === "write" ? createWriteToolDefinition(cwd, { operations: memoryOps.write }) : createEditToolDefinition(cwd, { operations: memoryOps.edit });
			const result = await tool.execute(id, args as never, signal, onUpdate, { ...ctx, cwd }) as { content: { type: string; text?: string }[]; details?: any };
			if (action === "read") {
				const line = Math.max((args as { offset?: number }).offset ?? 1, 1);
				const more = (result.details?.truncation?.totalLines ?? 0) > 1 ? ` Use offset=${line + 1} to continue.` : "";
				result.content = result.content.map(p => (p.type === "text" ? { ...p, text: p.text!.replace(/ Use bash: sed [^\]]*\]$/, `${more}]`) } : p));
			}
			const notice = action !== "read" && isIndex(args.path!) ? nearLimit() : undefined;
			if (notice) result.content = appendNotice(result.content, notice);
			return result as never;
		},
	});
}
