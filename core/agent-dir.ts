import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * `PI_CODING_AGENT_DIR` as Pi's `getAgentDir` reads it (`~` and `~/` expand to the home directory, a `file://` URL is
 * its path, anything else as written), else `fallback`. A build of Pi renamed through `piConfig`, or `--agent-dir`
 * not passed on in the environment, is not seen.
 */
export function agentDir(fallback = path.join(os.homedir(), ".pi", "agent")): string {
	const dir = process.env.PI_CODING_AGENT_DIR;
	if (!dir) return fallback;
	if (dir === "~") return os.homedir();
	if (dir.startsWith("~/")) return path.join(os.homedir(), dir.slice(2));
	if (/^file:\/\//.test(dir)) return fileURLToPath(dir);
	return dir;
}
