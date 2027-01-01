import { readFileSync } from "node:fs";
import { dirname } from "node:path";
import { stripFrontmatter, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { fuzzyFilter } from "@earendil-works/pi-tui";
import { completionQuery, selectedSkills } from "./skills/mentions.ts";

export default function (pi: ExtensionAPI) {
  function skills() {
    return pi.getCommands().filter(command => command.source === "skill").map(command => ({
      name: command.name.slice("skill:".length),
      description: command.description,
      path: command.sourceInfo.path,
    }));
  }

  pi.on("session_start", (_event, ctx) => {
    ctx.ui.addAutocompleteProvider(current => ({
      triggerCharacters: ["$"],
      async getSuggestions(lines, line, col, options) {
        const prefix = completionQuery(lines, line, col);
        if (prefix !== undefined) {
          const items = fuzzyFilter(skills(), prefix, skill => skill.name).map(skill => ({
            value: `$${skill.name}`,
            label: `$${skill.name}`,
            description: skill.description,
          }));
          if (items.length) return { prefix: `$${prefix}`, items };
        }
        return current.getSuggestions(lines, line, col, options);
      },
      applyCompletion(lines, line, col, item, prefix) {
        if (prefix.startsWith("$") && item.value.startsWith("$")) {
          const next = [...lines];
          const suffix = lines[line].slice(col);
          const insert = item.value + (suffix ? "" : " ");
          next[line] = lines[line].slice(0, col - prefix.length) + insert + suffix;
          return { lines: next, cursorLine: line, cursorCol: col - prefix.length + insert.length };
        }
        return current.applyCompletion(lines, line, col, item, prefix);
      },
      shouldTriggerFileCompletion(lines, line, col) {
        return current.shouldTriggerFileCompletion?.(lines, line, col) ?? true;
      },
    }));
  });

  pi.on("input", (event, ctx) => {
    if (event.source === "extension" || !event.text.includes("$")) return;
    const available = new Map(skills().map(skill => [skill.name, skill]));
    const [first, ...rest] = selectedSkills(event.text, available);
    if (!first) return;

    // Pi expands one leading /skill: command. Mirror its block format for additional skills.
    try {
      const blocks = rest.map(name => {
        const { path } = available.get(name)!;
        const body = stripFrontmatter(readFileSync(path, "utf8")).trim();
        return `<skill name="${name}" location="${path}">\nReferences are relative to ${dirname(path)}.\n\n${body}\n</skill>`;
      });
      const request = [...blocks, event.text].join("\n\n");
      return { action: "transform", text: `/skill:${first} ${request}`, images: event.images };
    } catch (error) {
      ctx.ui.notify(`Skill 加载失败：${error}`, "error");
      return { action: "handled" };
    }
  });
}
