# 规划 · 执行 · 验收（`dsh-plan-worker-review`）

一个 DSH 插件：让**三级模型各司其职**——方案设计、具体执行、独立验收——并把模型选择放在会话顶部、与「轨迹」「上下文」并列的 **「三级模型」** 标签页里。

- **普通插件，不是模式**：不注册 Agent Preset，不需要切换工作模式，不增加协调者；安装后就是 `plan_worker_review` 工具 + 顶部「三级模型」标签页。
- **后台 job（0.5.0）**：`plan_worker_review` 调用后立即返回 `{ kind: 'started', jobId }`，规划 → 执行 → 验收在宿主 `jobs` 服务中运行（`kind: 'pwr'`），不占用本次 tool call、不受 `run_code` 超时约束。用 `job_output({ job_id, wait: true })` 取最终报告、`job_list` 看进度、`job_kill` 取消。
- **三级模型自由配置**：每一级都可以从当前已配置的 Provider 和模型目录里任选，保存后下一次调用立即生效，无需重启。
- **全局设置，按会话使用**：设置保存在当前 profile 的 `plan-worker-review.settings.json`；所有会话共用这一套三级模型。
- **强制调用（0.2.2）**：当用户以「调用 PLAN · WORK · REVIEW」「调用 plan_worker_review」「调用三级模型/三级代理/三级流水线」等明确指令开头时，模型会收到醒目引导；即使模型想先自己用 `pwsh`、读文件或写脚本开工，宿主 `tools.guard` 也会硬性拒绝，直到它真正发起 `plan_worker_review` 调用。
- **直接强制流水线开关（0.4.0）**：在「三级模型」标签页打开「强制流水线」（`forcePipeline`）后，**每条新的真实用户消息都直接自动走三级流水线**，不用再写任何调用前缀；关闭只释放由直接强制产生的等待状态，不会误清因调用子代理而进入的强制状态。
- **调用子代理时强制流水线开关（0.4.0）**：独立开关「调用子代理时强制流水线」（`forceOnSubagent`，默认 `false`）开启后，普通任务不干预；根代理一旦尝试调用 `subagent`、`subagent_fork` 或 `subagent_*` 委派工具，就由宿主 guard 硬性拦截并进入强制状态，要求改用 `plan_worker_review`。它和直接强制开关独立保存、可同时开启，直接强制优先。同一页面还可设置最大执行-验收轮数与执行前确认计划，并实时显示开关、保存状态和自定义状态。

## 安装

在 DSH 里以本地 bundle 安装（源码目录或打包后的 `.tgz` 均可）：

```powershell
# Agent / 工具：plugin_manager install_bundle，target 指向目录或 tgz
# 例如：target = file:F:/project/dsh-plan-worker-review
# 或：  target = F:/project/dsh-plan-worker-review-0.5.0.tgz
```

安装或更新后重新打开 DSH（或等待插件热重载）。插件要求宿主提供 `@deepseek-ai/dsh-subagent`（`maxDepth >= 1` 即可，三级是一轮内串行三个子代理，不是三层嵌套）。

## 怎么用

1. 在任意会话顶部点击 **「三级模型」**（位于「轨迹」和「上下文」之间）。
2. 在「方案设计 / 具体执行 / 独立验收」三张卡片里分别选择 Provider 与 Model；按需设置「最大执行-验收轮数」「执行前确认计划」。
3. **想省掉触发前缀时**：打开「强制流水线」开关并点击 **保存设置**。此后该 profile 下每条新的真实用户消息都会直接路由到规划 → 执行 → 独立验收，直接输入任务即可，例如「把登录接口的错误处理补完整并跑测试」。
4. **只想在模型试图委派子代理时强制走流水线**：独立打开「调用子代理时强制流水线」并保存。正常任务仍可由根代理直接处理；根代理一旦尝试调用 `subagent`、`subagent_fork` 或任意 `subagent_*`，该调用被硬性拦截，返回文案包含「已启用调用子代理时强制流水线，请改用 plan_worker_review」，本回合之后其它工具也被拦，直到实际调用 `plan_worker_review` 或回合结束。两个开关可以单独开，也可以同时开；同时开启时，「强制流水线」在下一条新的真实用户消息到达时直接生效并优先。保存后，直接强制从下一条新的真实用户消息起生效，子代理触发从下一次委派调用尝试起生效。
5. 也可以两个开关都关闭，继续用显式句首指令；三种触发方式共用同一套三级模型与同一道宿主 guard：

```text
调用 PLAN · WORK · REVIEW 修复 calc.js 的 add() 并跑通 test.js。
```

也可以说「调用 plan_worker_review：…」或「调用三级代理：…」。工具由根代理调用；子代理内的嵌套调用会被拒绝。标签页只负责配置，不触发任务。

### 强制路由规则（0.4.0）

两个开关彼此独立，armed 标记记录 `trigger`：`forcePipeline`（直接强制）、`prefix`（显式前缀）或 `subagent`（委派拦截）。`forcePipeline` 与新增的 `forceOnSubagent` 都是布尔值，默认均为 `false`，分别保存，互不覆盖。

- **直接强制优先（`forcePipeline=true`）**：根代理收到的每条 `source.kind === 'user'` 的新消息都会立即进入 armed，`trigger='forcePipeline'`，不要求任何前缀，也不限任务类型。无论 `forceOnSubagent` 是否开启，都优先直接强制，无需等待一次子代理调用才进入强制状态。系统注入的运行时上下文、goal 自动续跑等非用户消息不会触发。保存开启后从下一条新的真实用户消息起生效。
- **调用子代理时强制（`forceOnSubagent=true`，`forcePipeline=false`）**：正常任务不干预，未 armed 时根代理调用 `read`、`pwsh`、`edit`、`run_code`、`plan_worker_review` 等普通工具都直接放行。只有根代理尝试调用名称严格等于 `subagent` 或以 `subagent_` 开头（含 `subagent_fork` 与全部 `subagent_*`）的原生委派/子代理工具时，guard 才硬性拦截该调用、写入 `trigger='subagent'` 的 armed（`source` 为空），并返回包含连续原句「已启用调用子代理时强制流水线，请改用 plan_worker_review」的宿主拦截说明。此后同一回合的其它普通工具也被拦，直到根代理实际调用 `plan_worker_review` 或 `turn/end` 清除状态。若此时 `forcePipeline` 也开启，则按直接强制口径处理并提示直接强制文案。
- **误拦边界**：未 armed 时，`plan_worker_review`、`read`、`pwsh`、`edit`、`run_code` 以及不以 `subagent_` 开头的近似名称（例如 `subagentx`）都不会被第二开关拦截。非根子代理（`origin='subagent'` 或 `delegationDepth>0`）的工具调用永不经过这道拦截，包括 `plan_worker_review` 内部 planner / worker / reviewer 三个角色；已经 armed 的根代理除外，它们按当前 armed 的 trigger 受对应门禁约束。
- **armed 时仍可调用流水线**：根代理调用 `plan_worker_review` 始终放行并立刻清除该根代理的 armed，三种 trigger 一视同仁；流水线执行完后即可正常读取结果、向用户汇报或继续后续工作。`run_code` 仅在 `arguments.code` 是字符串且包含 `plan_worker_review` 时放行顶层程序，其它顶层调用（含 `subagent` / `subagent_fork` / `subagent_*` 以及未引用流水线的 `run_code`）都会被拦并返回对应口径的明确原因；放行的 `run_code` 内其它不相关嵌套工具调用仍受 guard 约束。
- **显式前缀（`forcePipeline=false` 时仍保留）**：句首动作 `调用/启动/运行/执行/使用/用/走` + `PLAN · WORK · REVIEW`、`plan_worker_review` 或 `tools.plan_worker_review`，或 + `三级模型/三级代理/三级流水线`。疑问句、吐槽句、普通消息与运行时注入不触发。新前缀用户消息会把该根代理的 armed 记为 `trigger='prefix'`；关闭任一开关都不会清除 `prefix`，仍需 `plan_worker_review`、`turn/end` 或下一条重新评估后不满足条件的真实用户消息来释放。
- **事件一致性**：新的真实 `user/message` 会重新评估该根代理：`forcePipeline` 开 → 覆盖为 `forcePipeline` armed；否则命中前缀 → 覆盖为 `prefix` armed；否则若已有 `trigger='subagent'` 且 `forceOnSubagent=true`，非前缀真实用户文本也保留该 armed；其余情况删除。`assistant/message`、`tool/call`、`tool/result` 等非真实用户事件不重新评估、也不会清除 `subagent` 或其它已 armed 状态；`turn/end` 清除该根代理所有 trigger。子代理会话不参与根状态机。
- **关闭、独立保存与恢复默认**：保存 `forcePipeline=false` 只释放 `trigger='forcePipeline'` 的 armed，`trigger='subagent'` 与 `trigger='prefix'` 保持；保存 `forceOnSubagent=false` 只释放 `trigger='subagent'` 的 armed，直接强制与 `prefix` 保持。关闭子代理开关不禁用显式前缀。`reset` 清除个人覆盖后，按插件默认层的 effective 值释放对应的 `forcePipeline` / `subagent` armed，`prefix` 始终保留。两个开关的值分别写入设置文件，重新加载仍生效。关闭第二开关也不会撤销直接强制；关闭直接强制不会误清已由第二开关触发的会话。
- **热重载接续**：插件重载时扫描仍在运行的根会话，读取最后一条真实用户消息；若生效配置开启 `forcePipeline`，按 `trigger='forcePipeline'` 接管，否则若该消息命中显式前缀，按 `trigger='prefix'` 接管，其它情况不写入。armed Map 是运行时内存状态，`subagent` 触发不能仅从事件历史恢复：重载前因拦截委派而 armed、尚未调用流水线的会话，重载后可再次尝试委派触发，或到 `turn/end` 自然结束；不要依赖热重载保留该标记。
- 这是一层工具调用门禁，不改变当前会话的模型，也不拦截普通对话。若任务需要人工确认等情况，由流水线内部既有机制处理。

## 默认三级模型

| 级别 | 角色 | 默认路由 | 职责 |
|---|---|---|---|
| 一级 | `planner` 方案设计 | `a6c / claude-opus-5-5` | 读码、拆步骤、写可机械执行的方案与验收标准，不改文件 |
| 二级 | `worker` 具体执行 | `a6 / deepseek-v4.1-flash-1017` | 按方案修改代码并运行验证；失败时根据验收意见返工 |
| 三级 | `reviewer` 独立验收 | `a6 / kimi-k3.1-pro` | 只读核对真实改动、独立重跑验证命令，给出 pass / fail 与证据 |

这些默认值只是初始值；在标签页保存后，以你选择的三级模型为准。默认路由必须已在 profile 的 LLM provider 列表中存在，否则请先在标签页里换成可用模型或点「恢复默认」。

## 设置存储与优先级

- 页面保存路径：`<profile>/plan-worker-review.settings.json`（默认 profile 目录来自 `DSH_PROFILE_DIR`，否则 `~/.dsh/profiles/<DSH_PROFILE || desktop>`）；可用环境变量 `DSH_PLAN_WORKER_REVIEW_SETTINGS` 指向别的文件。
- 保存内容为与插件默认值的差异（三级 `{provider, model}`，以及 `maxRounds` / `requireApproval` / `forcePipeline` / `forceOnSubagent`）；两个强制开关是两个独立的布尔字段。
- 优先级：**标签页已保存值 > 插件配置层默认值（`cordis.patch.yml` / profile 覆盖）**。删除设置文件或点击「恢复默认」即回到默认值。
- 写入采用临时文件 + 原子重命名；读取到缺失或损坏文件时退回默认值。宿主 RPC 只接受已认证的 owner 浏览器连接，并校验 Provider/Model 为非空字符串。
- 每次调用 `getConfig()` 都会比对设置文件的 mtime/size 指纹；文件被 RPC 保存、手动编辑或外部进程改动后自动重新加载（0.5.0）。

## 工作流程

```text
根代理 plan_worker_review(task)  →  立即返回 { kind: 'started', jobId: 'pwr-…' }
  │   宿主 jobs.start({ kind: 'pwr', owner: parent.id, outputLimitBytes: 16384, run, cancel })
  │   （旧宿主无 jobs 服务时退回同步执行，直接返回 completed 结果）
  ├─ planner（方案）── structured_output: kind / summary / files_to_modify / steps / verify_commands / acceptance_criteria / risks / notes
  │     · 只读预算：首次最多 12 次工具调用，重试减半；硬超时 180s；校验失败重试一次
  │     · kind='reply' → 跳过 worker/reviewer，直接 verdict='pass', rounds=0
  ├─ [可选 requireApproval] 由用户批准计划；服务不可用 / 未回答 → 按未批准处理，verdict='fail'
  └─ 第 N 轮（N = 1..maxRounds）
       ├─ worker（执行）── structured_output: summary / files_changed / verify_results / notes
       └─ reviewer（验收）── structured_output: verdict / summary / issues / checked
              ├─ pass → 结束（checked 为空则强制改判 fail）
              └─ fail → 带问题清单回到 worker（下一轮）
```

- 返回形状有两种：`started`（`{ kind, jobId }`，后台运行）与 `completed`（`verdict` / `rounds` / `plan_summary` / `plan` / `worker_reports` / `reviews` / `final_issues` / `notes`）。后台 job 的最终报告放在 `job_output` 的 `result` 文本里（首行 `verdict=… 轮数=…`）。
- 同一个根代理同时只保留一条在跑：重复调用返回已有 `jobId`。进程内 `activeJobs` 只记录本插件的在跑项；插件热重载后新实例不会自动接管旧 job，需要看 `job_list` 里是否已有 `pwr` job。
- 完成通知：job 结算后宿主唤醒仍在线或空闲的根代理；唤醒消息为 `tool-jobs` 来源，不会重新触发强制流水线。
- 取消：`job_kill({ job_id })` 触发 `AbortController.abort`，子代理 signal 随之中止，结果以 `verdict='error'` 结束，备注写「流水线被取消」。
- 失败分类（`classifyFailure`）：`402 / quota` 不重试、立即 `error`；`stream idle timeout` / `timeout` 仅在 planner、reviewer 重试一次，worker 不自动重放（可能已改了一半文件）；`image budget` 不重试并透传诊断；其它错误不重试。
- 验收证据：reviewer 声称 `pass` 却未给 `checked` 证据时改判 `fail`；reviewer 输出不合法最多重试一次，仍无结构化结论则 `error`。
- 角色职责由各自的提示词约定；由于不注册任何 Agent Preset，子代理沿用调用方当前的工具组合。需要硬隔离工具权限时，应在宿主侧为相应角色另行配置工具策略，本插件不修改全局工具权限，也不替宿主绕过权限。

## 配置项（插件默认层）

| 字段 | 默认值 | 说明 |
|---|---|---|
| `planner.provider` / `.model` | `a6c` / `claude-opus-5-5` | 一级方案设计模型 |
| `worker.provider` / `.model` | `a6` / `deepseek-v4.1-flash-1017` | 二级执行模型 |
| `reviewer.provider` / `.model` | `a6` / `kimi-k3.1-pro` | 三级独立验收模型 |
| `maxRounds` | `2`（1..5） | 执行 ↔ 验收最多轮数；单次调用可用 `max_rounds` 参数覆盖 |
| `requireApproval` | `false` | 计划产出后是否先让用户批准再执行 |
| `forcePipeline` | `false` | 强制流水线（直接强制）：开启后每条新的真实用户消息立即自动走三级流水线，无需调用前缀；优先于子代理触发。保存关闭只释放 `trigger='forcePipeline'` 的 armed |
| `forceOnSubagent` | `false` | 调用子代理时强制流水线：开启后普通任务不干预，仅根代理尝试调用 `subagent` / `subagent_fork` / `subagent_*` 时硬性拦截并提示改用 `plan_worker_review`，同回合后续工具被拦直至实际调用或 `turn/end`；保存关闭只释放 `trigger='subagent'` 的 armed |

日常调模型请用顶部标签页；`cordis.patch.yml` 中的 `config` 仅作为未保存个人覆盖时的默认层。修改默认层后需重载宿主；更改 API Key 或 Provider 列表请用 DSH 的模型设置页面。

## 安装结构

```text
dsh-plan-worker-review/
  package.json          # dsh.bundle.patch + dsh.client（web）
  cordis.patch.yml      # 只插入一个插件实例 plan-worker-review
  index.js              # Host：工具、三段式流水线、设置持久化与 RPC
  client.js             # Web：conversation.view 的「三级模型」标签页
  docs/DETAIL.md        # 设计与实现细节
  locale/*.json, icon.svg
```

## 卸载

在 DSH 插件管理中停用或卸载 `dsh-plan-worker-review`。如需清除个人三级模型设置，同时删除 `<profile>/plan-worker-review.settings.json`。本插件不保留 Agent Preset；卸载后 `pwr-*` 预设不会残留。
