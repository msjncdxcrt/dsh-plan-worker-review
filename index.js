/**
 * dsh-plan-worker-review
 *
 * 「贵模型规划 → 便宜模型执行 → 独立模型验收」的受控流水线。
 *
 * 宿主契约来源（DSH 0.3.0-rc.3，均为运行时核对过的源码位置）：
 * - defineTool / 参数与输出 schema DSL：
 *   node_modules/@deepseek-ai/dsh-tools/src/schema.ts:559 (defineTool)、:484 (DefineToolOptions)、:368 (object 必须显式 additionalProperties)
 * - exec.agent / exec.signal：
 *   node_modules/@deepseek-ai/dsh-tools/src/contracts.ts:262 (agent)、:279 (signal)
 * - 子代理激活：
 *   node_modules/@deepseek-ai/dsh-subagent/src/index.ts:275 (startActivation)、:247 (resolveMaxDepth)、:307 (rootOf)
 *   node_modules/@deepseek-ai/dsh-subagent/src/types.ts:37 (SubagentActivationSpec: provider/label/name/delivery)、:57 (SubagentActivation)、:232 (SubagentResult)
 *   node_modules/@deepseek-ai/dsh-subagent/src/manager.ts:337 (local 子代理允许 name)、:356 (delivery:'caller' 时 sessionPersistence 可选)
 * 类型仅编译期使用，运行时不需要 import @deepseek-ai/dsh-subagent。
 */
import { defineTool } from '@deepseek-ai/dsh-tools'
import z from '@deepseek-ai/schemastery'
import { randomUUID } from 'node:crypto'

/** Cordis 服务名，与宿主 register 的服务标识一致。 */
export const name = 'plan-worker-review'

/** apply 前等待的服务：工具注册表与子代理运行时。 */
export const inject = ['tools', 'subagents']

/**
 * 插件配置 Schema（volatile 字段可在设置界面实时编辑）。
 *
 * 三级模型设定：
 * - orchestrator（协调者/运营）：中档模型，负责整体协调，两级模式下的父代理
 * - planner（方案设计）：贵模型，读码出方案 + 验收标准
 * - worker（执行）：便宜模型，照方案改代码
 * - reviewer（验收）：贵模型或中档模型，只读核对 diff、跑验证命令
 */
export const Config = z.object({
  orchestrator: z.object({
    provider: z.string().default('a6'),
    model: z.string().default('glm-5.4'),
  }).volatile().description('协调者模型（两级模式下的运营者），中档模型如 glm-5.4 / deepseek-v4.1-flash-1214'),
  planner: z.object({
    provider: z.string().default('a6c'),
    model: z.string().default('claude-opus-5-5'),
  }).volatile().description('方案设计模型，默认使用 a6c/claude-opus-5-5'),
  worker: z.object({
    provider: z.string().default('a6'),
    model: z.string().default('deepseek-v4.1-flash-1017'),
  }).volatile().description('执行模型，便宜模型如 deepseek-v4.1-flash-1017 / glm-5.3-flash'),
  reviewer: z.object({
    provider: z.string().default('a6'),
    model: z.string().default('kimi-k3.1-pro'),
  }).volatile().description('验收模型，独立审查如 kimi-k3.1-pro / gpt-6.3-astra / claude-opus-5-5'),
  maxRounds: z.number().min(1).max(5).default(2).volatile().description('执行-验收最大轮数'),
  requireApproval: z.boolean().default(false).volatile().description('执行前是否需要人工确认计划'),
  twoLevelMode: z.boolean().default(false).volatile().description('启用两级子代理：协调者 spawn 计划/执行/验收'),
})

const ROUNDS_MIN = 1
const ROUNDS_MAX = 5
const PLANNER_ATTEMPTS = 2
const APPROVE_LABEL = '批准并执行'
const REJECT_LABEL = '取消'

/**
 * 默认角色配置（与 Config schema 的 default 保持一致）。
 *
 * 设计取舍（质量 × 降本）：
 * - orchestrator 协调者：glm-5.4 中档模型，负责整体运营协调。可换 deepseek-v4.1-flash-1214。
 * - planner  质量优先：a6c/claude-opus-5-5 负责读码、拆解、写验收标准。可换 a6/gemini-4-argon。
 * - worker   成本优先：deepseek-v4.1-flash-1017 是最便宜档（$0.036 / $0.5 per 1M），
 *            照计划干活，返工由 reviewer 驱动。可换 glm-5.3-flash 或 deepseek-v4.1-flash-1214。
 * - reviewer 长上下文审查：kimi-k3.1-pro 输入 $0.21，适合读大 diff；可换 gpt-6.3-astra
 *            （更严谨但约贵 40 倍）。
 */
const DEFAULT_CONFIG = Object.freeze({
  orchestrator: { provider: 'a6', model: 'glm-5.4' },
  planner: { provider: 'a6c', model: 'claude-opus-5-5' },
  worker: { provider: 'a6', model: 'deepseek-v4.1-flash-1017' },
  reviewer: { provider: 'a6', model: 'kimi-k3.1-pro' },
  maxRounds: 2,
  requireApproval: false,
  twoLevelMode: false,
})

/** 规划子代理的结构化输出（裸 JSON Schema 子集，交给 startActivation 校验）。 */
const PLAN_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    summary: { type: 'string' },
    files_to_modify: { type: 'array', items: { type: 'string' } },
    steps: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          action: { type: 'string' },
          file: { type: 'string' },
          detail: { type: 'string' },
        },
        required: ['action'],
      },
    },
    verify_commands: { type: 'array', items: { type: 'string' } },
    acceptance_criteria: { type: 'array', items: { type: 'string' } },
    risks: { type: 'array', items: { type: 'string' } },
  },
  required: ['summary', 'files_to_modify', 'steps', 'verify_commands', 'acceptance_criteria'],
}

/** 执行子代理的结构化输出。 */
const WORKER_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    summary: { type: 'string' },
    files_changed: { type: 'array', items: { type: 'string' } },
    verify_results: { type: 'array', items: { type: 'string' } },
    notes: { type: 'string' },
  },
  required: ['summary', 'files_changed'],
}

/** 验收子代理的结构化输出。 */
const REVIEW_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    verdict: { type: 'string', enum: ['pass', 'fail'] },
    summary: { type: 'string' },
    issues: { type: 'array', items: { type: 'string' } },
    checked: { type: 'array', items: { type: 'string' } },
  },
  required: ['verdict', 'summary', 'issues', 'checked'],
}

/** 工具结构化返回值（DSH 作者 DSL，见 schema.ts 的 ValueSchemaSpec）。 */
const RESULT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    verdict: { type: 'string', enum: ['pass', 'fail', 'error'], required: true },
    rounds: { type: 'integer', required: true },
    plan_summary: { type: 'string', required: true },
    plan: { type: 'json', required: true },
    worker_reports: { type: 'array', items: { type: 'json' }, required: true },
    reviews: { type: 'array', items: { type: 'json' }, required: true },
    final_issues: { type: 'array', items: { type: 'string' } },
    notes: { type: 'string' },
  },
}

function clampInt(value, lo, hi) {
  const n = Math.trunc(Number(value))
  if (!Number.isFinite(n)) return lo
  if (n < lo) return lo
  if (n > hi) return hi
  return n
}

function nonEmpty(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

/** 从角色配置取一个必填字符串：键缺省用默认值，键存在但为空则报错。 */
function pickRoleField(label, key, source, fallback) {
  if (!Object.hasOwn(source, key)) return fallback
  const value = nonEmpty(source[key])
  if (value === undefined) {
    throw new Error(`plan-worker-review: config.${label}.${key} 必须是非空字符串`)
  }
  return value
}

/** 合并并校验单角色配置，出错时 apply 直接抛。 */
function normalizeRole(label, role, fallback) {
  if (role !== undefined && role !== null && typeof role !== 'object') {
    throw new Error(`plan-worker-review: config.${label} 必须是对象（{ provider, model }）`)
  }
  const source = role && typeof role === 'object' ? role : {}
  const provider = pickRoleField(label, 'provider', source, fallback.provider)
  const model = pickRoleField(label, 'model', source, fallback.model)
  return { provider, model }
}

/**
 * 取出 volatile 字段的实时值。
 * schemastery 会把带 .volatile() 的字段包装成 { get() } 句柄（见 cosmokit createVolatile），
 * 传入 apply() 的 config 与运行时 effectiveConfig 里都是这种句柄，必须 .get() 才能拿到真实值。
 */
function readLive(value) {
  if (value !== null && typeof value === 'object' && typeof value.get === 'function') {
    return value.get()
  }
  return value
}

function normalizeConfig(config) {
  const raw = config && typeof config === 'object' ? config : {}
  return {
    orchestrator: normalizeRole('orchestrator', readLive(raw.orchestrator), DEFAULT_CONFIG.orchestrator),
    planner: normalizeRole('planner', readLive(raw.planner), DEFAULT_CONFIG.planner),
    worker: normalizeRole('worker', readLive(raw.worker), DEFAULT_CONFIG.worker),
    reviewer: normalizeRole('reviewer', readLive(raw.reviewer), DEFAULT_CONFIG.reviewer),
    maxRounds: clampInt(readLive(raw.maxRounds) ?? DEFAULT_CONFIG.maxRounds, ROUNDS_MIN, ROUNDS_MAX),
    requireApproval: readLive(raw.requireApproval) === true,
    twoLevelMode: readLive(raw.twoLevelMode) === true,
  }
}

function textBlocks(text) {
  return [{ type: 'text', text }]
}

function blocksToText(blocks) {
  if (!Array.isArray(blocks)) return ''
  return blocks
    .filter(block => block && block.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('\n')
    .trim()
}

function clip(text, max) {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat
}

function asArrayOfString(value) {
  return Array.isArray(value) ? value.filter(item => typeof item === 'string' && item.trim() !== '') : []
}

/** 子代理名：小写字母数字连字符，1-32 字符，首字符字母，父级下唯一。 */
function childName(role, round) {
  const rand = Math.random().toString(36).slice(2, 6)
  return `pwr-${role}-${round}-${rand}`.replace(/[^a-z0-9-]/g, '').slice(0, 32)
}

function emptyResult(verdict, rounds, planSummary, plan, notes, extra = {}) {
  return {
    verdict,
    rounds,
    plan_summary: planSummary,
    plan: plan ?? {},
    worker_reports: extra.workerReports ?? [],
    reviews: extra.reviews ?? [],
    final_issues: extra.finalIssues ?? [],
    notes: notes ?? '',
  }
}

/**
 * 启动一个子代理并等待其结束。
 * - delivery: 'caller' 结果直接回到本调用方，不进主会话；
 * - signal 透传，取消时 result 自然 reject，dispose 在 finally 里执行。
 */
async function runChild(ctx, spec) {
  const activation = await ctx.subagents.startActivation(spec)
  try {
    const result = await activation.result
    const stopReason = result?.stopReason ?? 'error'
    return {
      ok: stopReason === 'completed',
      stopReason,
      output: blocksToText(result?.output),
      structured: result?.structured,
      diagnostic: typeof result?.diagnostic === 'string' ? result.diagnostic : undefined,
      name: activation.name,
      childId: activation.childId,
    }
  } finally {
    try {
      await activation.dispose()
    } catch {
      // dispose 失败不影响已取得的结果，交给宿主回收。
    }
  }
}

function childSpec(ctx, { label, nickname, prompt, agentOptions, parent, signal, outputSchema, agentPreset, childId }) {
  const spec = {
    provider: 'spawn',
    label,
    name: nickname,
    prompt: textBlocks(prompt),
    parent,
    signal,
    delivery: 'caller',
    agentOptions,
  }
  const maxDepth = ctx.subagents.resolveMaxDepth(undefined)
  if (maxDepth !== undefined) spec.maxDepth = maxDepth
  if (outputSchema !== undefined) spec.outputSchema = outputSchema
  if (agentPreset !== undefined) spec.agentPreset = agentPreset
  // 仅本地 spawn 后端使用：允许调用方预约 childId，在子代理启动前登记协调者状态。
  if (childId !== undefined) spec.childId = childId
  return spec
}

function plannerPrompt(task, attempt, rejection) {
  const lines = [
    '你是软件工程师团队里的**方案设计者**。你只做规划，不落笔改代码。',
    '',
    '## 任务',
    task,
    '',
    '## 工作要求',
    '1. 先用只读工具亲自确认现状：列目录、读相关文件、看 git status / git diff，不要凭想象写方案。',
    '2. 方案必须可机械执行：每一步写清动作、目标文件、具体改动点。',
    '3. files_to_modify 只列真正要改的文件（相对路径）；确需新增文件也写进去。',
    '4. verify_commands 给出可复制执行的验证命令（构建、测试、lint、类型检查，按本项目实际工具链）。',
    '5. acceptance_criteria 逐条可判定（能被 reviewer 用命令或读码核实）。',
    '6. 说明主要风险。方案尽量小：只解决任务本身，不做无关重构。',
    '7. 不要修改任何文件。',
    '',
    '## 输出',
    '最后必须调用 structured_output 工具提交：',
    'summary / files_to_modify / steps / verify_commands / acceptance_criteria / risks。',
  ]
  if (attempt > 1) {
    lines.push('', '## 上次提交未通过校验', rejection, '请重新读码后完整重交。')
  }
  return lines.join('\n')
}

function validatePlan(plan) {
  const problems = []
  if (plan === null || typeof plan !== 'object') problems.push('structured 不是对象')
  else {
    if (asArrayOfString(plan.files_to_modify).length === 0) problems.push('files_to_modify 为空')
    if (!Array.isArray(plan.steps) || plan.steps.length === 0) problems.push('steps 为空')
    if (asArrayOfString(plan.verify_commands).length === 0) problems.push('verify_commands 为空')
    if (nonEmpty(plan.summary) === undefined) problems.push('summary 为空')
  }
  return problems
}

function workerPrompt(task, planJson, issues) {
  const lines = [
    '你是实施者。严格遵守下面这份已定稿的计划，只做计划内的事。',
    '',
    '## 任务原文',
    task,
    '',
    '## 计划（JSON）',
    '```json',
    planJson,
    '```',
  ]
  if (issues.length > 0) {
    lines.push(
      '',
      '## 上一轮验收未通过，必须逐条修复',
      ...issues.map((issue, index) => `${index + 1}. ${issue}`),
      '',
      '修复这些问题时不要顺手改无关文件；如果某条问题判断为误报，在 notes 里说明理由并给出证据。',
    )
  }
  lines.push(
    '',
    '## 执行要求',
    '1. 动手前先用只读工具确认计划提到的文件当前状态。',
    '2. 按 steps 顺序改，只改 files_to_modify 里的文件；确需额外文件时在 notes 说明。',
    '3. 真实执行 verify_commands（或计划里等价的命令），把**真实输出**记进 verify_results，失败要照实写。',
    '4. 不要执行 git commit / git push，不要改与本任务无关的文件。',
    '5. 完成后必须调用 structured_output 提交：summary / files_changed / verify_results / notes。',
  )
  return lines.join('\n')
}

function reviewerPrompt(task, planJson, workerReport) {
  return [
    '你是**独立验收者**。你只读检查，绝不修改任何文件，也不调用写文件的工具。',
    '',
    '## 任务原文',
    task,
    '',
    '## 计划（JSON）',
    '```json',
    planJson,
    '```',
    '',
    '## 执行者报告',
    '```json',
    JSON.stringify(workerReport ?? {}, null, 2),
    '```',
    '',
    '## 验收要求',
    '1. 先用只读工具核对真实改动：在 Git 仓库里用 git status / git diff（必要时 git diff --stat 再看具体文件）核对改动是否落在计划范围内、有无夹带的无关修改。如果工作目录不是 Git 仓库（git 报 not a git repository），不要因此判 fail，改用当前可用的证据核对：重读相关文件的实际内容、对照执行者报告与计划逐步检查、运行验证命令。',
    '2. 逐条核对 acceptance_criteria，逐条核对 steps 是否真的落地。',
    '3. 自己再跑一遍 verify_commands（只读命令；不要跑会改文件、发布、部署或联网写操作的东西），以你的运行结果为准，不采信报告里的自述。',
    '4. 只有全部验收标准满足才可 verdict="pass"；任何一条不满足，或在尝试了上述可用手段后仍确实无法验证，才判 "fail"，并在 issues 里写清缺什么。不要仅因为缺少 git 历史就否定已经用文件内容与命令输出证实的结果。',
    '5. checked 必须列出你实际检查过的每一项（看过哪些文件、跑过哪些命令、看了哪段 diff）。**checked 为空视为没有检查**，会被上游强制判为 fail。',
    '',
    '## 输出',
    '最后必须调用 structured_output 提交：verdict / summary / issues / checked。',
  ].join('\n')
}

/**
 * requireApproval 分支：规划完成后、执行前向用户确认。
 * 走宿主 userQuestions 服务（node_modules/@deepseek-ai/dsh-user-questions/src/index.ts:361 `ask`），
 * 只对根代理可用（同文件 :157 assertLiveRoot 拒绝 subagent 来源），与本工具限制一致。
 */
async function askPlanApproval(ctx, parent, signal, planSummary, planJson) {
  const service = ctx.get('userQuestions')
  if (service === undefined || typeof service.ask !== 'function') {
    return { approved: true, note: 'requireApproval 已开启，但 userQuestions 服务不可用，已自动放行' }
  }
  try {
    const answer = await service.ask({
      agent: parent,
      signal,
      questions: [
        {
          id: 'plan-worker-review-approval',
          header: '计划确认',
          question: '是否按此计划执行（worker → reviewer）？',
          detail: `${planSummary}\n\n${planJson}`,
          options: [{ label: APPROVE_LABEL }, { label: REJECT_LABEL }],
        },
      ],
    })
    const items = Array.isArray(answer?.answers) ? answer.answers : []
    const item = items.find(entry => entry && entry.id === 'plan-worker-review-approval')
    const selected = Array.isArray(item?.selected) ? item.selected : []
    if (selected.includes(APPROVE_LABEL)) return { approved: true, note: '用户已批准计划' }
    if (selected.length === 0 && nonEmpty(item?.custom) === undefined) {
      return { approved: true, note: '用户未作答（已跳过），按默认继续' }
    }
    return {
      approved: false,
      note: `用户未批准计划（选择：${selected.join('/') || '自定义输入'}${nonEmpty(item?.custom) ? ` — ${item.custom}` : ''}）`,
    }
  } catch (error) {
    return {
      approved: true,
      note: `requireApproval 确认失败（${error?.code ?? error?.message ?? 'unknown'}），已自动放行`,
    }
  }
}

function renderResult(args, value) {
  const lines = [`verdict=${value.verdict} 轮数=${value.rounds}`]
  if (value.plan_summary) lines.push(`规划摘要：${clip(value.plan_summary, 400)}`)
  const workerReports = Array.isArray(value.worker_reports) ? value.worker_reports : []
  for (const report of workerReports) {
    const round = report?.round ?? '?'
    lines.push(`· 第 ${round} 轮执行：${clip(report?.summary ?? '(无摘要)', 200)}`)
  }
  const reviews = Array.isArray(value.reviews) ? value.reviews : []
  for (const review of reviews) {
    const round = review?.round ?? '?'
    const issues = asArrayOfString(review?.issues)
    lines.push(
      `· 第 ${round} 轮验收：${review?.verdict ?? '?'} — ${clip(review?.summary ?? '', 160)}`,
      ...(issues.length > 0 ? [`  问题：${issues.map(issue => clip(issue, 160)).join('；')}`] : []),
    )
  }
  const finalIssues = asArrayOfString(value.final_issues)
  if (finalIssues.length > 0) lines.push(`未解决：${finalIssues.map(issue => clip(issue, 160)).join('；')}`)
  if (value.notes) lines.push(`备注：${clip(value.notes, 400)}`)
  return [{ type: 'text', text: lines.join('\n') }]
}

/** 角色预设 id：与 presets/pwr-*.patch.yml 里的 config.id 一致。 */
const ROLE_PRESETS = Object.freeze({
  planner: 'pwr-planner',
  worker: 'pwr-worker',
  reviewer: 'pwr-reviewer',
})

/**
 * 两级模式下正在运行的协调者子代理：key = 协调者 childId。
 * executeTwoLevel 在 startActivation 之前登记；协调者在自己的回合里调用
 * plan_worker_review 时据此识别身份并直接运行 executePipeline。
 * 协调者结束后在 finally 中删除，其他子代理始终走根代理限制。
 */
const activeOrchestrators = new Map()

/**
 * 查询宿主预设注册表：只有已注册且未损坏的角色预设才会显式传入子代理。
 * 预设服务缺失（精简 profile / 单元测试）时返回 undefined，子代理继承父代理组合。
 */
async function resolveRolePreset(ctx, id) {
  try {
    const registry = ctx.get('agentPresets')
    if (!registry || typeof registry.list !== 'function') return undefined
    const presets = await registry.list()
    if (!Array.isArray(presets)) return undefined
    const row = presets.find(item => item?.id === id)
    return row !== undefined && row.broken === undefined ? id : undefined
  } catch {
    return undefined
  }
}

/** 协调者子代理的提示词：只做复杂度判断、调用流水线工具与汇总。 */
function orchestratorPrompt(task, maxRounds) {
  return [
    '你是两级子代理架构中的**协调者（orchestrator）**：只负责判断、调度与汇总，不亲自替 planner 设计、不替 worker 改代码、不替 reviewer 验收。',
    '',
    '## 原始任务',
    task,
    '',
    '## 调度规则',
    '1. 无论任务看起来多简单，你都必须实际调用 plan_worker_review 工具一次：task 传下面的原始任务完整原文（不要改写、不要删约束），max_rounds 传 ' + maxRounds + '。不要自己动手修改文件、不要自己直接完成任务、不要只口头说“我会调用”。',
    '2. plan_worker_review 只调用一次。不要使用 subagent / subagent_fork / workflow / edit / write 等工具自己干活或另行派生子代理。',
    '3. 工具会同步返回结构化结果（verdict、rounds、plan_summary、plan、worker_reports、reviews、final_issues、notes）。',
    '4. 工具返回后，用简短中文向父代理汇总：最终 verdict 与轮数、方案要点、实际改动、仍未解决的问题（若有）。verdict 不是 pass 时如实说明，不粉饰。',
    '5. 不要伪造工具结果，不要绕过验收结论。',
  ].join('\n')
}

/**
 * 两级子代理模式入口（twoLevelMode = true，由根代理调用 plan_worker_review 触发）。
 * 根代理(depth 0) → 协调者(depth 1) → planner/worker/reviewer(depth 2)。
 * 协调者在本函数返回前一直存活，它在回合内调用同一工具时走 execute() 的
 * activeOrchestrators 分支，以协调者为 parent 直接执行三段式流水线。
 */
async function executeTwoLevel(ctx, parent, task, maxRounds, signal, liveCfg) {
  const maxDepth = ctx.subagents.resolveMaxDepth(undefined)
  if (maxDepth !== undefined && maxDepth < 2) {
    const message = `两级模式需要宿主 @deepseek-ai/dsh-subagent 的 config.maxDepth >= 2（当前 ${maxDepth}）：根代理(0) → 协调者(1) → planner/worker/reviewer(2)。请在 profile 配置中调大 subagent 实例的 maxDepth，或关闭 twoLevelMode。`
    return emptyResult('error', 0, '', {}, message, { finalIssues: [message] })
  }

  const childId = randomUUID()
  const state = {
    maxRounds,
    pipelineStarted: false,
    pipelineResult: undefined,
  }
  const notes = []
  let activation
  let disposed = false
  activeOrchestrators.set(childId, state)
  try {
    activation = await ctx.subagents.startActivation(
      childSpec(ctx, {
        label: '协调者',
        nickname: childName('orchestrator', 0),
        prompt: orchestratorPrompt(task, maxRounds),
        agentOptions: liveCfg.orchestrator,
        parent,
        signal,
        childId,
      }),
    )
    let result
    try {
      result = await activation.result
    } finally {
      disposed = true
      try {
        await activation.dispose()
      } catch {
        // dispose 失败不影响已取得的结果，交给宿主回收。
      }
    }
    const stopReason = result?.stopReason ?? 'error'
    const output = blocksToText(result?.output)
    const diagnostic = typeof result?.diagnostic === 'string' ? result.diagnostic : undefined

    // 协调者实际跑完了三段式流水线：以流水线结构化结果为准，附带协调者汇总。
    if (state.pipelineResult !== undefined) {
      const summary = clip(output, 500)
      const pipelineNotes = state.pipelineResult.notes ?? ''
      return {
        ...state.pipelineResult,
        notes: [pipelineNotes, ...(summary ? [`协调者汇总：${summary}`] : [])].filter(Boolean).join('\n'),
      }
    }

    if (stopReason !== 'completed') {
      notes.push(`协调者异常结束（${stopReason}${diagnostic ? `：${diagnostic}` : ''}）`)
      return emptyResult('error', 0, '', {}, notes.join('\n'), {
        finalIssues: [`协调者异常结束：${stopReason}`],
      })
    }

    // 协调者未调用流水线就自行结束：不能当作已验收的 pass，必须如实报 error。
    notes.push('协调者未调用 plan_worker_review（自行完成了工作或判定任务过简），三段式流水线未执行，结果未经独立验收')
    if (output) notes.push(`协调者回复：${clip(output, 600)}`)
    return emptyResult('error', 0, '', {}, notes.join('\n'), {
      finalIssues: ['协调者绕过了 plan_worker_review 流水线，未经过 worker 与独立 reviewer 验收'],
    })
  } catch (error) {
    if (state.pipelineResult !== undefined) return state.pipelineResult
    if (activation !== undefined && !disposed) {
      disposed = true
      try {
        await activation.dispose()
      } catch {
        // 已经进入错误路径，回收失败不覆盖原始错误。
      }
    }
    const aborted = signal?.aborted === true
    notes.push(
      aborted
        ? '两级流水线被取消（exec.signal aborted）'
        : `两级流水线异常：${error?.message ?? String(error)}`,
    )
    return emptyResult('error', 0, '', {}, notes.join('\n'), {
      finalIssues: [aborted ? '调用被取消' : String(error?.message ?? error)],
    })
  } finally {
    activeOrchestrators.delete(childId)
  }
}
export function apply(ctx, config = {}) {
  const cfg = normalizeConfig(config)

  // 从 volatile config 读取实时值（设置界面修改后立即生效）：
  // 每次调用都重新读取并解包句柄，而不是缓存 apply 时的快照。
  const getConfig = () => {
    const current = ctx.fiber?.effectiveConfig
    if (current && typeof current === 'object') return normalizeConfig(current)
    return normalizeConfig(config)
  }

  const tool = defineTool({
    name: 'plan_worker_review',
    description: [
      '受控三段式流水线：贵模型规划（读码出方案 + 验收标准）→ 便宜模型执行（照方案改代码）→ 独立模型验收（只读核对 diff、跑验证命令，必要时打回返工）。',
      '适合中等以上复杂度的代码或文档任务：跨多文件改动、有明确验收标准、值得先想清楚再动手。',
      '简单任务（单文件小改、一次性问答、纯解释）不要用它：它要串三次模型调用，慢且贵。',
      '单级模式下只有根代理能调用；两级模式（twoLevelMode）下由根代理启动的协调者子代理内部调用，其他子代理调用会被拒绝。',
    ].join('\n'),
    parameters: {
      task: {
        type: 'string',
        required: true,
        description: '要完成的任务描述。写清目标、涉及文件/模块、约束与验收期望；planner 会自己去读代码确认现状。',
      },
      max_rounds: {
        type: 'number',
        description: `执行-验收最多几轮，1..${ROUNDS_MAX}，缺省用 config.maxRounds（当前 ${cfg.maxRounds}）。验收通过即提前结束。`,
      },
    },
    output: {
      schema: RESULT_SCHEMA,
      render: renderResult,
    },
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const parent = exec.agent
      if (!parent) throw new Error('plan_worker_review requires a calling agent')
      const signal = exec.signal
      const liveCfg = getConfig()

      // 两级模式：正在运行的协调者调用本工具 → 由它作为父代理直接执行三段式（不再递归进入两级）
      const orchestratorState = activeOrchestrators.get(parent.id)
      if (orchestratorState !== undefined) {
        const task = nonEmpty(args?.task)
        if (task === undefined) throw new Error('plan_worker_review: task 必须是非空字符串')
        if (orchestratorState.pipelineStarted) {
          if (orchestratorState.pipelineResult !== undefined) return orchestratorState.pipelineResult
          throw new Error('协调者已发起流水线，禁止并发重复调用 plan_worker_review')
        }
        const rounds = Math.min(
          orchestratorState.maxRounds,
          clampInt(args?.max_rounds ?? orchestratorState.maxRounds, ROUNDS_MIN, ROUNDS_MAX),
        )
        orchestratorState.pipelineStarted = true
        const result = await executePipeline(ctx, parent, task, rounds, signal, liveCfg)
        orchestratorState.pipelineResult = result
        return result
      }

      let root
      try {
        root = ctx.subagents.rootOf(parent)
      } catch (error) {
        throw new Error(`plan_worker_review 需要宿主中存活的调用代理：${error?.message ?? String(error)}`)
      }
      if (root !== parent) {
        throw new Error('plan_worker_review 只允许根代理调用，不允许在子代理内嵌套调用')
      }
      const task = nonEmpty(args?.task)
      if (task === undefined) throw new Error('plan_worker_review: task 必须是非空字符串')
      const maxRounds = clampInt(args?.max_rounds ?? liveCfg.maxRounds, ROUNDS_MIN, ROUNDS_MAX)

      // 两级子代理模式：先 spawn 协调者，由协调者调用本工具（路由到 executePipeline）再 spawn 三个角色
      if (liveCfg.twoLevelMode && liveCfg.orchestrator) {
        return await executeTwoLevel(ctx, parent, task, maxRounds, signal, liveCfg)
      }

      return await executePipeline(ctx, parent, task, maxRounds, signal, liveCfg)
    },
  })

  ctx.tools.register(tool)
}

/**
 * 单级三段式流水线核心：规划（校验失败重试）→ 可选人工确认 → 执行 ↔ 验收循环。
 * parent 是实际派生角色的代理：单级模式下为根代理，两级模式下为协调者子代理（depth 1）。
 */
async function executePipeline(ctx, parent, task, maxRounds, signal, liveCfg) {
  const notes = []
  const workerReports = []
  const reviews = []
  let planSummary = ''
  let plan = {}
  let planJson = ''
  // 三个角色各自声明预设；预设未注册或激活失败（broken）时返回 undefined，子代理继承父代理组合。
  const [plannerPreset, workerPreset, reviewerPreset] = await Promise.all([
    resolveRolePreset(ctx, ROLE_PRESETS.planner),
    resolveRolePreset(ctx, ROLE_PRESETS.worker),
    resolveRolePreset(ctx, ROLE_PRESETS.reviewer),
  ])
  // userQuestions.ask 只接受根代理：两级模式下由协调者发起流水线时仍向主会话根代理提问。
  let approvalAgent = parent
  try {
    approvalAgent = ctx.subagents.rootOf(parent) ?? parent
  } catch {
    // 无法解析根代理时保留 parent；确认失败会在 askPlanApproval 内按既有策略处理。
  }

  try {
    // ── 1. 规划：读码 → 结构化方案（校验失败重试一次）
    let planResult = null
    let rejection = ''
    for (let attempt = 1; attempt <= PLANNER_ATTEMPTS; attempt++) {
      signal?.throwIfAborted?.()
      const attemptResult = await runChild(
        ctx,
        childSpec(ctx, {
          label: '方案设计',
          nickname: childName('plan', attempt),
          prompt: plannerPrompt(task, attempt, rejection),
          agentOptions: liveCfg.planner,
          agentPreset: plannerPreset,
          parent,
          signal,
          outputSchema: PLAN_SCHEMA,
        }),
      )
      if (!attemptResult.ok) {
        notes.push(`规划子代理异常结束（${attemptResult.stopReason}${attemptResult.diagnostic ? `：${attemptResult.diagnostic}` : ''}）`)
        return emptyResult('error', 0, '', {}, notes.join('\n'), { workerReports, reviews })
      }
      const problems = validatePlan(attemptResult.structured)
      if (problems.length === 0) {
        planResult = attemptResult.structured
        break
      }
      rejection = `问题：${problems.join('；')}`
      notes.push(`第 ${attempt} 次规划未通过校验 — ${rejection}`)
    }
    if (planResult === null) {
      notes.push('规划连续两次未产出可用方案，流水线终止')
      return emptyResult('error', 0, '', {}, notes.join('\n'), { workerReports, reviews })
    }

    plan = planResult
    planSummary = typeof plan.summary === 'string' ? plan.summary : ''
    planJson = JSON.stringify(plan, null, 2)

    // ── 2. 可选人工确认
    if (liveCfg.requireApproval) {
      const approval = await askPlanApproval(ctx, approvalAgent, signal, planSummary, planJson)
      notes.push(approval.note)
      if (!approval.approved) {
        return emptyResult('fail', 0, planSummary, plan, notes.join('\n'), {
          workerReports,
          reviews,
          finalIssues: ['用户未批准计划，未进入执行阶段'],
        })
      }
    }

    // ── 3. 执行 ↔ 验收 循环
    let verdict = 'fail'
    let finalIssues = []
    let round = 0
    for (round = 1; round <= maxRounds; round += 1) {
      signal?.throwIfAborted?.()

      const workerResult = await runChild(
        ctx,
        childSpec(ctx, {
          label: `执行第${round}轮`,
          nickname: childName('worker', round),
          prompt: workerPrompt(task, planJson, finalIssues),
          agentOptions: liveCfg.worker,
          agentPreset: workerPreset,
          parent,
          signal,
          outputSchema: WORKER_SCHEMA,
        }),
      )
      if (!workerResult.ok) {
        notes.push(`第 ${round} 轮执行子代理异常结束（${workerResult.stopReason}${workerResult.diagnostic ? `：${workerResult.diagnostic}` : ''}）`)
        verdict = 'error'
        finalIssues = [`执行子代理异常结束：${workerResult.stopReason}`]
        break
      }
      const workerStructured =
        workerResult.structured && typeof workerResult.structured === 'object' ? workerResult.structured : undefined
      if (workerStructured === undefined) {
        notes.push(`第 ${round} 轮执行子代理未返回 structured_output，已退回文本报告`)
      }
      const workerSummary = nonEmpty(workerStructured?.summary) ?? clip(workerResult.output, 600)
      const workerReport = {
        round,
        name: workerResult.name,
        summary: workerSummary,
        files_changed: asArrayOfString(workerStructured?.files_changed),
        verify_results: asArrayOfString(workerStructured?.verify_results),
        notes: typeof workerStructured?.notes === 'string' ? workerStructured.notes : '',
        structured: workerStructured !== undefined,
      }
      // 只在缺少 structured_output 时附上原始文本，避免输出里出现 undefined 字段
      if (workerStructured === undefined) workerReport.raw_output = workerResult.output
      workerReports.push(workerReport)

      signal?.throwIfAborted?.()
      const reviewResult = await runChild(
        ctx,
        childSpec(ctx, {
          label: `验收第${round}轮`,
          nickname: childName('review', round),
          prompt: reviewerPrompt(task, planJson, workerReports[workerReports.length - 1]),
          agentOptions: liveCfg.reviewer,
          agentPreset: reviewerPreset,
          parent,
          signal,
          outputSchema: REVIEW_SCHEMA,
        }),
      )
      if (!reviewResult.ok) {
        notes.push(`第 ${round} 轮验收子代理异常结束（${reviewResult.stopReason}${reviewResult.diagnostic ? `：${reviewResult.diagnostic}` : ''}）`)
        verdict = 'error'
        finalIssues = [`验收子代理异常结束：${reviewResult.stopReason}`]
        break
      }
      const reviewStructured =
        reviewResult.structured && typeof reviewResult.structured === 'object' ? reviewResult.structured : undefined
      if (reviewStructured === undefined) {
        notes.push(`第 ${round} 轮验收子代理未返回 structured_output，无法判定结果`)
        verdict = 'error'
        finalIssues = ['验收子代理未返回结构化结论']
        break
      }

      let reviewVerdict = reviewStructured.verdict === 'pass' ? 'pass' : 'fail'
      let issues = asArrayOfString(reviewStructured.issues)
      const checked = asArrayOfString(reviewStructured.checked)

      // 证据门槛：pass 但没有任何检查记录 → 强制 fail
      if (reviewVerdict === 'pass' && checked.length === 0) {
        reviewVerdict = 'fail'
        issues = ['验收者未提供任何检查证据', ...issues]
        notes.push(`第 ${round} 轮验收声称 pass 但 checked 为空，已按证据门槛改判 fail`)
      }

      reviews.push({
        round,
        name: reviewResult.name,
        verdict: reviewVerdict,
        summary: typeof reviewStructured.summary === 'string' ? reviewStructured.summary : '',
        issues,
        checked,
      })

      if (reviewVerdict === 'pass') {
        verdict = 'pass'
        finalIssues = []
        break
      }
      verdict = 'fail'
      finalIssues = issues.length > 0 ? issues : ['验收未通过但验收者未列出问题']
      if (round === maxRounds) notes.push(`已达最大轮数 ${maxRounds}，仍未通过验收`)
    }

    return {
      verdict,
      rounds: reviews.length,
      plan_summary: planSummary,
      plan,
      worker_reports: workerReports,
      reviews,
      final_issues: finalIssues,
      notes: notes.join('\n'),
    }
  } catch (error) {
    const aborted = signal?.aborted === true
    notes.push(
      aborted
        ? '流水线被取消（exec.signal aborted）'
        : `流水线异常：${error?.message ?? String(error)}`,
    )
    return emptyResult('error', reviews.length, planSummary, plan, notes.join('\n'), {
      workerReports,
      reviews,
      finalIssues: [aborted ? '调用被取消' : String(error?.message ?? error)],
    })
  }
}
