# 在 Pi 中用 Fleet

## 从当前项目试用

两份源码并排放在 `~/code/{pi-kit,agent-fleet}`，分别安装好锁文件里的依赖。用 Bun 1.5 和 Pi 1.12，从要开发的项目启动：

```bash
TMPDIR="$HOME/code/.tmp" bun ~/code/pi-kit/scripts/pi-vps.ts
```

未设置 `PI_VPS_URL` 时，启动器用临时本地 Agent 和带随机凭据的回环端口，只向这次 Pi 暴露原生操作接口。默认读取 `~/.config/vps-fleet/peers.json`；可用 `VPS_MCP_PEERS_FILE` 指定其他文件，设为空字符串则只使用本机。不会自动探测全网。`local` 指 Hub 所在机器。试用的任务记录和日志保存在 `$TMPDIR/pi-vps-dev`，Pi 退出时临时 Hub 和本地 Agent 也退出。需要跨会话恢复时请使用常驻 Hub 和 Agent。

若已部署新 Hub，给 Pi 进程传入 `PI_VPS_URL`（HTTPS 基址，不含 `/mcp`）和 `PI_VPS_TOKEN`（Bearer 访问令牌，不是管理员口令），就不会启动临时服务。已安装包含这两个扩展的包时直接用 `pi`，不要再通过启动器重复加载。未设置 URL 时包本身不连接任何主机。避免在同一个 Pi 同时注册 Hub 的 MCP `codemode`。

在 Code Mode 执行。名称按自己的节点修改：

```js
const { items } = await tools.vps.exec({targets: ['worker-a', 'worker-b'], argv: ['hostname']})
return items.map(r => [r.target, r.exit_code, r.error ?? r.stdout.trim()])
```

`return await api('vps.exec', 'ops')` 查看签名。`return tools.ops.recipes({})` 列出 Hub 已配置的脚本和构建套件。`tools.ops.check({suite:'verify', key:'verify-042', timeoutSec:10})` 可在一次调用内提交并等待；未完成时用 `tools.ops.collect({key:'verify-042'})` 取回，别换 key 重发。普通宿主命令能用不代表远端已支持 `job.submit` 和 `workspace.*`，需要配套升级 Agent。脚本、套件配置和工作区限制见 Hub 仓库 README。

## 选择派工方式

**直接选厂商**：先调 `tools.vps.providers({target:'local'})`，再按需要用 `tools.vps.models({target,provider})`。以下代码会在两个 provider 各提交一次可能计费的任务；实际 ID 以列表为准。只给已授权的节点和厂商发任务。

```js
return Promise.allSettled(['pi', 'antigravity'].map(provider =>
  tools.vps.agent_start({target:'local', provider, key:`sum-042-${provider}`, prompt:'315 + 88 等于多少？'})
))
```

按 `id` 用 `agent_status`、`agent_result`、`agent_stop`。这种直接调用不注册 Pi 唤醒。Paseo 的 `tools.enabled` 和 `mcp.injectIntoAgents` 必须都明确为 `false`。不会替你开启、关闭或绕过权限。

**由 Pi 后台等待并唤醒**：选择 `general`，按任务的 `model` 选择路由。普通模型仍由 Pi 执行，`antigravity/<id>` 走 Hub 本机的 Antigravity，`vps/<target>/<provider>/<id>` 走指定节点。需要用 pnpm 安装仓库锁定的 pi-subagents 补丁，并连接受信任的 Hub。不必设置额外 Agent 目录。切勿把带有密钥的上下文发给外部服务。

支持后台派工的新版 Fleet Hub 会在 Paseo 默认列表之外创建独立会话和工作区。Antigravity 可写 `antigravity/gemini-helium:xhigh` 或 `vps/<target>/antigravity/gemini-helium:xhigh`；直接调用 `agent_start` 时传 `model:'gemini-helium:xhigh'`。以目标模型的 `thinkingOptions` 为准，省略后缀使用提供方默认档。Hub 会校验实际生效档位，无法确认时不会标为成功。旧 Hub 不识别后缀，先升级 Hub。

`parallel.js` 是 Pi 工作流宿主读取的 JS 函数体。在本仓库中可先调用 `subagent_workflow({file:'./examples/vps/parallel.js', validate:true})`，确认示例模型在当前 Hub 可用、获准后改为 `async:true` 运行两项任务。父会话在线时由原生 `subagent-notify` 唤醒。

托管的 `pi` 启动器仅在已存在 `~/.config/vps-fleet/pi-local` 标记、未配置 URL 和令牌时默认连接本机 `127.0.0.1:8790`。仅在本机运行可信 Hub 时启用；显式设置 `PI_VPS_URL=''` 可禁用。开发启动器仍接受旧名 `vps-mcp-next` 的同级检出目录。

每项任务只发首条 prompt。不会向运行中的工具追加消息、发 steer 或模拟用户。恢复已记录的作业需要原 Hub 地址、数据和路由；`providerJobId` 为 `vps:<Hub 指纹>:<Hub 任务 ID>`。桥接协议不提供远端取消；停止本地等待不代表远端结束。需要取消时向原 Hub 调 `tools.vps.agent_stop({id})` 并确认状态。`blocked` 不是成功，先检查权限、连接和原 ID，不自动重派。
