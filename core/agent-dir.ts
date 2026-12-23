import * as os from "node:os";
import * as path from "node:path";

/**
 * Pi's agent directory as Pi finds it: `PI_CODING_AGENT_DIR` (a leading `~` is the home directory), else `fallback`
 * (Pi's own default is `~/.pi/agent`).
 */
export function agentDir(fallback = path.join(os.homedir(), ".pi", "agent")): string {
	const dir = process.env.PI_CODING_AGENT_DIR;
	if (!dir) return fallback;
	return path.resolve(dir === "~" ? os.homedir() : dir.startsWith("~/") ? path.join(os.homedir(), dir.slice(2)) : dir);
}
