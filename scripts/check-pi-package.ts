// Exercise the pinned npm Pi host, not the developer's Pi installation or profile.
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import manifest from "../package.json" with { type: "json" };

const root = resolve(import.meta.dir, "..");
const { extensions, skills } = manifest.pi;
const compaction = resolve(root, "extensions/compaction/index.ts");
if (extensions.filter(path => resolve(root, path) === compaction).length !== 1) {
  throw new Error("Register built-in compaction exactly once");
}
if ("pi-self-compact" in manifest.dependencies || extensions.some(path => path.includes("pi-self-compact/"))) {
  throw new Error("Do not load standalone compaction alongside Pi Kit");
}
for (const path of [...extensions, ...skills]) {
  if (!existsSync(resolve(root, path))) throw new Error(`Missing Pi resource: ${path}`);
}

const home = mkdtempSync(join(tmpdir(), "pi-package-check-"));
try {
  const result = spawnSync(join(root, "node_modules/.bin/pi"), [
    "--offline", "--no-session", "--mode", "rpc", "-e", root,
  ], {
    cwd: home,
    env: { PATH: process.env.PATH, HOME: home, TMPDIR: home, PI_CODING_AGENT_DIR: join(home, "agent"), PI_OFFLINE: "1" },
    input: '{"id":"check","type":"get_commands"}\n',
    encoding: "utf8",
    timeout: 90_000,
  });
  if (result.error) throw result.error;
  if (result.status !== 0 || /Failed to load|ERR_MODULE_NOT_FOUND|Error loading/.test(result.stderr)) {
    throw new Error(`Pi startup failed (${result.status}): ${result.stderr}`);
  }
  const events = result.stdout.trim().split("\n").map(line => JSON.parse(line));
  const replies = events.filter(event => event.id === "check");
  if (events.some(event => event.type === "extension_error") || replies.length !== 1 || !replies[0].success) {
    throw new Error("Pi RPC extension or command discovery failure");
  }
  const commands: { name: string }[] = replies[0].data.commands;
  const expected = ["subagents", "memory", "effort", "websearch", "zentui", "audio", "codemode-view"];
  for (const name of expected) {
    if (commands.filter(command => command.name === name).length !== 1) {
      throw new Error(`Missing or duplicate command: /${name}`);
    }
  }
  console.log(`Pi resources and commands verified: ${expected.join(", ")}`);
} finally {
  rmSync(home, { recursive: true, force: true });
}
