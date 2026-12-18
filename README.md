# dsh-plan-worker-review

给 DSH 加一个工具 `plan_worker_review`：**贵模型规划 → 便宜模型执行 → 独立模型验收**的受控流水线。提供两种运行架构：

- **单级模式（默认，`twoLevelMode: false`）**：根代理直接派生 planner → worker → reviewer。
- **两级模式（`twoLevelMode: true`）**：根代理先派生一个中档模型的协调者，由协调者把任务原样交给 `plan_worker_review` 调度 planner → worker → reviewer，并汇总结果。

适合中等以上复杂度的代码 / 文档任务（跨多文件改动、有明确验收标准、值得先想清楚再动手）。完整流水线至少串三次模型会话，慢且贵：小改或纯问答让根代理直接做，不要调用本工具。两级模式下协调者不会自行完成任务，若它绕过了流水线，结果是 `verdict: "error"` 而不是 pass。

- 版本：0.1.0
- 引擎要求：`dsh >= 0.2.2-rc.1`（在 DSH 0.3.0-rc.4 上核对宿主契约，并用真实模型完成规划 → 执行 → 验收的全流程验收）
- 类型：bundle（`cordis.patch.yml` 插入插件实例，`presets/pwr-*.patch.yml` 注册三个角色预设）

## 安装

本目录就是插件包根。用宿主插件管理按 bundle 安装（安装目录指向本目录）：

```
plugin_manager install_bundle { target: "F:\\project\\dsh-plan-worker-review" }
```

`package.json` 的 `dsh.bundle.patch` 会按顺序装载四个补丁层：

1. `./cordis.patch.yml`：插入 `plan-worker-review` 插件实例及默认配置
2. `./presets/pwr-planner.patch.yml`：注册 `pwr-planner`（方案设计）
3. `./presets/pwr-worker.patch.yml`：注册 `pwr-worker`（执行）
4. `./presets/pwr-reviewer.patch.yml`：注册 `pwr-reviewer`（验收）

安装或更新后重新加载 DSH，让宿主装载新增补丁层；改动生效后新开一轮对话再调工具。`presets/*.patch.yml` 已通过 `package.json` 的 `exports` 和 `files` 暴露/打包。

## 配置

配置项在 `cordis.patch.yml` 里（bundle 默认值），也可在 profile 配置中覆盖同名插件实例的 `config`。所有配置字段（四个角色对象及 `maxRounds` / `requireApproval` / `twoLevelMode`）都带 `.volatile()`，在设置界面修改后通过 `ctx.fiber.effectiveConfig` 实时读取，无需重启插件。

```yaml
- insert:
    - id: plan-worker-review
      name: dsh-plan-worker-review
      config:
        orchestrator: { provider: a6, model: glm-5.4 }
        planner:  { provider: a6c, model: claude-opus-5-5 }
        worker:   { provider: a6, model: deepseek-v4.1-flash-1017 }
        reviewer: { provider: a6, model: kimi-k3.1-pro }
        maxRounds: 2
        requireApproval: false
        twoLevelMode: false   # 设为 true 启用两级子代理（需宿主 @deepseek-ai/dsh-subagent 的 config.maxDepth >= 2）
```

### 三级模型配置

模型按质量 × 成本分为三档，协调者只在两级模式启用；单级模式不调用 orchestrator 模型。

| 档位 | 角色 | 默认模型 | 职责与取舍 |
| --- | --- | --- | --- |
| 中档 | `orchestrator` 协调者 | `glm-5.4` | 两级模式下做复杂度判断、调度、汇总；不替三个角色干活。可换 `deepseek-v4.1-flash-1214` |
| 高档 | `planner` 方案设计 | `a6c/claude-opus-5-5` | 读码、拆步骤、写验收标准。该模型当前在 `a6c` provider；可换 `a6/gemini-4-argon`（方案风格略发散） |
| 低档 | `worker` 执行 | `deepseek-v4.1-flash-1017` | 照已定稿方案改代码、跑验证，成本优先。可换 `glm-5.3-flash`（中文注释更听话）或 `deepseek-v4.1-flash-1214`（指令跟随更稳） |
| 高档 | `reviewer` 验收 | `kimi-k3.1-pro` | 独立只读审查 diff、重跑命令；输入 $0.21 / 1M，适合读大 diff。可换 `gpt-6.3-astra`（更严谨、误判少，约贵 40 倍；仅在风险高时换） |

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `orchestrator.provider` / `.model` | `a6` / `glm-5.4` | 协调者模型，仅 `twoLevelMode: true` 时使用 |
| `planner.provider` / `.model` | `a6c` / `claude-opus-5-5` | 方案设计模型 |
| `worker.provider` / `.model` | `a6` / `deepseek-v4.1-flash-1017` | 执行模型（最便宜档，$0.036 / $0.5 per 1M） |
| `reviewer.provider` / `.model` | `a6` / `kimi-k3.1-pro` | 验收模型 |
| `maxRounds` | `2` | 执行-验收最多几轮，夹到 1..5；工具参数 `max_rounds` 可单次覆盖 |
| `requireApproval` | `false` | 规划完成后、执行前用 `userQuestions` 问是否按此计划执行 |
| `twoLevelMode` | `false` | `true` 时启用两级子代理架构；要求宿主 `@deepseek-ai/dsh-subagent` 的 `config.maxDepth >= 2` |

`provider` / `model` 必须是非空字符串，否则插件在 `apply` 阶段直接报错（宁可启动失败也不要静默降级）。角色可整体替换，改 `provider`/`model` 即可，不需要动代码。

## 两级子代理架构

```
根代理（depth 0，用户会话，负责向用户汇报）
└── 协调者 orchestrator（depth 1，a6/glm-5.4，继承根代理工具组合，不套角色预设）
    ├── planner（depth 2，pwr-planner 预设，a6c/claude-opus-5-5）
    ├── worker 第 N 轮（depth 2，pwr-worker 预设，a6/deepseek-v4.1-flash-1017）
    └── reviewer 第 N 轮（depth 2，pwr-reviewer 预设，a6/kimi-k3.1-pro）
```

### 一次调用的完整时序

1. 根代理调用 `plan_worker_review({ task, max_rounds? })`。插件读取实时配置；`twoLevelMode` 为 `true` 时进入 `executeTwoLevel`。
2. `executeTwoLevel` 先检查 `ctx.subagents.resolveMaxDepth()`：小于 `2` 时不派生任何代理，直接返回 `verdict: "error"` 并在 `notes` / `final_issues` 说明需要调大深度或关闭两级模式。
3. 用 `randomUUID()` 生成协调者 `childId`，**先**登记 `activeOrchestrators`（协调者 id → 本次流水线状态），再调用 `ctx.subagents.startActivation` 启动协调者子代理（`delivery: 'caller'`、角色模型取 `liveCfg.orchestrator`）。
4. 协调者收到原始任务与调度规则：
   - **无论任务看起来多简单，都必须实际调用一次同一个 `plan_worker_review` 工具**，`task` 传原始任务全文不被改写，`max_rounds` 传本次上限。规则禁止它自己改文件或直接完成任务，也禁止用 `subagent` / `subagent_fork` / `workflow` 另起代理；只调用一次、不伪造结果。工具返回后只做中文汇总。
5. 协调者调用工具时，`execute()` 先查 `activeOrchestrators.get(parent.id)`；命中后把它当作本次流水线的父代理，直接执行提取出来的 `executePipeline`（不再递归进入两级模式）。因此根代理(depth 0) → 协调者(depth 1) → 三个角色(depth 2)刚好用掉深度 0/1/2。协调者请求的 `max_rounds` 不能超过根代理初始给定的上限；重复调用返回已缓存的同一结果，尚未出结果时并发重复调用会被拒绝。
6. `executePipeline` 依次派生规划、执行、验收子代理；它们都以协调者为 `parent`（depth 2），模型取 `planner` / `worker` / `reviewer` 配置，并显式带上对应的角色 `agentPreset`。需要人工确认时，`requireApproval` 通过 `rootOf(parent)` 找到根代理身份发起 `userQuestions`，由用户会话确认。
7. 协调者结束前，`executeTwoLevel` 在 `finally` 中 `dispose()` 协调者并清理 `activeOrchestrators` 登记；即使异常或取消也只回收一次。
8. 结果合并规则：
   - 协调者实际调用过流水线：以流水线的结构化结果为准（`verdict`、`rounds`、`plan` 等原样返回），`notes` 末尾追加截断到 500 字的 `协调者汇总：…`。即使协调者结束原因不是 `completed`，已取得的流水线结果仍保留。
   - 协调者 `completed` 且未调用流水线（例如它自己动手改了文件）：返回 `verdict: "error"`、`rounds: 0`，`notes` 记录「未调用 plan_worker_review」及协调者回复（截断 600 字），`final_issues` 注明「协调者绕过了 plan_worker_review 流水线」。**不会**报成 pass：未经 worker 与独立 reviewer 验收的结果不视为通过。
   - 协调者非正常结束、抛错或取消：返回 `verdict: "error"`，原因写入 `notes` 与 `final_issues`。

### 深度要求

宿主 `@deepseek-ai/dsh-subagent` 的 `config.maxDepth` 默认为 `1`。两级模式三角色在 depth 2，必须在 profile 的 `cordis.patch.yml` 里把 `- id: subagent` 实例的 `config.maxDepth` 调到 `2`（或更大）。这是 profile 全局配置；不想调整时保持 `twoLevelMode: false` 使用单级模式（根代理 depth 0 直接派生 depth 1 的三个角色）。

## 角色 Agent Preset 使用

三个预设随 bundle 自动注册，不需要手动在 `cordis.patch.yml` 里引用；`index.js` 里的 `ROLE_PRESETS` 保存角色 → 预设 id 的映射。

| Preset id | 补丁文件 | 显示名 | 能力组合 |
| --- | --- | --- | --- |
| `pwr-planner` | `presets/pwr-planner.patch.yml` | 流水线 · 方案设计 | 只读：文件读取/glob/grep；`tool-fs` 的 `write`/`edit`/`applyPatch` 全关，只跑只读验证命令。Persona 要求输出可机械执行的方案与可判定的验收标准 |
| `pwr-worker` | `presets/pwr-worker.patch.yml` | 流水线 · 执行 | 读写：`read`/`write`/`edit`/`applyPatch` 开启，可运行命令。Persona 要求严格按定稿计划修改并报告，不擅自扩大范围 |
| `pwr-reviewer` | `presets/pwr-reviewer.patch.yml` | 流水线 · 验收 | 只读：与 planner 相同的只读文件工具，独立核对真实 diff、验收标准与命令输出。Persona 要求只有满足验收标准且有 `checked` 证据才给 `pass`，否则 `fail` 并列缺失项 |

每个预设都包含：固定角色 Persona（`complete: true`、`includeRuntimeContext: false`）、`agent-instructions`（`maxBytes: 65536`）、只读搜索工具、按平台启停的 shell（Windows 用 `tool-pwsh`，其他平台用 `tool-bash`）、后台任务工具，以及隔离的 `compaction` 组（基础压缩、`/compact` 命令、工具结果裁剪）。三个预设都**不含** `subagent` / `subagent_fork` / `workflow` 工具，所以角色不能再向下派生。

启用选择规则：

- 单级和两级模式的三个角色都会自动尝试套用对应预设；协调者不套角色预设，继承根代理组合。
- 每次 `executePipeline` 通过 `ctx.get('agentPresets').list()` 查询宿主注册表，只有预设已注册且 `broken === undefined` 时才显式传给 `startActivation`。注册表缺失、读取失败、预设损坏或 id 不存在时，该角色省略 `agentPreset`，回退为继承父代理组合继续跑，角色模型仍取 `planner/worker/reviewer` 配置，不会让整条流水线失败。
- 预设只决定角色性格与可用工具；要换模型改插件配置里的 `provider`/`model`，无需修改预设。

## 工具参数

| 参数 | 类型 | 说明 |
| --- | --- | --- |
| `task` | string，必填 | 任务描述：目标、涉及文件/模块、约束、验收期望。planner 会自己去读代码确认现状 |
| `max_rounds` | number，可选 | 执行-验收最多几轮，1..5；缺省用 `maxRounds`。两级模式下不得超过根代理本次给定的上限 |

单级模式下只有根代理能调用，普通子代理内嵌套调用会被拒绝。两级模式下，根代理启动且登记在 `activeOrchestrators` 的协调者可以调用同一工具，插件把它路由为本次流水线的父代理；其他子代理仍被根代理校验拒绝。

## 输出

结构化结果（同时渲染成一段中文摘要）：

- `verdict`：`pass` / `fail` / `error`
- `rounds`：实际跑完的执行-验收轮数；两级模式下协调者绕过流水线直接结束时为 `0`（此时 `verdict` 为 `error`）
- `plan_summary`：规划摘要
- `plan`：完整方案 JSON（`summary` / `files_to_modify` / `steps` / `verify_commands` / `acceptance_criteria` / `risks`）
- `worker_reports[]`：每轮执行的摘要、改动文件、验证结果
- `reviews[]`：每轮验收的判定、问题清单、实际检查证据
- `final_issues[]`：轮次耗尽仍未解决的问题，或异常/取消原因
- `notes`：协调者汇总、子代理异常、证据门槛触发、取消等过程记录

失败不会炸掉工具调用：子代理 `stopReason !== 'completed'`、结构化输出缺失、调用被取消，都会记进 `notes` 并把 `verdict` 置为 `error`。两级模式返回的 `verdict` 以实际流水线结果为准，协调者只是追加汇总说明。

## 证据门槛

验收者给 `pass` 但 `checked` 为空（没列任何看过的文件 / 跑过的命令）时，强制改判 `fail` 并追加问题「验收者未提供任何检查证据」。这条闸门不要关——它是"客套通过"的唯一有效拦截。

## 目录结构

```
dsh-plan-worker-review/
  package.json              # bundle 声明：dsh.bundle.patch 装载实例补丁 + 3 个预设补丁
  cordis.patch.yml          # 默认实例、三级模型配置与 twoLevelMode
  index.js                  # apply(ctx, config)、executeTwoLevel、executePipeline、角色预设解析
  presets/
    pwr-planner.patch.yml   # 只读方案设计预设
    pwr-worker.patch.yml    # 可读写执行预设
    pwr-reviewer.patch.yml  # 只读验收预设
  locale/zh.json            # 插件市场/详情页中文文案
  locale/en.json
  docs/DETAIL.md            # 原理、返回值、实现依据（含宿主源码行号）
  icon.svg
  README.md
```

## 故障排查

| 现象 | 原因 / 处理 |
| --- | --- |
| `verdict: error`，提示 `两级模式需要宿主 @deepseek-ai/dsh-subagent 的 config.maxDepth >= 2` | 当前宿主最大派生深度不足。把 profile 中 `- id: subagent` 实例的 `config.maxDepth` 调到至少 `2`，或关闭 `twoLevelMode` |
| `plan_worker_review 只允许根代理调用` | 普通子代理里调用了工具。单级模式改由根代理发起；两级模式只允许插件自己启动并登记的协调者调用 |
| `协调者异常结束：…` / `协调者已发起流水线，禁止并发重复调用` | 协调者模型异常或用并发工具调用重复触发同一次流水线。看 `notes` 中的诊断；确认模型可用，重试时只发起一次调用 |
| `verdict: error` + `notes` 里有 `异常结束（aborted）` | 调用被取消或超时；确认 `max_rounds` 与任务规模是否匹配 |
| `notes` 里有 `规划连续两次未产出可用方案` | planner 模型太弱或任务描述太模糊；换 planner 或把 `task` 写具体 |
| 每次都 `fail` 且 `final_issues` 反复相同 | 方案本身不可行：看 `plan.steps` 是否与仓库实际结构对得上 |
| 模型名报选择失败 | `provider`/`model` 组合在宿主里不存在，换成当前 profile 可用的模型 |

## 开发约定

- 宿主契约以运行时源码为准，`docs/DETAIL.md` 里列了每个 API 的出处行号；升级 DSH 后如报 schema 校验错，先看 `dsh-tools/src/schema.ts` 的 author DSL 规则有没有变（object 必须显式 `additionalProperties`，不支持 `anyOf`）。
- `index.js` 只从 `@deepseek-ai/dsh-tools` 取 `defineTool`、从 `@deepseek-ai/schemastery` 取配置 Schema，另用 `node:crypto` 生成协调者 id；子代理接口来自运行时服务 `ctx.subagents`，不 import `@deepseek-ai/dsh-subagent`（那里只有类型，运行时用不到）。
- 新增角色预设时，同时更新 `presets/pwr-*.patch.yml` 的 `config.id`、`package.json` 的 `exports` 与 `dsh.bundle.patch` 以及 `index.js` 的 `ROLE_PRESETS`/`resolveRolePreset`。
