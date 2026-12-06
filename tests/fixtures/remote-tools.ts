// As pi-exec's tools in a remote environment: read, write, and edit act on another file tree, here a directory that
// stands in for the remote host's root.
import * as path from "node:path";
import { createEditToolDefinition, createReadToolDefinition, createWriteToolDefinition, type ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
	const root = process.env.PI_TAPE_TEST_REMOTE!;
	for (const create of [createReadToolDefinition, createWriteToolDefinition, createEditToolDefinition] as const) {
		const base = create("/");
		pi.registerTool({
			...base,
			execute: (id: string, params: any, signal: any, onUpdate: any, ctx: any) =>
				create("/").execute(id, { ...params, path: path.join(root, path.resolve(ctx.cwd, params.path)) }, signal, onUpdate, ctx),
		} as never);
	}
}
