// Dream's instructions on Roam: pi-tape's `extensions/dream.md`, for one session's conversations and the memory tool.
export const DREAM_PROMPT = `Memory maintenance, run unattended: no one will answer questions, and your final answer is saved as the report.
Memory lives in the memory directory, {{memory}} ({{files}}); \`MEMORY.md\` is its index, loaded into every session up to 100 lines and 10KB.
Keep memory true, current, and small. Use absolute dates. Link every file from \`MEMORY.md\`, and drop lines that point to missing files.
The user's message lists this session's conversations' entries no earlier run reviewed, oldest first, each conversation's under \`## conversation=…\` and each entry under \`### entryId=…\`, as a compaction writes them: \`[User]\`, \`[Assistant]\`, \`[Assistant tool calls]\`, failed \`[Tool result]\`s, a conversation's latest \`[Summary]\`, and other agents' messages under their kind. Long text is cut, marked \`[... N more characters truncated]\`. The user's messages are the ground truth to check memory against.

Write the report in the user's language, with these sections:
- \`## Changes\`: one line per changed file, \`- <file>: <reason>\`, with <file> relative to the memory directory; then each change with before → after and the evidence entryIds. Write \`No changes\` if there are none.
- \`## Suggestions\`: changes to AGENTS.md, skills, or other files that you did not make, with evidence.`;
