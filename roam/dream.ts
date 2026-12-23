// Dream on Roam: when this session is due, its conversations' entries no earlier run reviewed go to a Dream
// conversation of their own (ownerless: in no list), which has only this plugin's extension, so it changes memory with
// the memory tool alone. Pi's Dream lock (`<agent-dir>/tape/dream/lock`) keeps one Dream at a time across Pi and Roam;
// Roam's state, reports, and backups live in `<agent-dir>/tape/dream-roam/`, each session's cursors its own.
import * as fs from "node:fs";
import * as path from "node:path";
import { type Context, reportError } from "@earendil-works/pi-roam/v1";
import { conversationKey, INPUT_ENTRY, saidParts } from "@earendil-works/pi-roam/v1/harness";
import { type ConversationId, type EntryRecord, type Extension, type Harness, LiveDoc, type Models, type RunEnd } from "@earendil-works/pi-roam/v1/worker";
import {
	addDone, changedText, type Cursors, type Done, type DreamItem, type DreamSource, dreamBatch, dreamStore, labeledText, messageBlock,
	messageText, newRunId, outcome, parseDreamSettings, suggestionCount, summaryText,
} from "../core/dream.ts";
import { withMutexSync } from "../core/mutex.ts";
import { DreamConversations, DreamMark, type DreamMarkState } from "./own.ts";
import { DreamNotice } from "./contract.ts";

const HOUR_MS = 3_600_000, RUNS_KEPT = 30, MAX_TURNS = 50;
/** A report: the sections `dream-prompt.ts` asks for, under headings in any language. An answer with none is no report. */
const REPORT = /^## \S/m;
const SUMMARY = /<summary>\n([\s\S]*)\n<\/summary>$/;

type SessionState = { lastAttempt?: string; lastSuccess?: string; firstSince?: string; cursors?: Cursors };
type RoamState = { sessions: Record<string, SessionState> };

/** Dream for one session's worker, its files under `agentDir()`. */
/** The session's main conversation and default model (`SessionSettings`). */
export type SessionChoices = {
	readonly main: ConversationId;
	readonly model: { readonly provider: string; readonly model: string; readonly thinking: string } | null;
	/** The model providers held: each one's id (what `Models` names it), its name ("Claude Code"), and its type. */
	readonly providers: readonly { readonly id: string; readonly name: string; readonly type: string }[];
};
type Choice = { model: { provider: string; modelId: string }; thinkingLevel?: string };
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");

export function roamDream(agentDir: () => string, session: string, sessionOf: (context: Context) => Promise<SessionChoices>) {
	const mainOf = async (context: Context) => (await sessionOf(context)).main;
	const dir = (...p: string[]) => path.join(agentDir(), "tape", "dream-roam", ...p);
	const reportPath = (id: string) => dir(`${id}.md`);
	const lock = dreamStore(() => path.join(agentDir(), "tape", "dream"));
	const reportIds = () => { try { return fs.readdirSync(dir()).filter(n => n.endsWith(".md")).map(n => n.slice(0, -3)).sort(); } catch { return []; } };
	const readOptional = (file: string): string | null => { try { return fs.readFileSync(file, "utf-8"); } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return null; throw e; } };

	const readAll = (): RoamState => {
		try { const raw = JSON.parse(fs.readFileSync(dir("state.json"), "utf-8")); return raw && typeof raw.sessions === "object" && raw.sessions ? raw : { sessions: {} }; }
		catch { return { sessions: {} }; }
	};
	/** This session's state, changed by `change` within a mutex other workers take too. */
	const updateState = (change: (state: SessionState) => SessionState) => withMutexSync(dir("state.json.mutex"), 10_000, 200, () => {
		const all = readAll();
		all.sessions[session] = change(all.sessions[session] ?? {});
		fs.mkdirSync(dir(), { recursive: true });
		const tmp = `${dir("state.json")}.${process.pid}.tmp`;
		fs.writeFileSync(tmp, `${JSON.stringify(all, null, 2)}\n`);
		fs.renameSync(tmp, dir("state.json"));
		return all.sessions[session]!;
	});
	const stateOf = () => readAll().sessions[session] ?? {};

	/** An entry as Dream's input shows it. */
	function written(entry: EntryRecord, summary: number | undefined): string | undefined {
		const m = entry.model?.[0] as any;
		if (entry.kind === "pi.compaction") return entry.id === summary ? summaryText(SUMMARY.exec(messageText(m?.content, ""))?.[1] ?? "") : undefined;
		if (entry.kind === INPUT_ENTRY) {
			const author = (entry.data as { author?: { kind: string } } | undefined)?.author;
			const said = { ...m, content: Array.isArray(m?.content) ? saidParts(m.content, entry) : m?.content };
			return !author || author.kind === "person" ? messageBlock(said) : labeledText(author.kind, messageText(said.content, ""));
		}
		if (entry.kind === "pi.user" || entry.kind === "pi.assistant" || entry.kind === "pi.tool-result") return messageBlock(m);
	}
	const isPersonInput = (entry: EntryRecord) => entry.kind === INPUT_ENTRY && (entry.data as { author?: { kind: string } } | undefined)?.author?.kind === "person";

	/** The session's conversations' unread entries (Dream's own conversations left out), and how many people's inputs. */
	async function unread(durable: Harness, cursors: Cursors, since: number, context: Context) {
		return durable.commit(async (tx) => {
			const own = new Set((await tx.doc(DreamConversations)).ids);
			const sources: DreamSource[] = [];
			let inputs = 0;
			for (let page: any = { next: undefined }, first = true; first || page.next !== undefined; first = false) {
				page = await tx.scanConversations({}, 100, page.next);
				for (const c of page.items) {
					if (own.has(c.id)) continue;
					const key = conversationKey(c.id), cursor = cursors[key] === undefined ? undefined : Number(cursors[key]);
					const entries: EntryRecord[] = [];
					for (let p: any = { next: undefined }, f = true; f || p.next !== undefined; f = false) {
						p = await tx.scanEntries({ conversationId: c.id, order: "ascending", ...(cursor === undefined ? {} : { minEntryId: (cursor + 1) as never }) }, 500, p.next);
						for (const e of p.items) if (cursor !== undefined || ((e.model?.[0] as any)?.timestamp ?? 0) > since) entries.push(e);
					}
					const summary = entries.findLast((e) => e.kind === "pi.compaction")?.id;
					let order = since;
					const items: DreamItem[] = [];
					for (const e of entries) {
						if (isPersonInput(e)) inputs++;
						const at = (e.model?.[0] as any)?.timestamp as number | undefined;
						order = at ?? order;
						const text = written(e, summary);
						if (text) items.push({ id: String(e.id), at, order, text });
					}
					const last = entries.at(-1)?.id;
					sources.push({ key, heading: `## conversation=${key}`, ...(last === undefined ? {} : { last: String(last) }), items });
				}
			}
			return { sources, inputs };
		}, context);
	}

	let lastCheck = Number.NEGATIVE_INFINITY;
	/** Set when a run found no model: the next check skips the hourly throttle once. */
	let retrySoon = false;
	/** The `pi-tape.dream.model` value last reported as matching no single provider. */
	let reported: string | undefined;

	/**
	 * The model a run takes: `pi-tape.dream.model` (`<provider>/<model>`) where exactly one model provider held, by its
	 * id, its type, or its name (`Claude Code` as `claude-code`), offers that model; else the session's default model,
	 * else the main conversation's.
	 */
	async function chooseModel(durable: Harness, setting: string | undefined, models: Models, context: Context): Promise<Choice | undefined> {
		if (setting !== undefined) {
			const at = setting.indexOf("/"), provider = setting.slice(0, at), id = setting.slice(at + 1);
			const { providers } = await sessionOf(context);
			const matches = providers.filter((p) => (p.id === provider || p.type === provider || slug(p.name) === slug(provider)) && models.getModel(p.id, id) !== undefined);
			if (matches.length === 1) { reported = undefined; return { model: { provider: matches[0]!.id, modelId: id } }; }
			if (reported !== setting) {
				reported = setting;
				reportError("memory", new Error(`pi-tape.dream.model "${setting}" matches ${matches.length ? "more than one model provider" : "no model provider"} here; Dream uses the session's model.`));
			}
		}
		const { main, model } = await sessionOf(context);
		if (model) return { model: { provider: model.provider, modelId: model.model }, thinkingLevel: model.thinking };
		const own = (await (await durable.conversation(main, context))!.agent(context));
		return own.model ? { model: { provider: own.model.provider, modelId: own.model.modelId }, thinkingLevel: own.thinkingLevel } : undefined;
	}
	/**
	 * Starts a Dream run when this session is due and holds enough new inputs; what it did. `models` are a hook's: without
	 * them (at the worker's start) the run takes the session's model, or waits for a run's end when `pi-tape.dream.model`
	 * is set; a chosen model they lack starts nothing.
	 */
	async function maybeStart(durable: Harness, ext: Extension, context: Context, models?: Models, now = Date.now()): Promise<string> {
		const { settings, warnings } = parseDreamSettings(agentDir());
		for (const w of warnings) reportError("memory", new Error(w));
		if (!settings.enabled) return "disabled";
		const state = stateOf();
		if (state.lastAttempt && now - Date.parse(state.lastAttempt) < settings.minHours * HOUR_MS) return "not-due";
		let choice: Choice | undefined;
		if (models === undefined) {
			if (settings.model !== undefined) { retrySoon = true; return "no-models"; }
			const { model } = await sessionOf(context);
			choice = model ? { model: { provider: model.provider, modelId: model.model }, thinkingLevel: model.thinking } : undefined;
		} else {
			choice = await chooseModel(durable, settings.model, models, context);
			if (choice !== undefined && models.getModel(choice.model.provider, choice.model.modelId) === undefined) return "no-model";
		}
		// Checked at most hourly, as Pi does; more often when `minHours` is shorter, so a session due sooner is checked then.
		if (!retrySoon && now - lastCheck < Math.min(HOUR_MS, settings.minHours * HOUR_MS)) return "checked-recently";
		retrySoon = false;
		lastCheck = now;
		const since = (!state.cursors && state.lastSuccess) || state.firstSince || new Date(now - settings.minHours * HOUR_MS).toISOString();
		if (state.firstSince !== since) updateState((s) => ({ ...s, firstSince: since }));
		const { sources, inputs } = await unread(durable, state.cursors ?? {}, Date.parse(since), context);
		if (inputs < settings.minMessages) return "too-few-messages";
		const id = newRunId(now, reportIds());
		if (!lock.writeLock(now, id, "acquire")) return "locked";
		const startedAt = new Date(now).toISOString();
		if (!updateState((s) => ({ ...s, lastAttempt: startedAt }))) {
			lock.releaseLock(id);
			throw new Error("memory: the Dream state could not be saved");
		}
		const previous = state.lastAttempt === undefined ? {} : { previousAttempt: state.lastAttempt };
		await startOrFail(durable, ext, id, { since, until: startedAt, startedAt, done: { reports: [], changed: [], suggestions: 0 }, ...previous, ...choice }, async () => sources, context);
		return "started";
	}

	/**
	 * `start` on the sources `sources()` gives; when either throws, run `id` ends failed: its conversation, if made,
	 * marked finished (so recovery leaves it), its report, the lock released, and the notice.
	 */
	async function startOrFail(durable: Harness, ext: Extension, id: string, run: { since: string; until: string; startedAt: string; done: Done; previousAttempt?: string } & Partial<Choice>, sources: () => Promise<DreamSource[]>, context: Context) {
		const made: { cid?: ConversationId } = {};
		try {
			await start(durable, ext, id, run, await sources(), made, context);
		} catch (e) {
			if (made.cid !== undefined) {
				const cid = made.cid;
				await durable.commit(async (tx) => { (await tx.doc(DreamMark, cid)).finished = true; }, context).catch((error) => reportError("memory", error));
			}
			const error = (e instanceof Error ? e.message : String(e)) || "Unknown error";
			try {
				fs.mkdirSync(dir(), { recursive: true });
				fs.writeFileSync(reportPath(id), `Dream failed: ${error}\nNo changes\n`);
			} finally {
				lock.releaseLock(id);
			}
			await notify(durable, addDone(run.done, { reports: [reportPath(id)], changed: [], suggestions: 0 }), error, context);
		}
	}

	/** One batch's run in a new Dream conversation. */
	async function start(durable: Harness, ext: Extension, id: string, run: { since: string; until: string; startedAt: string; done: Done; previousAttempt?: string } & Partial<Choice>, sources: DreamSource[], made: { cid?: ConversationId }, context: Context) {
		const ids = reportIds();
		for (const old of ids.slice(0, Math.max(0, ids.length - (RUNS_KEPT - 1)))) { fs.rmSync(reportPath(old), { force: true }); fs.rmSync(dir(old), { recursive: true, force: true }); }
		const batch = dreamBatch(sources);
		// No model chosen (the session has none): the main conversation's.
		const own = run.model === undefined ? await (await durable.conversation(await mainOf(context), context))!.agent(context) : undefined;
		const model = run.model ?? own?.model, thinkingLevel = run.model === undefined ? own?.thinkingLevel : run.thinkingLevel;
		const conv = await durable.createConversation({
			ownership: { kind: "ownerless" },
			agent: { extensions: [ext], maxTurns: MAX_TURNS, ...(model ? { model } : {}), ...(thinkingLevel ? { thinkingLevel: thinkingLevel as never } : {}) },
			init: async (tx, cid) => {
				const mark = await tx.doc(DreamMark, cid);
				Object.assign(mark, { run: id, ...run, advance: batch.advance, more: batch.more, originals: [], finished: false });
				(await tx.doc(DreamConversations)).ids.push(cid);
			},
		}, context);
		made.cid = conv.id;
		await conv.submit({ type: "input", content: batch.content }, context);
	}

	/** The one-line notice in the main conversation, outside the model's context. */
	async function notify(durable: Harness, done: Done, error: string | undefined, context: Context) {
		const main = await durable.conversation(await mainOf(context), context);
		await main!.submit({ type: "write", entry: { kind: DreamNotice.kind, data: { text: outcome(done, error), failed: error !== undefined } } }, context);
	}

	/** Ends the run of Dream conversation `cid` once: its report, cursors, notice, and the next batch while entries remain. */
	async function finish(durable: Harness, ext: Extension, cid: ConversationId, end: RunEnd | undefined, context: Context) {
		// Claimed in one commit, so a run is finished once.
		const mark = await durable.commit(async (tx) => {
			const doc = await tx.doc(DreamMark, cid);
			if (!doc.run || doc.finished) return undefined;
			doc.finished = true;
			// A draft is a proxy: copied as JSON, as it is stored.
			return JSON.parse(JSON.stringify(doc)) as DreamMarkState;
		}, context);
		if (!mark) return;
		const { run: id } = mark;
		// Its model not available (a model provider not applied yet): no attempt. The session is due again at once, its
		// cursors and memory as they were; the report and backups go, and no notice is left.
		if (end?.kind === "unanswered" && end.reason === "no_model" && mark.done.reports.length === 0) {
			try {
				updateState(({ lastAttempt: _, ...s }) => ({ ...s, ...(mark.previousAttempt === undefined ? {} : { lastAttempt: mark.previousAttempt }) }));
				fs.rmSync(reportPath(id), { force: true });
				fs.rmSync(dir(id), { recursive: true, force: true });
			} finally {
				lock.releaseLock(id);
				retrySoon = true;
			}
			return;
		}
		let handedOff = false, done = mark.done, error: string | undefined;
		try {
			let report = "";
			if (end === undefined) error = "the dream run was interrupted";
			else if (end.kind === "answered") {
				const answer = (await durable.commit((tx) => tx.entry(end.answer), context))?.model?.[0] as any;
				report = messageText(answer?.content, "\n");
				error = answer?.stopReason === "error" || answer?.stopReason === "aborted" ? (answer.errorMessage || `model run ${answer.stopReason}`) : answer?.stopReason !== "stop" || !REPORT.test(report) ? "the run ended without a complete report" : undefined;
			} else error = end.reason === "turn_limit" ? "the run ended turn_limit" : end.detail || "the run ended without an answer";
			const memory = path.join(agentDir(), "tape", "memory"), changed: string[] = [];
			for (const o of mark.originals) {
				const backup = dir(id, o.label), now = readOptional(path.join(memory, o.label));
				if (now === (o.existed ? readOptional(backup) : null)) fs.rmSync(backup, { force: true }); else changed.push(o.label);
			}
			if (!mark.originals.some((o) => o.existed && changed.includes(o.label))) fs.rmSync(dir(id), { recursive: true, force: true });
			const state = error === undefined ? updateState((s) => ({ ...s, cursors: { ...s.cursors, ...mark.advance }, lastSuccess: mark.startedAt })) : undefined;
			if (error === undefined && !state) error = "the Dream state could not be saved";
			fs.mkdirSync(dir(), { recursive: true });
			if (error === undefined) fs.writeFileSync(reportPath(id), report);
			else {
				const before = fs.existsSync(dir(id)) ? `\nMemory before the run: ${dir(id)}` : "";
				fs.writeFileSync(reportPath(id), `Dream failed: ${error}\n${changed.length ? changedText(changed.length) : "No changes"}${before}\n${report && `\n${report}`}`);
			}
			done = addDone(mark.done, { reports: [reportPath(id)], changed, suggestions: error === undefined ? suggestionCount(report) : 0 });
			if (error === undefined && mark.more && state) {
				const now = Date.now(), next = newRunId(now, reportIds());
				if (lock.writeLock(now, next, id)) {
					handedOff = true;
					const sources = async () => (await unread(durable, state.cursors ?? {}, Date.parse(mark.since), context)).sources;
					return await startOrFail(durable, ext, next, { since: mark.since, until: mark.until, startedAt: new Date(now).toISOString(), done, ...(mark.model ? { model: mark.model } : {}), ...(mark.thinkingLevel ? { thinkingLevel: mark.thinkingLevel } : {}) }, sources, context);
				}
			}
		} catch (e) {
			error ??= (e instanceof Error ? e.message : String(e)) || "Unknown error";
		} finally {
			if (!handedOff) lock.releaseLock(id);
		}
		await notify(durable, done, error, context);
	}

	/** How the run of Dream conversation `cid` ended, from what is stored: undefined when it did not end. */
	async function storedEnd(durable: Harness, cid: ConversationId, context: Context): Promise<RunEnd | undefined> {
		const live = await durable.snapshot(LiveDoc, cid, context);
		if (live?.run !== undefined) return undefined;
		const failure = live?.runFailure;
		if (failure) return { kind: "unanswered", reason: failure.reason, ...(failure.detail === undefined ? {} : { detail: failure.detail }), taskId: failure.taskId } as RunEnd;
		const conv = await durable.conversation(cid, context);
		const last = (await conv!.entries({}, 50, undefined, context)).items.find((e) => e.kind === "pi.assistant");
		const message = last?.model?.[0] as { stopReason?: string } | undefined;
		if (last && message?.stopReason === "stop") return { kind: "answered", reason: "answer", first: last.id, answer: last.id, last: last.id } as unknown as RunEnd;
		return undefined;
	}

	/** Dream conversations whose run ended while no worker followed them: ended as they ended, else as interrupted. */
	async function recover(durable: Harness, ext: Extension, context: Context) {
		const ids = (await durable.snapshot(DreamConversations, context))?.ids ?? [];
		for (const cid of ids) {
			const mark = await durable.snapshot(DreamMark, cid as ConversationId, context) as DreamMarkState | undefined;
			if (!mark?.run || mark.finished) continue;
			const live = await durable.snapshot(LiveDoc, cid as ConversationId, context);
			if (live?.run !== undefined) continue;
			await finish(durable, ext, cid as ConversationId, await storedEnd(durable, cid as ConversationId, context), context);
		}
	}

	/** Renews this run's lock while it works: at each request of its conversation. */
	const renew = (run: string) => lock.writeLock(Date.now(), run, run);

	return { maybeStart, finish, recover, renew };
}
