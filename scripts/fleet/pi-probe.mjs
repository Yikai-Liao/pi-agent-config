import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, realpathSync, readFileSync } from "node:fs";
import { join } from "node:path";
const temp = mkdtempSync(join(process.env.TMPDIR, "rpc."));
const env = { ...process.env, PI_OFFLINE: "1" };
const root = process.env.PACKAGE_ROOT;
function verify(cmd, opts, label) {
  const res = spawnSync(cmd, ["--offline", "--no-session", "--mode", "rpc"], {
    cwd: temp,
    env: opts,
    encoding: "utf8",
    timeout: 50000,
    maxBuffer: 4 << 20,
    input: '{"type":"get_state","id":"s"}\n{"type":"get_commands","id":"c"}\n',
  });
  if (
    res.status !== 0 ||
    /Failed to load|ERR_MODULE_NOT_FOUND|Error loading/.test(res.stderr)
  )
    throw Error(label + ": launcher/extension test failed");
  const replies = res.stdout
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  const s = replies.find((r) => r.id === "s" && r.success)?.data;
  const names =
    replies
      .find((r) => r.id === "c" && r.success)
      ?.data?.commands.map((c) => c.name) ?? [];
  const disabled = JSON.parse(
    readFileSync(process.env.HOME + "/.pi/agent/settings.json", "utf8"),
  ).packages.some(
    (p) =>
      p.source === root + "/plugins" &&
      p.extensions?.includes("-extensions/codex-usage.ts"),
  );
  const missing = [
    "subagents",
    "effort",
    "zentui",
    "memory",
    "websearch",
    ...(disabled ? [] : ["codex-usage"]),
    "audio",
    "codemode-view",
  ].filter((k) => names.filter((n) => n === k).length !== 1);
  if (
    names.includes("goal") ||
    missing.length ||
    replies.some((r) => r.type === "extension_error") ||
    !s?.model?.id ||
    !s.model.provider
  )
    throw Error(
      label + ": RPC profile mismatch. Missing/duplicate " + missing.join(","),
    );
  console.log(
    label,
    "RPC",
    names.length,
    "commands, audio OK",
    s.model.provider,
    s.model.id,
    s.thinkingLevel,
  );
}
try {
  verify(root + "/bin/pi", env, "binary");
  const pid = process.env.PASEO_PID;
  if (pid && pid !== "0") {
    const path = readFileSync("/proc/" + pid + "/environ", "utf8")
      .split("\0")
      .find((s) => s.startsWith("PATH="))
      ?.slice(5);
    if (!path) throw Error("Paseo PATH not available");
    const selected = spawnSync("/bin/sh", ["-c", "command -v pi"], {
      encoding: "utf8",
      env: { PATH: path },
    }).stdout.trim();
    if (!selected || realpathSync(selected) !== realpathSync(root + "/bin/pi"))
      throw Error("Paseo resolves wrong pi");
    verify("pi", { ...env, PATH: path }, "Paseo PATH");
  }
} finally {
  rmSync(temp, { recursive: true, force: true });
}
