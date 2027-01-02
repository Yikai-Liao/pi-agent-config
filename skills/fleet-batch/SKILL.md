---
name: fleet-batch
description: 用 Pi Kit/Fleet 批量探测、提交已授权的独立长命令并按 key 回收结果；适用于减少工具往返，不用于替代实际媒体验收。
---

# Fleet 批处理

按需 `/skill:fleet-batch`。用现有可信 Hub 和 Pi Kit 的原生 `codemode`；不另起 MCP evaluator、Fleet 服务或轮询器。先核实作用域、节点、命令、工作目录、成本和写入权限；能连接不等于获准执行。需查签名时用 `return await api('ops.gpu','vps.exec','vps.spawn','vps.lookup','vps.wait','vps.summary')`；没有现成连接就说明，不自行配置。Fleet 的 `local` 是 **Hub**，不是当前 Pi 主机。

## 有独立判断的并行切片

先验证最能推翻方案的真实样本，基线、候选、目标同条件对照。能用脚本直接验证的别派模型。独立工作各自分配写入范围、验法和证据位置，主线并行做不重叠的判断，核对原始证据再扩批。已有通知不轮询。需要阶段依赖时改用 `runs.lanes`。Watchdog 需另行配置；模型检查会消耗订阅，优先在有仓库改动的结束边界检查。

- 本目录 `deliver.js` 是可选的 `subagent_workflow` 文件。传绝对路径与 `args: {quota, slices: [{key, role, task}, ...]}`。仅给获准外发的任务用 `routine` / `optimize`（Helium）和 `challenge`（Neon）；Pi 内验证用 `verify`（Sol），复杂集成用 `integrate`（Astra）。平台、档位、目标账户和授权须先核实；不会自动换账户或回退。任务参数与结果可留档，勿含凭据。
- `bun /绝对路径/quota.ts` 按需只读查询，传本批新鲜 JSON 为 `quota`。需可信的本机 `agy usage --json`；GPT 路径需已安装并登录的 Pi、用户 npm 包 `@specode/pi-subscription-usage@2.0.0` 和 Pi Kit 开发依赖。发行版未捆绑 SDK，运行时显式指定 `PI_QUOTA_SDK_ROOT` 为可信的 Pi Kit 开发仓库绝对路径。不安装缺失依赖、不兑换额度。探测只代表当前账号；与 Hub 不一致时不可用于放量。
- 任一有效窗口为空不发该批；缺数据、剩余不足 10% 或周剩余落后于平均进度时同池每批最多一路。只约束该工作流，不是全局限流器。GPT 和 AGY Claude/GPT 是不同池。以实测余量及重置时间决策，不从标价反推订阅。

## 一次 Code Mode：批量探测 / 提交

复制 JS 正文（不含围栏）；只填已获准的目标和命令，空数组不调用。Pi 正在目标 GPU 宿主机时直接用本地 `bash` 的 `nvidia-smi -L`（也可作为本批本地工具），不要为本机 GPU 查询远端。只探测所需的远端节点；`ops.gpu({targets})` 必须显式传目标，本环境未配默认。只有相互独立的操作才能并发：若提交依赖探测结果，就在同一脚本先 `await` 探测、核验各必要节点的结果，再提交。不要并发写同一目录或争用同一资源。

```js
// @options: {"timeout_ms": 35000}
const localGpu = false; // 在目标 GPU 宿主机上且需要探测时改 true，gpu 保持空
const gpu = [], hosts = []; // 填 Fleet 节点 ID；只启用所需探测
const jobs = []; // 填 {target, key, cwd, argv, heavy:true}；heavy 仅用于重任务
const slot = 'fleet:REPLACE-WITH-BATCH-ID'; // 每批唯一；回收复用此值
const refs = jobs.map(({target,key}) => ({target,key}));
if (jobs.length) { text({slot, refs}); store(slot, refs); }
const calls = [
  ...(localGpu ? [['local-gpu', async () => {
    const {exit_code,output,truncated} = await tools.bash({command:'nvidia-smi -L',timeout:5});
    return {exit_code,truncated,message:output.trim().slice(0,300)};
  }]] : []),
  ...(!localGpu && gpu.length ? [['gpu', () => tools.ops.gpu({targets:gpu})]] : []),
  ...(hosts.length ? [['hostname', () => tools.vps.exec({targets:hosts, argv:['hostname']})]] : []),
  ...jobs.map(j => [`${j.target}/${j.key}`, () => tools.vps.spawn(j)]),
];
const results = await Promise.allSettled(calls.map(async ([,run]) => run()));
return results.map((r,i) => [calls[i][0], r.status === 'rejected'
  ? {unknown:String(r.reason)}
  : r.value.items?.map(({target,exit_code,timed_out,truncated,error,stdout,stderr}) =>
      ({target,exit_code,timed_out,truncated,error,message:(exit_code === 0 ? stdout : stderr).trim().slice(0,300)})) ?? r.value]);
```

预先在提交工具输入中写明稳定的 `target/key` 和绝对 `cwd`（目标主机上的路径）；同一节点上每个独立任务用不同 key。工具报错/回复丢失时，**先在原 Hub、原目标查原 key**；`found:false` 或离线不证明没启动。先核清原提交，只有确认可安全重试时才用同 key、完全相同参数；不换 key、不改成无 key 提交。`store` 仅在整个脚本成功后保存，必要时从原工具输入恢复 refs。`spawn` 的回执不代表完成。探测也要逐项检查 `error`、`timed_out`、`exit_code` 及截断，不把整个脚本返回当成全绿。

## 通知后或确需时一次按 key 回收

已有 Pi/工作流完成通知就等通知，**不自己轮询**；收到通知再收证据。裸 `vps.spawn` 不承诺 Pi 唤醒：并行做别的工作，约定下次有用的检查点；无通知时可在该检查点做一次有界等待或快照，不用 `tail -f`、`sleep` 循环，也不要重复发短 wait。`timeoutSec` 单次 ≤24，给整个 Code Mode 留额外传输/摘要时间；`0` 用 lookup 快照。

```js
// @options: {"timeout_ms": 40000}
const refs = load('fleet:REPLACE-WITH-BATCH-ID') ?? []; // 也可填原 [{target,key}]
if (!refs.length) return {outcome:'unknown', detail:'fill original refs'};
const timeoutSec = 0; // 无通知且有理由短等时改为 1–24
return Promise.all(refs.map(async ({target,key}) => {
  const ref = {target,key};
  try {
    const hit = await tools.vps.lookup(ref);
    if (!hit.found || !hit.id) return {...ref, outcome:'unknown', detail:'no receipt'};
    const {id} = hit;
    const w = timeoutSec > 0 && hit.status === 'running'
      ? await tools.vps.wait({target,ids:[id],mode:'all',timeoutSec}) : null;
    const j = w ? w.jobs.find(row => row.id === id) : hit;
    const status = j?.status, exitCode = j?.exitCode;
    const outcome = status === 'succeeded' && exitCode === 0 ? 'succeeded'
      : status === 'cancelled' ? 'cancelled'
      : status === 'failed' && typeof exitCode === 'number' && exitCode !== 0 ? 'failed'
      : status === 'running' ? 'pending' : 'unknown';
    let summary;
    if (outcome === 'failed') {
      try { summary = await tools.vps.summary({target,id,limit:4096}); }
      catch (e) { summary = {error:String(e)}; }
    }
    return {...ref,id,status,exitCode,outcome,waitExpired:w?.waitExpired ?? false,error:j?.error,summary};
  } catch (e) { return {...ref,outcome:'unknown',error:String(e)}; }
}));
```

`waitExpired` 是等待结束，不是任务失败或取消；同一批仍可能有已完成项。`done` 只说明等待条件达成。缺退出记录、断连或摘要缺失要分别报告，不掩盖已有失败证据；需要全文时按 `vps.logs` 的 `nextOffset` 收原始日志，不追实时 tail。

- **已配置套件才用**：已知或由 `tools.ops.recipes({})` 确认套件存在后，`return tools.ops.check({suite:'verify',key:'稳定批次键'})` 取回执；之后 `return tools.ops.collect({key:'稳定批次键',timeoutSec:0})`，看 `ok` 和每项状态/错误，不只看 `done`。无套件用上面的 `spawn/lookup`。已有 Pi 托管 Agent 通知走原通道；若恢复的是直接 `agent_start`，用 `agent_lookup({key})` → `agent_status`/`agent_result({id})`，不是命令的 `lookup`；`blocked` 不是成功，不重派。
- **临时目录**：本机重型命令 `TMPDIR="$HOME/code/.tmp" heavy-build -- <cmd>`，事先确认目录存在且在本地磁盘；不往内存 `/tmp` 或 NAS 写大构建临时文件。Fleet 重命令 `heavy:true` 由目标 Agent 在磁盘 job 目录建私有 `TMPDIR` 并用 `heavy-build`；不要透传 Pi 的本机绝对路径或因配置缺失降级。
- **实际验收照做**：进程退出 0 不是产物验收。用本地 `read` 或已附音频实际听（视频还要看代表帧/必要片段）；图像用本地 `read`，或 `image((await tools.vps.image({target,path})).image)` 实际看。不要把媒体压成摘要/数字替代听看；未取得或未检查实际媒体须标未验收。
