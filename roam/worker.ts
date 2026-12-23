// The memory plugin on a session's worker: one always-installed extension with the `memory` tool, the `memory` section
// (MEMORY.md as the context first showed it, so a context keeps one snapshot), the `dream` section in a Dream
// conversation, and Dream's triggers: at the worker's start and at each run's end in another conversation.
import * as os from "node:os";
import * as path from "node:path";
import { type Context, contribute, defineFacet, reportError, until } from "@earendil-works/pi-roam/v1";
import { conversationId } from "@earendil-works/pi-roam/v1/harness";
import { type ConversationId, defineExtension, GenerationTask, hook, section, WorkerRuntime } from "@earendil-works/pi-roam/v1/worker";
import { HarnessPlugins, HeldThings, SessionHarness, SessionSettings } from "@earendil-works/pi-roam/v1/worker/harness";
import { agentDir as piAgentDir } from "../core/agent-dir.ts";
import { memoryFiles, readIndex } from "../core/memory.ts";
import { roamDream } from "./dream.ts";
import { DREAM_PROMPT } from "./dream-prompt.ts";
import { memoryTool } from "./memory-tool.ts";
import { DreamMark, type DreamMarkState } from "./own.ts";
import { memoryPlugin } from "./plugin.ts";

/** Pi's agent directory; Pi Roam's family folder when the worker has no `PI_CODING_AGENT_DIR`. */
const agentDir = () => piAgentDir(path.join(os.homedir(), ".config", "pi"));
const memoryDir = () => path.join(agentDir(), "tape", "memory");
const TAG = /^<memory>\n([\s\S]*)\n<\/memory>$/;

export default defineFacet((host) => {
	contribute(host, memoryPlugin.id("memory"), (self) => {
		const runtime = self.registry(WorkerRuntime);
		const harness = self.registry(SessionHarness);
		const settings = self.registry(SessionSettings);
		const heldThings = self.registry(HeldThings);
		const dream = roamDream(agentDir, runtime.value.session, async (context) => {
			const known = await until(settings, (s) => s?.known === true, context);
			if (known?.known !== true) throw new Error("memory: the session ended");
			// Each held model provider's name and type, as its own state says (`ModelProviderInfo`).
			const providers: { id: string; name: string; type: string }[] = [];
			for (const list of heldThings.value?.things.values() ?? []) {
				for (const held of list) {
					const info = (held.ref as { info?: { value?: { providerName?: unknown; providerType?: unknown } } }).info?.value;
					if (typeof info?.providerType === "string" && typeof info.providerName === "string" && !providers.some((p) => p.id === held.thing))
						providers.push({ id: String(held.thing), name: info.providerName, type: info.providerType });
				}
			}
			return { main: conversationId(known.main), model: known.model, providers };
		});
		let live: Context | undefined;
		let chain: Promise<unknown> = Promise.resolve();
		/** `work` after the work before it, outside the hook that asked for it. */
		const later = (work: (context: Context) => Promise<unknown>) => {
			const context = live;
			if (context === undefined) return;
			// The harness gone (the worker stops): the work has nothing to do.
			chain = chain.then(() => (harness.value === undefined ? undefined : work(context))).catch((error) => reportError("memory", error));
		};
		const durable = () => harness.value!.durable;
		const isDream = async (id: ConversationId, context: Context) =>
			((await durable().snapshot(DreamMark, id, context)) as DreamMarkState | undefined)?.run ? true : false;

		const ext = defineExtension({
			name: memoryPlugin.id("memory"),
			tools: [memoryTool(memoryDir, (run) => path.join(agentDir(), "tape", "dream-roam", run)) as never],
			sections: [
				section("memory", ({ shown }) => {
					const kept = shown.memory === undefined ? undefined : TAG.exec(shown.memory)?.[1];
					return kept ?? readIndex(memoryDir()).section;
				}),
				section("dream", async ({ conversationId: id, read }, context) => {
					const mark = (await read.snapshot(DreamMark, id, context)) as DreamMarkState | undefined;
					if (!mark?.run) return undefined;
					let files: string[] = [];
					try { files = memoryFiles(memoryDir()); } catch {}
					const vals: Record<string, string> = { memory: memoryDir(), files: files.length ? files.join(", ") : "none yet" };
					return DREAM_PROMPT.replace(/\{\{(\w+)\}\}/g, (m, k) => vals[k] ?? m);
				}),
			],
			hooks: [
				hook(GenerationTask, {
					beforeRequest: async (_request, api, context) => {
						const mark = (await api.snapshot(DreamMark, api.conversationId, context)) as DreamMarkState | undefined;
						if (mark?.run && !mark.finished) dream.renew(mark.run);
						return undefined;
					},
					onRunEnd: (end, api) => {
						const id = api.conversationId;
						later(async (context) => {
							if (await isDream(id, context)) return dream.finish(durable(), ext, id, end, context);
							return dream.maybeStart(durable(), ext, context, api.models);
						});
					},
				}),
			],
		});
		self.contribute(HarnessPlugins, [ext]);
		self.onLive(async (context) => {
			live = context;
			const open = await until(harness, (open) => open !== undefined, context);
			// What the agent holds (its model providers among it) is applied only once the harness is ready: a Dream started
			// before would find its model not available yet.
			await open!.ready(context);
			later(async (ctx) => {
				await dream.recover(durable(), ext, ctx);
				return dream.maybeStart(durable(), ext, ctx);
			});
		});
	});
});
