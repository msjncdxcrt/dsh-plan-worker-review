# Changelog

## 0.5.0

### Added

- **后台 job 化**：`plan_worker_review` 调用后立即返回 `{ kind: 'started', jobId }`（`jobId` 形如 `pwr-<16位十六进制>`），规划 → 执行 → 验收在宿主 `jobs` 服务（`kind: 'pwr'`）中运行，不再占用本次 tool call，也不再受 `run_code` / 工具调用超时约束。用 `job_list` 看进度、`job_output({ job_id, wait: true })` 取最终报告（`verdict` / 轮数 / 规划摘要 / 执行与验收摘要 / `final_issues` / 备注）、`job_kill` 取消。
- **完成通知与进度**：流水线每个阶段通过 `job.updateProgress(...)` 写入进度；最终报告放在 job 的 `result`（`outputLimitBytes: 16384`），不重复写进 ring。完成后宿主会以完成通知唤醒仍然在线的根代理；唤醒消息是 `tool-jobs` 来源，不会重新触发强制流水线 armed。
- **单活跃约束**：同一个根代理同时只保留一条在跑的流水线；运行中重复调用直接返回已有 `jobId`，不产生并发 job。
- **热读取设置文件**：`getConfig()` 每次通过文件 mtime/size 指纹检测 `plan-worker-review.settings.json` 是否被改动（RPC 保存、手动编辑、外部进程写入），变了就重新加载，不必重载插件。
- **规划阶段预算**：`plannerPrompt` 改为白名单式只读约束（只读任务点名的文件 + `git status --short` / `git diff --stat` 概览；禁止 `Get-ChildItem -Recurse`、全仓 rg/grep、遍历 `node_modules`）；第一次尝试最多 `PLANNER_MAX_TOOL_CALLS = 12` 次工具调用，重试时预算减半；每次 planner 尝试带 `PLANNER_TIMEOUT_MS = 180000` 硬超时。
- **任务类型 `kind`**：`PLAN_SCHEMA` 增加可选 `kind: 'change' | 'readonly' | 'reply'` 与 `notes`。`reply`（如「收到」）跳过 worker/reviewer 直接 `verdict: 'pass'`、`rounds: 0`；`readonly` 允许 `files_to_modify` 为空；`verify_commands` 为空时要求 `notes` 非空。
- **失败分类 `classifyFailure`**：`402 / insufficient balance / quota` → 不可重试，立即以 `error` 结束并在备注写明当前路由；`stream idle timeout` / `timeout` → planner、reviewer 各重试一次，worker 不自动重放（可能已改了一半文件）；`image budget / images exceed` → 不可重试并透传诊断；其它错误不重试。

### Changed

- **工具输出 schema**：`RESULT_SCHEMA` 改为 `oneOf: [started { jobId }, completed { verdict, rounds, plan_summary, plan, worker_reports, reviews, final_issues, notes }]`；`renderResult` 分别渲染「已启动后台流水线 jobId=…」与完整报告文本。旧宿主没有 `jobs` 服务时退回同步执行并返回 `completed` 形状。
- **提示词与指引同步**：工具 `description`、`guidance.text`、启动后的渲染文案改为「调用后立即返回 jobId，不要重复调用，不要自己改文件；等完成通知或 `job_output({ job_id, wait: true })`；用户要求停止用 `job_kill`；`verdict=pass` 才可交付」。
- **验收证据门槛**：reviewer 声称 `pass` 但 `checked` 为空时强制改判 `fail`，并把「验收者未提供任何检查证据」置于 `issues` 首位；reviewer 输出不合法最多重试一次，仍无结构化结论则以 `error` 结束。
- **`requireApproval` 安全化**：后台模式下 `askPlanApproval` 在用户服务不可用 / 未回答 / 异常时一律按「未批准」处理（`verdict: 'fail'`, `rounds: 0`），不再自动放行。
- **取消语义**：`job_kill` 经 `cancel` 调用 `AbortController.abort`，流水线内子代理 signal 被中止，最终以 `verdict: 'error'` 结束并在备注写明「流水线被取消」；工具调用自身的 `exec.signal` 不再传入后台流水线。
- **文档**：README 与 `docs/DETAIL.md` 同步到 0.5.0（后台 job、kind、失败分类、证据门槛、热读取设置、验收记录）。

## 0.4.0

### Added

- **调用子代理时强制流水线**：新增独立配置 `forceOnSubagent`（默认 `false`），与 `forcePipeline` 分别持久化，可在「三级模型」页单独保存、重新加载恢复或恢复默认。仅开启它时普通任务不干预；根代理尝试调用 `subagent`、`subagent_fork` 或任意 `subagent_*` 工具时，宿主 guard 硬性拦截并进入 armed，返回「已启用调用子代理时强制流水线，请改用 plan_worker_review」，同回合其它工具也被拦，直至实际调用 `plan_worker_review` 或 `turn/end`。
- **两种策略的优先级**：`forcePipeline=true` 时真实用户消息直接进入 armed，优先于子代理触发；两开关同开时委派拦截仍采用直接强制口径，无需等待一次子代理尝试才进入强制状态。
- **独立释放与保存提示**：关闭 `forcePipeline` 只释放 `trigger='forcePipeline'`，保留 `trigger='subagent'` 与 `trigger='prefix'`；关闭 `forceOnSubagent` 只释放 `trigger='subagent'`；reset 按默认 effective 值释放对应非前缀 trigger，`prefix` 保留。设置页增加第二个独立 `role="switch"` 开关，保存提示按两种策略组合说明，页脚注明各自生效时点。

### Changed

- **armed 改为来源模型**：内部标记由 `automatic` 布尔改为显式 `trigger: 'forcePipeline' | 'prefix' | 'subagent'`；拦截文案与用户原话展示按来源分支，子代理来源无原话时省略括号。
- **事件一致性加固**：新的真实 `user/message` 才重新评估；`forceOnSubagent=true` 时非前缀真实用户文本保留 `subagent` armed，`assistant/message`、`tool/call`、`tool/result` 等非用户事件不清除 armed，`turn/end` 清除全部 trigger；新前缀消息可把子代理标记覆盖为 `prefix`。
- **误拦边界与指引**：仅根代理受门禁，非根子代理与流水线内部角色永不被拦；未 armed 的普通工具及 `subagentx` 等非委派工具不误触发；工具 description / guidance 补充第二开关、拦截原文、解除条件和直接强制优先；README 与 `docs/DETAIL.md` 同步到 0.4.0，并记录热重载不能恢复 `subagent` armed、`run_code` 仅做顶层源码子串包含判定等边界。
- **验证**：新增隔离临时 mock 单测，覆盖两种策略、优先级、独立持久化、关闭/reset 释放、事件状态机、误拦边界与非根角色保护；不修改 profile 配置或安装副本。

## 0.3.0

### Added

- **强制流水线开关**：在「三级模型」标签页加入 `forcePipeline` 开关并持久化保存。开启后，每条新的真实用户消息都会自动交给 `plan_worker_review`，不再需要手动输入 `调用 PLAN · WORK · REVIEW` 等触发前缀；关闭后只保留显式前缀触发。
- **运行选项界面**：可以直接在设置页配置最大执行-验收轮数 `maxRounds`（1–5）以及执行前是否确认计划 `requireApproval`。
- **状态展示**：设置页显示插件默认配置或自定义配置；保存成功、开启强制流水线的提示会明确说明新规则从下一条新用户消息开始生效。
- **自动解除**：关闭强制流水线时，会释放因自动模式而处于等待状态的根代理；已经完成或未开始的普通调用不受影响。

### Changed

- 工具指引和说明补充了强制流水线规则，宿主 `tools.guard` 会阻止被强制的根代理使用其它工具自行完成任务，直到它实际调用 `plan_worker_review` 或轮次结束。
- 保留三级独立角色：规划者只出方案，执行者实施，验收者独立核对；不引入额外代理模式或预设依赖。

## 0.2.2

- 增加显式触发前缀的强制路由：用户以「调用 PLAN · WORK · REVIEW」「调用 plan_worker_review」「调用三级模型/三级代理/三级流水线」等开头时，根代理必须先调用流水线。
- 支持 PTC 根代理经 `tools.plan_worker_review(...)` 调用。

## 0.2.0

- 将三级模型选择设置移到「三级模型」标签页，支持按角色选择 Provider 和模型并持久化。
