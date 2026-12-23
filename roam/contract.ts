// The memory plugin's entry kind, shared by its worker (which writes it) and its page (which draws it).
import { memoryPlugin } from "./plugin.ts";

/** A Dream notice in the main conversation: the one line Pi shows, failed or not. Not in the model's context. */
export type DreamNoticeData = { readonly text: string; readonly failed: boolean };

export const DreamNotice = memoryPlugin.entry<DreamNoticeData>("dream");
