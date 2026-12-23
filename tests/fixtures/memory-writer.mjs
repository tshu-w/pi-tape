// A writer process for memory-lock.test.mjs: appends `count` lines `<name> <i>` to `file` in memory directory `dir`,
// each a read, change, and write within the memory lock, as the memory tool's edit does.
import * as fs from "node:fs";
import * as path from "node:path";
import { createJiti } from "jiti";

const [dir, file, name, count] = process.argv.slice(2);
const { withMemoryLock, writeMemoryFile } = await createJiti(import.meta.url).import("../../core/memory.ts");
for (let i = 0; i < Number(count); i++) {
	await withMemoryLock(dir, async () => {
		let content = "";
		try { content = fs.readFileSync(path.join(dir, file), "utf8"); } catch (e) { if (e.code !== "ENOENT") throw e; }
		// Yields between the read and the write, where an unlocked writer would lose another's update.
		await new Promise((resolve) => setTimeout(resolve, 1));
		await writeMemoryFile(dir, file, `${content}${name} ${i}\n`);
	});
}
