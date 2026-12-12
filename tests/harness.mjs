import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { interopDefault: true });

export const EMPTY_EXCLUSIONS = Object.freeze({ entryIds: new Set(), entries: Object.freeze([]) });
export const plainTheme = { bold: (text) => text, fg: (_color, text) => text };

export function makeAgentDir() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-tape-test-"));
	process.env.PI_CODING_AGENT_DIR = dir;
	return dir;
}

export const loadExtension = (name) => jiti.import(`../extensions/${name}.ts`);

export async function loadTape(settings = {}, overrides = {}) {
	const factory = (await loadExtension("index")).default;
	const tools = {};
	const handlers = {};
	const appended = [];
	const entryRenderers = {};
	factory({
		registerTool: (tool) => { tools[tool.name] = tool; },
		on: (event, handler) => { handlers[event] = handler; },
		getThinkingLevel: () => "off",
		getSettings: () => settings,
		registerEntryRenderer: (customType, renderer) => { entryRenderers[customType] = renderer; },
		appendEntry: (customType, data) => { appended.push({ customType, data }); },
		...overrides,
	});
	return { tools, handlers, appended, entryRenderers };
}

export async function loadLegacyHandler() {
	const { legacyContext } = await loadExtension("legacy");
	return {
		context_with_system(event, ctx) {
			const messages = legacyContext(event.messages, ctx.sessionManager.getBranch());
			return messages === event.messages ? undefined : { messages };
		},
	};
}

export function makeCtx({ cwd, sessionFile, sessionDir = sessionFile ? path.dirname(sessionFile) : undefined, sessionId = sessionFile ?? "ephemeral-session", branch = [], entries = branch }) {
	return {
		cwd,
		sessionManager: {
			getBranch: () => branch,
			getEntries: () => entries,
			getSessionDir: () => sessionDir,
			getSessionId: () => sessionId,
			getSessionFile: () => sessionFile,
			getLeafId: () => undefined,
		},
		getContextUsage: () => ({ tokens: 0, contextWindow: 1000000 }),
	};
}

export const textMessage = (role, text, timestamp = Date.now()) => ({ role, content: [{ type: "text", text }], timestamp });
export const stopReply = (text, extra = {}) => ({ stopReason: "stop", content: [{ type: "text", text }], ...extra });
export const mockStream = (reply) => ({
	streamSimple(model, context, options) {
		const value = typeof reply === "function" ? reply(model, context, options) : reply;
		return {
			result: async () => {
				if (value instanceof Error) throw value;
				return value;
			},
		};
	},
});

export const messageEntry = (id, message, timestamp = "2026-07-16T03:00:00.000Z", parentId = null) => ({ type: "message", id, parentId, timestamp, message });

export function linkBranch(entries) {
	for (let i = 0; i < entries.length; i++) entries[i].parentId = i > 0 ? entries[i - 1].id : null;
	return entries;
}

export function anchorMessage({ name, summary, cwd, createdAt, keepRecentTokens = 20000 }) {
	return {
		role: "toolResult",
		toolName: "tape",
		content: [{ type: "text", text: `Anchor created: ${name}\n${summary}` }],
		timestamp: Date.parse(createdAt),
		details: { tapeAnchor: { version: 1, name, summary, keepRecentTokens, createdAt, source: { cwd } } },
	};
}

export const anchorEntry = ({ id, ...anchor }) => ({ type: "message", id, timestamp: anchor.createdAt, message: anchorMessage(anchor) });

export function appendAnchor(session, name, {
	summary = `Summary of ${name}.`,
	cwd = "/work",
	createdAt = new Date().toISOString(),
	keepRecentTokens = 1,
	toolCallId = `${name}-call`,
	userText,
} = {}) {
	if (userText) session.appendMessage(textMessage("user", userText));
	session.appendMessage({
		role: "assistant",
		content: [{ type: "toolCall", id: toolCallId, name: "tape", arguments: { action: "anchor", name, summary } }],
		timestamp: Date.now(),
		stopReason: "toolUse",
	});
	return session.appendMessage({
		...anchorMessage({ name, summary, cwd, createdAt, keepRecentTokens }),
		toolCallId,
		isError: false,
	});
}

export function writeSession(agentDir, subdir, fileName, cwd, entries) {
	const dir = path.join(agentDir, "sessions", subdir);
	fs.mkdirSync(dir, { recursive: true });
	const file = path.join(dir, fileName);
	fs.writeFileSync(file, [JSON.stringify({ type: "session", cwd }), ...entries.map((e) => JSON.stringify(e))].join("\n"));
	return file;
}
