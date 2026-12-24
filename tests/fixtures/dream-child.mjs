// Stands in for the `pi -p` Dream child: Pi's print mode writes an extension's error to stderr, the answer to stdout.
console.error("Extension error (/ext/index.ts): MCP server \"x\" is registered, but no loaded extension connects MCP servers");
process.stdout.write("## Changes\nNo changes\n## Suggestions\n");
