import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

function compactAutoMemoryPrompt(memoryDir: string): string {
	return `# auto memory

Persistent file-based memory lives at \`${memoryDir}\` (already exists; write directly, no mkdir).
Honor explicit remember/forget/ignore requests immediately.

## Types & exclusions
- Save only non-derivable cross-session value:
  - \`user\`: user's role, goals, collaboration preferences, domain background.
  - \`feedback\`: corrections and validated choices (record rule, **Why:**, **How to apply:**).
  - \`project\`: ongoing non-derivable context, deadlines, decisions.
  - \`reference\`: pointers to external trackers/dashboards/docs.
- Never save derivable repo patterns/paths, git history/blame, bug-fix recipes, anything in AGENTS.md, or ephemeral current-task state (use plans/STATE.md for in-session state).

## Two-step save format
1. Write a topic file (<4.0k incl. frontmatter; update/delete rather than duplicate; link related memories with \`[[name]]\`):
\`\`\`markdown
---
name: <short-kebab-slug>
description: <one specific line used for recall>
metadata:
  type: <user|feedback|project|reference>
---
\`\`\`
2. Add a one-line pointer in \`MEMORY.md\` (index only, no frontmatter, <150 chars/line, keep under 200 lines): \`- [Title](file.md) — hook\`.

## Recall & verify
- Check memory when prior context is relevant or requested.
- Memories are point-in-time claims: verify named file paths, symbols, or flags against current files before recommending or acting; update or delete stale entries.
`;
}

export default function compactMemoryPromptExtension(pi: ExtensionAPI) {
	pi.on("before_agent_start", (event) => {
		const sections = event.systemPromptOptions?.sections;
		if (!sections?.auto_memory) return;
		const match = sections.auto_memory.match(/at `([^`\n]+)`/);
		if (!match) return;
		sections.auto_memory = compactAutoMemoryPrompt(match[1]);
	});
}
