// Consume code spans and fences before looking for mentions, including unfinished editor input.
const tokens = /```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)|``[^\n]*?(?:``|\n|$)|`[^`\n]*(?:`|\n|$)|(?:^|[\s([{<，。！？；：（、\p{Script=Han}])\$([a-z0-9_-]*)/gu;

function mentions(text: string, completing: boolean): string[] {
  if (/^\s*[/!]/.test(text)) return [];
  const names: string[] = [];
  for (const match of text.matchAll(tokens)) {
    const name = match[1];
    if (name === undefined) continue;
    const end = match.index + match[0].length;
    if (completing) {
      if (end === text.length) names.push(name);
    } else if (name && !/[A-Za-z0-9_/$-]/.test(text[end] ?? "") && !Object.hasOwn(process.env, name)) {
      names.push(name);
    }
  }
  return names;
}

export function completionQuery(lines: string[], line: number, col: number) {
  const last = lines[line].slice(0, col);
  if (!/\$[a-z0-9_-]*$/.test(last)) return;
  return mentions([...lines.slice(0, line), last].join("\n"), true).at(-1);
}

export function selectedSkills(text: string, available: ReadonlyMap<string, unknown>) {
  return [...new Set(mentions(text, false))].filter(name => available.has(name));
}
