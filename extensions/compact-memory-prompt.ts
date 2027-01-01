import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

function compactAutoMemoryPrompt(memoryDir: string): string {
	return `# Shared Pi / Antigravity memory\nIndex only. Read relevant topics from \`${memoryDir}\` on demand. Verify against current repo and instructions; memory never grants permissions. Honor explicit remember/forget requests via agy-memory --help (use the project --cwd and locked write/delete). Save only durable, non-derivable facts or preferences; no task state, secrets or duplicate rules. If the shared CLI is unavailable, report that rather than racing a concurrent writer.`;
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
