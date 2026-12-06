// The `memory` tool, as pi-domo's memory plugin has it: memory files read and written on this machine, with Pi's own
// `read`, `write`, and `edit`, so that sessions in every environment, as pi-exec's, share them.
import { type Dirent } from "node:fs";
import * as fs from "node:fs";
import * as path from "node:path";
import {
	createEditToolDefinition, createReadToolDefinition, createWriteToolDefinition, formatSize, keyText,
	type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { type Component, Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { INDEX, MAX_BYTES, MAX_LINES, memoryDir, nearLimit, size, usage } from "./memory.js";
import { renderToolCall } from "./render-call.js";
import { stringEnum } from "./history.js";

const outside = () => new Error("`path` must be a file in the memory directory.");

/** A file in the memory directory; none through a symbolic link, which could lead out. */
function memoryPath(file: string) {
	const root = memoryDir();
	const full = path.resolve(root, file);
	const relative = path.relative(root, full);
	if (!relative || path.isAbsolute(relative) || relative === ".." || relative.startsWith(`..${path.sep}`)) throw outside();
	let at = root;
	for (const part of relative.split(path.sep)) {
		at = path.join(at, part);
		let link: boolean;
		try {
			link = fs.lstatSync(at).isSymbolicLink();
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") break;
			throw error;
		}
		if (link) throw new Error(`\`path\` must not go through a symbolic link: ${path.relative(root, at).split(path.sep).join("/")}`);
	}
	return { full, file: relative.split(path.sep).join("/") };
}

/** Whether a path names the index, in any case, as a case-insensitive file system may. */
const isIndex = (file: string) => memoryPath(file).file.toLowerCase() === INDEX.toLowerCase();

/** A path in the memory directory whose existing part is really in it. */
function guard(file: string) {
	const { full } = memoryPath(file);
	if (!fs.existsSync(memoryDir())) return full;
	const root = fs.realpathSync(memoryDir());
	for (let at = full; ; at = path.dirname(at)) {
		let real: string;
		try {
			real = fs.realpathSync(at);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
			throw error;
		}
		if (real !== root && !real.startsWith(root + path.sep)) throw outside();
		return full;
	}
}

async function writeFile(file: string, content: string) {
	const measured = size(content);
	if (isIndex(file) && (measured.lines > MAX_LINES || measured.bytes > MAX_BYTES)) throw new Error(`${INDEX} would be ${usage(measured)}. Keep it within the limit: move details to other files.`);
	await fs.promises.mkdir(path.dirname(guard(file)), { recursive: true });
	await fs.promises.writeFile(guard(file), content);
}

const operations = {
	read: {
		readFile: (file: string) => fs.promises.readFile(guard(file)),
		access: (file: string) => fs.promises.access(guard(file), fs.constants.R_OK),
	},
	write: { writeFile, mkdir: async () => {} },
	edit: {
		readFile: (file: string) => fs.promises.readFile(guard(file)),
		access: (file: string) => fs.promises.access(guard(file), fs.constants.R_OK | fs.constants.W_OK),
		writeFile,
	},
};

/** The files in the memory directory, by their paths relative to it; not symbolic links, nor what they lead to. */
function memoryFiles(dir = memoryDir()): string[] {
	try {
		return (fs.readdirSync(dir, { recursive: true, withFileTypes: true }) as Dirent[])
			.filter((dirent) => dirent.isFile())
			.map((dirent) => path.relative(dir, path.join(dirent.parentPath, dirent.name)).split(path.sep).join("/"))
			.sort();
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
}

/** One line per memory file: its path, lines, size, and when it changed. */
function listMemory() {
	const rows = memoryFiles().map((file) => {
		const full = path.join(memoryDir(), file);
		const { lines, bytes } = size(fs.readFileSync(full, "utf8"));
		return `${file}  ${lines} lines  ${formatSize(bytes)}  ${fs.statSync(full).mtime.toISOString().slice(0, 16).replace("T", " ")}`;
	});
	return rows.length ? rows.join("\n") : "No memory files.";
}

export function registerMemoryTool(pi: ExtensionAPI) {
	const [read, write, edit] = [createReadToolDefinition("/"), createWriteToolDefinition("/"), createEditToolDefinition("/")];
	const property = (tool: { parameters: unknown }, name: string) => (tool.parameters as { properties: Record<string, any> }).properties[name];
	// Flat, as `tape`'s, so that providers can sample them strictly; what each action takes is checked when it runs.
	const parameters = Type.Object({
		action: stringEnum(["list", "read", "write", "edit"] as const, { description: "Action to perform" }),
		path: Type.Optional(Type.String({ description: "Path to the file for read, write, and edit, relative to the memory directory" })),
		offset: Type.Optional(property(read, "offset")),
		limit: Type.Optional(property(read, "limit")),
		content: Type.Optional(property(write, "content")),
		edits: Type.Optional(property(edit, "edits")),
	});
	/** The actions each parameter besides `action` is for, and those it is required for. */
	const FOR = { path: "read, write, and edit", offset: "read", limit: "read", content: "write", edits: "edit" } as const;
	const REQUIRED = { list: [], read: ["path"], write: ["path", "content"], edit: ["path", "edits"] } as const;

	pi.registerTool({
		name: "memory",
		label: "Memory",
		constrainedSampling: { type: "json_schema", strict: "prefer" },
		description: "Read and update memory files. `list` lists them; `read` reads one; `write` creates or overwrites one; `edit` replaces exact text in one.",
		promptSnippet: "Read and update memory files",
		parameters,
		prepareArguments: (args: unknown) => {
			const { action, ...rest } = args as { action?: unknown };
			return (action === "edit" ? { action, ...(edit.prepareArguments!(rest) as object) } : args) as never;
		},
		renderCall(args, theme, context) {
			return renderToolCall("memory", args, theme, !context.isPartial, context.lastComponent);
		},
		renderResult(result, { expanded }, theme, context): Component {
			const text = result.content.filter((part) => part.type === "text").map((part) => part.text).join("\n");
			if (context.isError) return new Text(theme.fg("error", text), 0, 0);
			const action = (context.args as { action?: string } | undefined)?.action;
			if (action !== "list" && action !== "read") return new Text(theme.fg("toolOutput", text), 0, 0);
			// The files listed, a line each, or the lines read, before the notice Pi's `read` adds.
			const body = text.replace(/\n\n\[[^\n]*\]$/, "");
			const suffix = text.slice(body.length);
			const lines = body.replace(/\n$/, "").split("\n");
			const limit = action === "list" ? 5 : 15;
			const truncated = Boolean((result.details as { truncation?: { truncated?: boolean } } | undefined)?.truncation?.truncated);
			const styledSuffix = suffix && theme.fg(truncated ? "warning" : "dim", suffix);
			if (expanded || lines.length <= limit) return new Text(theme.fg("toolOutput", body) + styledSuffix, 0, 0);
			const [visible, hidden] = [lines.slice(0, limit).join("\n"), lines.slice(limit).join("\n")];
			return {
				render(width: number) {
					const count = Math.max(hidden.split("\n").length, new Text(hidden, 0, 0).render(width).length);
					const hint = theme.fg("muted", `... (${count} more lines, ${(context as { keyText?: typeof keyText }).keyText?.("app.tools.expand") ?? keyText("app.tools.expand")} to expand)`);
					return new Text(`${theme.fg("toolOutput", visible)}\n\n${hint}${styledSuffix}`, 0, 0).render(width);
				},
				invalidate() {},
			};
		},
		async execute(id, params, signal, onUpdate, ctx) {
			const { action, ...args } = params;
			for (const [name, value] of Object.entries(args) as [keyof typeof FOR, unknown][])
				if (value !== undefined && !FOR[name].includes(action)) throw new Error(`\`${name}\` is only valid for ${FOR[name]}.`);
			for (const name of REQUIRED[action]) if (args[name] === undefined) throw new Error(`\`${name}\` is required for ${action}.`);
			if (action === "list") return { content: [{ type: "text" as const, text: listMemory() }], details: undefined };
			const cwd = memoryDir();
			const tool = action === "read" ? createReadToolDefinition(cwd, { operations: operations.read })
				: action === "write" ? createWriteToolDefinition(cwd, { operations: operations.write })
				: createEditToolDefinition(cwd, { operations: operations.edit });
			const result = await tool.execute(id, args as never, signal, onUpdate, { ...ctx, cwd }) as { content: { type: string; text?: string }[]; details?: any };
			// Past a first line too long to read, the next line instead of bash, which may run elsewhere.
			if (action === "read") {
				const line = Math.max((args as { offset?: number }).offset ?? 1, 1);
				const more = (result.details?.truncation?.totalLines ?? 0) > 1 ? ` Use offset=${line + 1} to continue.` : "";
				result.content = result.content.map((part) => part.type === "text" ? { ...part, text: part.text!.replace(/ Use bash: sed [^\]]*\]$/, `${more}]`) } : part);
			}
			// As Pi's notices: after a blank line, in the result's text.
			const notice = action !== "read" && isIndex(args.path!) ? nearLimit() : undefined;
			if (notice) {
				const last = result.content.findLastIndex((part) => part.type === "text");
				result.content = result.content.map((part, i) => i === last ? { ...part, text: `${part.text}\n\n${notice}` } : part);
			}
			return result as never;
		},
	});
}
