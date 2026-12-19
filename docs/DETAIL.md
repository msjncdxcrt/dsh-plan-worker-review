# 设计细节：插件能力，而非模式

`dsh-plan-worker-review` 是标准 DSH bundle。它只做三件事：

1. 注册根代理可调用的工具 `plan_worker_review`；
2. 在 Web GUI 的 `conversation.view` 插槽注册 **「三级模型」** 标签页（与「轨迹」「上下文」并列）；
3. 用只读/只写分工的三级提示词驱动 `planner → worker → reviewer` 受控流水线，并通过标签页保存的三级模型路由每次子代理调用；
4. 对明确的三级流水线调用指令实施工具门禁，防止根代理绕过流水线自己手工作业。

## 为什么没有 Agent Preset / 协调者

- **不占用「模式」选择器**：旧版的 `pwr-planner`、`pwr-worker`、`pwr-reviewer` 预设以及 `twoLevelMode` 协调者已全部删除。安装后不会在模式/预设列表里多出条目，也不需要依赖任何模式开关。
- **直接三段**：`plan_worker_review` 由根代理调用后（0.5.0 起立即返回 `jobId`，三段在宿主后台 job 内依次执行），在同一轮内直接派生方案设计、执行、验收三个子代理；宿主只需 `maxDepth >= 1`，并需要 `jobs` 服务（缺失时退回同步执行）。
- **代价与边界**：不注册 Preset 意味着子代理沿用调用方当前的工具组合。planner/reviewer 的"只读"由角色提示词约定（不修改文件、不调用写工具），不是宿主强制；worker 的实际写入也受调用方权限约束。需要硬隔离时由宿主工具策略提供。

## 标签页（client.js）

- 由 `window.__ModuleLoader__.load({ id: 'dsh-plan-worker-review', factory(require) { ... } })` 打包，依赖 React（宿主提供）。
- `inject: ['slots', 'connection']`；`slots.inject('conversation.view', ...)` 中注册：
  - `name: 'conversation.view'`、`id: 'plan-worker-review'`、`order: 20`、`label: () => '三级模型'`。
- 组件加载时调用 `connection.rpc.call('/api', 'plan-worker-review/state', {}, signal)` 读取设置、默认值与当前 Provider 模型目录。
- 顶部有两张独立开关卡片，均提供 `role="switch"` 的可见开关与「已开启 / 未开启」标签：「强制流水线」绑定 `forcePipeline`（直接强制）；紧随其后的「调用子代理时强制流水线」绑定 `forceOnSubagent`（仅在根代理尝试委派给子代理时触发，默认关闭）。下方三张卡片分别对应 planner / worker / reviewer，每张卡片有「模型来源 Provider」「模型 Model」两个下拉，Provider 改变时自动选中该 Provider 的第一个模型。目录来自宿主 `llm.listProviders()` 与 `llm.listModels(providerId)`。
- 「运行选项」卡片提供「最大执行-验收轮数」（1..5）与「执行前确认计划」复选框，和借鉴 dsh-orchestrator 的状态可见性、交接上限思路一致；它不引入双模型同会话切换或额外运行模式。
- 草稿与脏检查同时跟踪三级角色、`maxRounds`、`requireApproval`、`forcePipeline`、`forceOnSubagent`，任一改变都会进入未保存状态。操作：**重新读取**（丢弃草稿）、**恢复默认**（删除个人设置文件并回到插件默认）、**保存设置**（写文件并生效）。保存成功提示按两个返回值组合生成：直接强制开启时说明每条新用户消息直接自动进入流水线且优先于子代理触发；子代理开关开启时说明会拦截 `subagent` / `subagent_fork` / `subagent_*` 并提示改用 `plan_worker_review`，后续工具被拦直至实际调用或回合结束；都关闭时说明仅下次显式调用使用这组模型、普通消息不自动拦截。页脚说明两个开关独立持久化，直接强制从下一条新的真实用户消息生效，子代理触发从下一次委派尝试起生效。
- 设置是 profile 全局的，不绑定会话；不随会话切换模型而改变。

## Host 设置与 RPC（index.js）

- 设置文件路径：`DSH_PLAN_WORKER_REVIEW_SETTINGS`，否则 `<DSH_PROFILE_DIR || ~/.dsh/profiles/<DSH_PROFILE || desktop>>/plan-worker-review.settings.json`。
- 文件只保存相对默认值的覆盖：三级 `{ provider, model }`（非空、≤200 字符）与可选的 `maxRounds`（1..5）、`requireApproval`、`forcePipeline`、`forceOnSubagent`。`Config`、`DEFAULT_CONFIG`、`normalizeConfig`、`sanitizeOverrides`、`mergeConfig` 都包含 `forceOnSubagent`，默认 `false`；两个开关是两个独立布尔字段，互不覆盖。写入为临时文件 + `renameSync`；损坏/缺失时回退 `{}`。
- 生效配置 `mergeConfig(readBase(), overrides)`：`readBase()` 读取 `ctx.fiber.effectiveConfig`（volatile 配置解包）或 apply 参数。因此 **标签页保存值优先于 `cordis.patch.yml` 默认值**。
- 热读取（0.5.0）：`apply()` 记录设置文件的 `fileStamp`（`mtimeMs:size`）；`getConfig()` 每次先比对指纹，变了就重新 `loadOverrides` 并更新指纹。RPC `save`/`reset` 写入或删除文件后也刷新指纹。因此手动编辑、外部写入同样会在下一次调用生效。
- RPC 端点（均 `POST /api/...`）：
- `plan-worker-review/state`：返回 `{ ok: true, value: { settings, defaults, catalog, customized } }`，`settings` 同时包含两个开关；重新 `apply` 后从设置文件恢复并分别反映。现有 RPC 路径、信封与响应结构不变。
- `plan-worker-review/save`：payload 为 `{ settings: { planner, worker, reviewer, maxRounds?, requireApproval?, forcePipeline?, forceOnSubagent? } }`；未提供的字段沿用 effective base 值，校验后独立落盘并更新内存覆盖。写盘后调用 `releaseInactiveArmed(getConfig())`：保存 `forcePipeline=false` 仅移除 `trigger='forcePipeline'` 的 armed，保留 `trigger='subagent'` 与 `trigger='prefix'`；保存 `forceOnSubagent=false` 仅移除 `trigger='subagent'` 的 armed，保留直接强制与 `prefix`。因此关闭直接强制不会误清子代理触发的会话，关闭子代理开关不会撤销直接强制或许可显式前缀。
- `plan-worker-review/reset`：删除设置文件，个人覆盖清空后同样按默认 effective 值释放对应的自动/子代理 armed；`prefix` 永远不因任一开关或 reset 释放。若默认层本身仍启用某策略，与该生效默认值对应的 armed 保留。
- 连接通过 `ctx.get('connection').fetch.register({ path, methods: ['POST'], requestBody: 'buffered', fetch })` 注册；这些精确路由已由 Host 按 owner 浏览器连接完成鉴权，处理器不再对重建的请求做二次 `admission`（否则会把合法内部请求误判成 HTTP 400）。只接受标准 `client-request` 信封，错误以 `{ ok: false, error: { code, message } }` 返回。

## 工具与路由

`defineTool({ name: 'plan_worker_review', ... })`，输出 schema 为 `oneOf: [started, completed]`（0.5.0）。`execute` 流程：

1. `ctx.subagents.rootOf(parent) === parent`，否则抛出「只允许根代理调用，不允许在子代理内嵌套调用」；清除该根代理的 armed。
2. 读取 `getConfig()`，按需覆盖 `max_rounds`（1..5）。
3. 取 `ctx.get('jobs')`；缺失或无 `jobs.start` 时退回同步 `executePipeline(..., exec.signal, ...)`，返回 `completed` 形状。
4. 同一根代理已有未结束的 `activeJobs` 条目时直接返回 `{ kind: 'started', jobId: existing.jobId }`，不叠跑。
5. `jobs.start({ kind: 'pwr', label: '三级流水线：<任务前 60 字>', owner: parent.id, toolCall?, outputLimitBytes: 16384, run(job) { ... return { cancel, done } } })`，随后 `execute` 立即返回 `{ kind: 'started', jobId }`。
   - `run(job)` 内构造 `onProgress = (line) => job.updateProgress(line)`；`done = executePipeline(ctx, parent, task, maxRounds, controller.signal, liveCfg, { onProgress })`，成功结算 `{ status: 'completed', detail: 'verdict=… 轮数=…', result: renderCompletedText(result) }`，异常结算 `{ status: 'failed', detail }`；`cancel(reason)` 调用 `controller.abort(reason)`（幂等）。
   - 最终报告只写入 job 的 `result`，不重复写 ring。`toolCall` 取 `exec.callId` / `exec.rootCallId`（存在时）。
6. 流水线内部：`startActivation({ provider: 'spawn', label, name, prompt, parent, signal, delivery: 'caller', agentOptions: { provider, model }, maxDepth, outputSchema })` 依次派生 planner（结构化方案）、可选人工批准、worker（结构化改动报告）、reviewer（结构化验收结论）。planner 每次尝试用 `AbortSignal.any([jobSignal, AbortSignal.timeout(180000)])`。
7. reviewer `pass` 必须带非空 `checked` 证据，否则改判 `fail` 并把「验收者未提供任何检查证据」置于 `issues` 首位；`fail` 的问题清单回灌 worker 进行下一轮，最多 `maxRounds` 轮；`kind='reply'` 直接 `pass`、`rounds=0`。

每次调用都实时 `getConfig()`，所以标签页保存后不需要重启或重开宿主。

### 规划阶段的只读预算（0.5.0）

- `plannerPrompt(task, attempt, rejection)` 第 1 条为白名单式只读约束：最多 `PLANNER_MAX_TOOL_CALLS = 12` 次工具调用（`attempt > 1` 时预算减半为 6，即 `Math.max(4, floor(12/2))`），只允许读任务点名的文件/目录以及 `git status --short`、`git diff --stat` 这类概览命令；禁止 `Get-ChildItem -Recurse`、全仓 rg/grep、遍历 `node_modules` 或 `.git`；任务未点名文件时最多看项目根目录一层。
- 这是写进提示词的软约束；硬约束是 180s 超时，超时归为 `timeout`，planner 最多尝试 `PLANNER_ATTEMPTS = 2` 次。

### 任务类型 `kind` 与 `validatePlan`（0.5.0）

- `PLAN_SCHEMA` 可选 `kind: 'change' | 'readonly' | 'reply'`（缺省按 `change`）和 `notes`。
- `validatePlan` 要求 `steps.length > 0`、`summary` 非空；`files_to_modify` 可为空数组（只读类任务）；`verify_commands` 为空时要求 `notes` 非空。不要求 `acceptance_criteria` 非空。
- `kind === 'reply'` 时跳过 worker 与 reviewer，直接返回 `verdict: 'pass'`、`rounds: 0`。

### 失败分类与重试（0.5.0）

`classifyFailure(role, info)` 综合子代理的 `diagnostic` 与输出文本判定：

| 匹配 | 标签 | 是否重试 |
|---|---|---|
| `402` / `insufficient balance` / `quota` | 402/余额不足 | 否，立即 `verdict: 'error'` |
| `stream idle timeout` / `idle timeout` | 模型流空闲超时 | planner、reviewer 各重试一次；worker 不重放 |
| `image budget` / `images exceed` / `exceed … image` | 图片超出路由预算 | 否，透传诊断 |
| `timeout` / `timed out` / `etimedout` | 调用超时 | planner、reviewer 重试一次；worker 不重放 |
| 其它 | `info.stopReason ?? 'error'` | 否 |

- worker 失败后即使可重试也不自动重放（可能已改了一半文件），在 notes 说明并结束。
- reviewer 输出不合法（无 `structured_output`）最多重试一次；仍无结论则 `verdict: 'error'`。
- planner 两次都无法给出合法方案：`verdict: 'error'`、`rounds: 0`，notes 保留原始输出片段。

### 人工批准（`requireApproval`，0.5.0 安全化）

- `askPlanApproval` 通过 `ctx.get('userQuestions')` 向用户展示计划摘要；后台模式下服务不可用、用户未回答或抛异常一律按「未批准」处理：`verdict: 'fail'`、`rounds: 0`，不再自动放行。
- 因为流水线在后台 job 中运行，确认等待发生在 job 内部，不占用工具调用。

### 取消与 job 生命周期

- `job_kill(job_id)` 调用 `cancel` → `controller.abort(reason)` → 当前正在运行的子代理 `signal` 被中止；`executePipeline` 的 catch 将 aborted 归类为 `verdict: 'error'`，备注写「流水线被取消（job_kill 或调用方中止）」。
- 工具调用自身的 `exec.signal` 不传入后台流水线（工具返回后该 signal 与后台任务脱钩）；仅旧宿主同步回退路径使用 `exec.signal`。
- 完成时宿主以 `tool-jobs` 来源的完成通知唤醒根代理；该消息不是 `source.kind === 'user'` 的真实用户消息，`session/event` 不会因此重新进入 `forcePipeline` armed。
- `activeJobs` 为插件进程内 Map；插件热重载后新实例不接管旧 job，用 `job_list` 查看是否已有 `pwr` job。

## 强制调用（index.js）

- **模型引导**：`defineTool` 的 `guidance` 在工具可见时进入系统提示；工具描述也写明两种强制策略、拦截文案、解除条件与直接强制优先。它只负责让模型优先配合，硬约束由下面的 guard 提供。
- **触发识别与状态模型**：armed 记录显式 `trigger`：`forcePipeline`、`prefix`、`subagent`。`forcePipeline=true` 时，每条真实用户消息（`source.kind === 'user'`）立即写入 `trigger='forcePipeline'`，原话存入 `source`，不要求前缀、不限制任务类型；这优先于 `forceOnSubagent`，不必等根代理尝试子代理才进入强制状态。`forcePipeline=false` 时退回 `isPipelineInvocationTrigger(text)`：对文本做 NFKC、小写与标点归一化，只接受句首动作指令（`调用 PLAN · WORK · REVIEW`、`调用 tools.plan_worker_review`、`调用三级代理/三级模型/三级流水线` 等），命中写入 `trigger='prefix'`；疑问句、吐槽句、普通「继续」以及系统提醒不触发。`forceOnSubagent` 不靠文本识别，而由根代理尝试委派时 guard 写入 `trigger='subagent'`，`source=''`。
- **事件状态机**：`session/event` 只处理根代理。`turn/end` 清除该根代理全部 trigger；其它事件只有 `actualUserMessageText(event) !== undefined` 时才重新评估：`forcePipeline` 开 → 覆盖为 `forcePipeline`；否则前缀命中 → 覆盖为 `prefix`（前缀消息可把已有 `subagent` 标记覆盖为 `prefix`，此后关闭子代理开关也不会误删它）；否则若现有 `trigger='subagent'` 且 `forceOnSubagent=true`，保留而不清除；其余删除。`assistant/message`、`tool/call`、`tool/result` 等非真实 `user/message`、非 `turn/end` 事件直接返回，不能清除 `subagent` 或其它 armed。非 `source.kind === 'user'` 的运行时注入与 goal 自动续跑不算真实用户消息；子代理会话不参与。需要注意：若新真实用户消息是普通文本而 `forceOnSubagent=true`，旧的 `subagent` armed 会跨这条消息保留，直到实际调用 `plan_worker_review`、`turn/end`、关闭该开关，或被后续前缀/直接强制重新标记。
- **宿主门禁顺序**：通过 `ctx.tools.guard` 注册；纯判定 `isSubagentDelegationTool(name)` 为 `typeof name === 'string' && (name === 'subagent' || name.startsWith('subagent_'))`，覆盖 `subagent_fork` 与全部 `subagent_*`，不匹配 `subagentx`。回调顺序：
  1. `!agent || !isRootAgent(agent)` 直接放行：`origin='subagent'`、`header.origin='subagent'` 或 `delegationDepth>0` 的非根子代理（含流水线内部 planner/worker/reviewer）永不被拦；
  2. 根代理调用 `plan_worker_review`：先删除其 armed，再放行；
  3. 已有 armed：`run_code` 且 `arguments.code` 是含连续子串 `plan_worker_review` 的字符串时仅放行顶层程序；否则记录 `attempted=execution.name` 并返回与该 trigger 对应的 armedNotice（普通工具、委派工具、未引用流水线的 `run_code` 均被拦）；
  4. 未 armed：读取实时配置，仅当 `forceOnSubagent=true` 且工具名命中 `isSubagentDelegationTool` 时写入 armed（`forcePipeline` 同时开启则 trigger 为 `forcePipeline`，否则 `subagent`；`source=''`，`attempted=execution.name`）并返回 armedNotice。`forcePipeline=true` 时即使没有先收到新用户事件，此刻的提示也采用直接强制口径；
  5. 其余普通工具直接放行；仅开 `forceOnSubagent` 且未 armed 时不拦 `read` / `pwsh` / `edit` / `run_code` / `plan_worker_review`。
- **拦截文案**：统一以「宿主硬性拦截：」开头。`forcePipeline` 沿用 `「强制流水线」已开启，当前回合的每条真实用户消息都必须交由三级流水线处理`；`prefix` 沿用 `用户已明确要求启动三级流水线`；`subagent` 使用 `已启用调用子代理时强制流水线，请改用 plan_worker_review`。非空 `source` 才附「用户原话」括号，空来源不输出空原话；说明包含被拦工具 `attempted`、当前回合须先调用 `plan_worker_review` 以及 PTC 中 `await tools.plan_worker_review({...})` 的指引。
- **解除时机**：实际根代理 `plan_worker_review` 调用在 guard 与工具 `execute` 入口均清除对应根代理的标记；`turn/end` 清除该根代理全部 trigger；关闭对应开关经 save/reset 释放对应非前缀 trigger。流水线执行完后普通工具恢复可用。
- **热重载边界**：armed Map 仅驻内存。重新 `apply` 时扫描仍在 `running` 的根代理，只看最后一条真实用户消息：`forcePipeline` 开则写 `trigger='forcePipeline'`；否则命中前缀写 `trigger='prefix'`；否则不写。`subagent` 触发无法从事件历史恢复，热重载后可重新尝试委派以再次触发，或等待 `turn/end`；两个开关的持久化值本身不受影响。
- **其它边界**：这是对模型工具调用的强制路由，不是消息改写器；本版在 `session/event` 中只处理真实用户消息与 `turn/end`，未额外注册会话销毁处理器。它不能强迫模型在不调用任何工具的情况下也必须走流水线，但 guidance + guard 会拒绝其手工作业的工具调用。`run_code` 顶层放行采用既有源码字符串包含判定，不是代码级隔离，放行后程序内部的其它嵌套调用仍独立受 guard 检查。是否真正完成业务由流水线内部校验与验收决定，执行报错会原样返回给根代理。


## v0.5.0 验收要点

- **静态检查**：`node --check index.js`、`node --check client.js` 退出码 0；`package.json` 与 `locale/zh.json`、`locale/en.json` 均可被 `JSON.parse` 解析。
- **真实后台 job E2E（已发生，如实记录）**：DSH 0.3.0-rc.3 会话中调用 `plan_worker_review` 返回 `{ kind: 'started', jobId: 'pwr-…' }`，流水线在后台 job 中运行，经 `job_output({ wait: true })` 取回终态：
  - `pwr-143427be4fc04bfc`：`verdict=pass 轮数=1`（首次跑通规划 → 执行 → 验收；备注显示当时 planner 仍走旧路由 `a6/deepseek-v4.1-flash-1214`，原因是进程内缓存了旧 settings，随后加入 `fileStamp` 热读取）。
  - `pwr-561a9c05ea9b42a7`：`verdict=pass 轮数=1`，只读类任务（`kind=readonly`，worker `files_to_modify` 为空，reviewer pass）。
  - `pwr-e091d0cd25b141ce`：`verdict=fail 轮数=1`，reviewer 正确判 fail——任务自带的验收标准「`git status --short` 为空」因仓库本有未提交改动而不成立。
- **三级路由已确认生效**：DSH 重启并恢复 profile patch 中的插件 insert 后，重新调用 `plan_worker_review` 得到 job `pwr-841a7baa49324f98`，`verdict=pass 轮数=1`（`kind=readonly`），备注「角色路由」显示：planner `a6c/claude-opus-5-5`、worker `a6/deepseek-v4.1-flash-1017`、reviewer `a6/kimi-k3.1-pro`，三个角色的 provider/model 与「三级模型」标签页保存的 settings 一致。此前 `pwr-143427be4fc04bfc` 等三次运行的 planner 仍走 `a6/deepseek-v4.1-flash-1214`，原因是进程内缓存了旧 settings；加入 `fileStamp` 热读取并重启后，本条运行首次确认 planner 路由生效。
- **升级注意（profile patch 可能被重写）**：DSH 重启后，用户 profile 的 `cordis.patch.yml` 曾被重写，`plan-worker-review` 的 `insert` 条目丢失（只留下注释）。需重新把插件 bundle 的 `insert` 块写回 profile patch 末尾（`id: plan-worker-review`，`name: dsh-plan-worker-review`）并重启；否则「三级模型」标签页和 `plan_worker_review` 工具都不出现。
- **上一版遗留说明**：v0.4.0 时上游规划/验收模型返回 HTTP 400 导致真实 E2E 未完成；v0.5.0 已修复路由并完成真实三段运行（见上）。
