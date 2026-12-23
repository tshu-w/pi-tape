// The `memory` tool on Roam: Durable's own read, write, and edit, run in an environment that places every path in the
// memory directory and writes each file whole within the memory lock Pi takes too. In a Dream conversation a file's
// content before its first change is kept in the run's backup directory.
import * as fs from "node:fs";
import * as path from "node:path";
import { arr, type Context, described, num, obj, oneOf, opt, str } from "@earendil-works/pi-roam/v1";
import { createCodingTools, type ExecutionEnv, NodeExecutionEnv } from "@earendil-works/pi-roam/v1/worker";
import { defineTool } from "@earendil-works/pi-roam/v1/worker/harness";
import * as core from "../core/memory.ts";
import { type DreamMarkState, DreamMark } from "./own.ts";

/** An environment over `dir` for Durable's file tools: paths kept in it, writes whole within the memory lock. */
function memoryEnv(dir: string, beforeWrite: (full: string) => Promise<void>): ExecutionEnv {
	const base = new NodeExecutionEnv({ cwd: dir });
	return new Proxy(base, {
		get(target, key) {
			if (key === "absolutePath") return async (file: string) => ({ ok: true, value: core.guard(dir, file).full });
			if (key === "writeFile")
				return async (file: string, content: string | Uint8Array) => {
					await beforeWrite(core.guard(dir, file).full);
					await core.writeMemoryFile(dir, file, typeof content === "string" ? content : Buffer.from(content).toString("utf8"));
					return { ok: true, value: undefined };
				};
			const value = Reflect.get(target, key, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	}) as unknown as ExecutionEnv;
}

type Tool = { name: string; parameters: unknown; prepareArguments?: (args: unknown) => unknown; execute: (...a: any[]) => any };

/** The `memory` tool over memory directory `dir()`, its Dream backups in `backups(run)`. */
export function memoryTool(dir: () => string, backups: (run: string) => string) {
	const coding = createCodingTools().tools as unknown as Tool[];
	const [read, write, edit] = ["read", "write", "edit"].map((name) => coding.find((tool) => tool.name === name)!);
	const prop = (tool: Tool, name: string) => (tool.parameters as { properties: Record<string, any> }).properties[name];
	const editItem = prop(edit!, "edits").items.properties;
	const parameters = obj({
		action: described(oneOf(...core.ACTIONS), core.ACTION_DESCRIPTION),
		path: opt(described(str(), core.PATH_DESCRIPTION)),
		offset: opt(described(num(), prop(read!, "offset").description)),
		limit: opt(described(num(), prop(read!, "limit").description)),
		content: opt(described(str(), prop(write!, "content").description)),
		edits: opt(
			described(
				arr(obj({ oldText: described(str(), editItem.oldText.description), newText: described(str(), editItem.newText.description) })),
				prop(edit!, "edits").description,
			),
		),
	});
	return defineTool({
		name: "memory",
		direct: true,
		description: core.TOOL_DESCRIPTION,
		parameters,
		prepareArguments: (args: unknown) => {
			const { action, ...rest } = (args ?? {}) as { action?: unknown };
			return (action === "edit" ? { action, ...(edit!.prepareArguments!(rest) as object) } : args) as never;
		},
		execute: async (params: any, api: any, context: Context) => {
			const { action, ...args } = params as { action: core.Action } & Record<string, any>;
			core.checkArgs(action, args);
			const root = dir();
			if (action === "list") return { output: [{ type: "text" as const, text: core.listText(root) }] };
			const tool = action === "read" ? read! : action === "write" ? write! : edit!;
			const sub = Object.create(api, { env: { value: memoryEnv(root, (full) => backUp(root, full, api, context)) } });
			const run = async () => await tool.execute(args, sub, context);
			const result = await (action === "read" ? run() : core.withMemoryLock(root, run, context.abortSignal));
			const { structuredOutput: _, ...rest } = result as Record<string, any>;
			if (action === "read") {
				const line = Math.max(args.offset ?? 1, 1);
				const more = (rest.details?.truncation?.totalLines ?? 0) > 1 ? ` Use offset=${line + 1} to continue.` : "";
				rest.diagnostics = rest.diagnostics?.map((d: { message: string }) => ({ ...d, message: d.message.replace(/ Use bash: sed .*$/, more) }));
			}
			const notice = action !== "read" && core.isIndex(root, args.path) ? core.nearLimit(root) : undefined;
			if (notice && rest.output) rest.output = core.appendNotice(rest.output, notice);
			return rest;
		},
	});

	/** In a Dream conversation, file `full`'s content before the run first changes it, kept once in its backups. */
	async function backUp(root: string, full: string, api: any, context: Context) {
		const mark = (await api.snapshot(DreamMark, api.conversationId, context)) as DreamMarkState | undefined;
		if (!mark?.run) return;
		const label = core.guard(root, full).rel;
		if (mark.originals.some((o) => o.label === label)) return;
		const existed = fs.existsSync(full);
		if (existed) {
			const copy = path.join(backups(mark.run), label);
			fs.mkdirSync(path.dirname(copy), { recursive: true });
			fs.copyFileSync(full, copy);
		}
		await api.commit(async (tx: any) => {
			const doc = await tx.doc(DreamMark, api.conversationId);
			if (!doc.originals.some((o: { label: string }) => o.label === label)) doc.originals.push({ label, existed });
		}, context);
	}
}
