# 规划-执行-验收流水线（plan_worker_review）

一个工具，三次不同模型的接力：**贵模型想清楚 → 便宜模型动手 → 第三方模型只读验收**。

## 为什么要这样拆

- **规划质量决定上限**：读代码、拆步骤、写验收标准，这活儿最吃模型能力，值得用最好的。
- **执行最耗 token**：改代码、跑命令这类事增量输出多，用最便宜档模型，成本差几十倍。
- **验收必须独立**：让执行者自己判断"我做完了"没有意义。换一个模型、只给它读权限、让它跑验证命令，才拦得住"看起来改了其实没改"。

## 流程

1. **规划**（`planner`）— 子代理，有完整工具权限，但提示词要求只读。它先自己看仓库，再调 `structured_output` 交方案：摘要、要改的文件、分步动作、验证命令、验收标准、风险。校验要求 `files_to_modify` / `steps` / `verify_commands` 都非空；不合格自动重试一次，仍不合格流水线以 `error` 结束。
2. **人工确认**（可选，`requireApproval: true`）— 规划完成后用宿主 `userQuestions` 服务问一句"是否按此计划执行"，附完整方案。用户拒绝则不执行。
3. **执行**（`worker`）— 子代理，按方案改代码并**真实运行**验证命令，报告里要写真实输出。第 2 轮起会把上一轮验收的问题清单一并塞进去返工。
4. **验收**（`reviewer`）— 子代理，只读：看 `git diff`、核对验收标准、自己再跑一遍验证命令，最后给 `pass` / `fail` 加问题清单。
5. **循环** — 最多 `maxRounds` 轮（1..5，默认 2）。`pass` 立刻结束；轮次耗尽仍 `fail` 就把未解决问题原样交回。

## 证据门槛

验收者声称 `pass` 但 `checked` 为空（没列任何看过的文件 / 跑过的命令）时，**强制改判 `fail`**，并追加问题"验收者未提供任何检查证据"。这是防"客套通过"最有效的一道闸。

## 返回值

`verdict`（pass/fail/error）、`rounds`、`plan_summary`、`plan`（完整方案 JSON）、`worker_reports[]`、`reviews[]`、`final_issues[]`、`notes`。

异常不抛给模型栈：任何子代理 `stopReason !== 'completed'`、结构化输出缺失、调用被取消，都会记进 `notes` 并把 `verdict` 置为 `error`，让调用方能看见结构化失败。参数错误、非根代理调用这类问题才直接抛。

## 限制

- 只有**根代理**能调；子代理内调会被拒（避免递归引爆成本）。
- 不替你 `git commit` / `git push`。
- 一次调用 = 至少 3 次子代理会话，简单任务别用。

## 实现依据（DSH 0.3.0-rc.3 运行时核对）

| 契约 | 位置（`resources/app.asar/dsh/node_modules/@deepseek-ai/`） |
| --- | --- |
| `defineTool` 与 author schema DSL | `dsh-tools/src/schema.ts:559`、`:484`、`:368`（object 必须显式 `additionalProperties`） |
| `exec.agent` / `exec.signal` | `dsh-tools/src/contracts.ts:262`、`:279` |
| `startActivation` / `resolveMaxDepth` / `rootOf` | `dsh-subagent/src/index.ts:275`、`:247`、`:307` |
| `SubagentActivationSpec`（`provider`/`label`/`name`/`delivery`）、`SubagentResult.stopReason` | `dsh-subagent/src/types.ts:37`、`:57`、`:232` |
| local 子代理允许 `name`、`delivery:'caller'` 时持久化可选 | `dsh-subagent/src/manager.ts:337`、`:356` |
| `userQuestions.ask(request)` | `dsh-user-questions/src/index.ts:361`（根代理限制见 `:157`） |

参考实现风格：`dsh-tool-workflow/src/index.ts`（`apply` 内直接 `ctx.tools.register(defineTool({...}))`）。
