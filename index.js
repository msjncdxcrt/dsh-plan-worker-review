/**
 * dsh-plan-worker-review
 *
 * 「贵模型规划 → 便宜模型执行 → 独立模型验收」的受控流水线。
 *
 * 宿主契约来源（DSH 0.3.0-rc.4，均为运行时核对过的源码位置）：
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
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/** Cordis 服务名，与宿主 register 的服务标识一致。 */
export const name = 'plan-worker-review'

/** apply 前等待的服务：工具注册表与子代理运行时。 */
// connection 必须作为硬依赖等待就绪：Web 标签页的设置读取/保存走它注册的 Fetch 路由。
// 若只在 apply 时用 ctx.get('connection') 探测，插件先于连接服务启动时会静默跳过注册。
export const inject = ['tools', 'subagents', 'connection']

/**
 * 插件默认配置（volatile 字段可由宿主配置层实时覆盖）。
 * 日常改模型请在会话顶部的「三级模型」标签页里保存，保存值优先于这里的默认值。
 */
export const Config = z.object({
  planner: z.object({
    provider: z.string().default('a6c'),
    model: z.string().default('claude-opus-5-5'),
  }).volatile().description('一级·方案设计模型，默认使用 a6c/claude-opus-5-5'),
  worker: z.object({
    provider: z.string().default('a6'),
    model: z.string().default('deepseek-v4.1-flash-1017'),
  }).volatile().description('二级·执行模型，默认使用 a6/deepseek-v4.1-flash-1017'),
  reviewer: z.object({
    provider: z.string().default('a6'),
    model: z.string().default('kimi-k3.1-pro'),
  }).volatile().description('三级·独立验收模型，默认使用 a6/kimi-k3.1-pro'),
  maxRounds: z.number().min(1).max(5).default(2).volatile().description('执行-验收最大轮数'),
  requireApproval: z.boolean().default(false).volatile().description('执行前是否需要人工确认计划'),
  forcePipeline: z.boolean().default(false).volatile().description('强制流水线：开启后根代理的每条新的真实用户消息都自动走三级流水线，无需调用前缀'),
  forceOnSubagent: z.boolean().default(false).volatile().description('调用子代理时强制流水线：仅在根代理尝试调用 subagent/subagent_fork/subagent_* 时拦截并 armed，要求改用 plan_worker_review；普通任务不干预'),
})

const ROUNDS_MIN = 1
const ROUNDS_MAX = 5
const PLANNER_ATTEMPTS = 2
/** 规划阶段硬超时：超时由本插件中止并最多重试一次，避免贵模型长时间全仓探索。 */
const PLANNER_TIMEOUT_MS = 180000
/** 规划阶段工具调用软预算（写进 prompt 约束 planner）。 */
const PLANNER_MAX_TOOL_CALLS = 12
/** 后台 job 的 kind 标识（jobs.start 使用）。 */
const JOB_KIND = 'pwr'
const JOB_OUTPUT_LIMIT_BYTES = 16384
const APPROVE_LABEL = '批准并执行'
const REJECT_LABEL = '取消'

/**
 * 默认角色配置（与 Config schema 的 default 保持一致）。
 *
 * 设计取舍（质量 × 降本）：
 * - planner  质量优先：a6c/claude-opus-5-5 负责读码、拆解、写验收标准。可换 a6/gemini-4-argon。
 * - worker   成本优先：deepseek-v4.1-flash-1017 是最便宜档（$0.036 / $0.5 per 1M），
 *            照计划干活，返工由 reviewer 驱动。可换 glm-5.3-flash 或 deepseek-v4.1-flash-1214。
 * - reviewer 长上下文审查：kimi-k3.1-pro 输入 $0.21，适合读大 diff；可换 gpt-6.3-astra
 *            （更严谨但约贵 40 倍）。
 */
const DEFAULT_CONFIG = Object.freeze({
  planner: { provider: 'a6c', model: 'claude-opus-5-5' },
  worker: { provider: 'a6', model: 'deepseek-v4.1-flash-1017' },
  reviewer: { provider: 'a6', model: 'kimi-k3.1-pro' },
  maxRounds: 2,
  requireApproval: false,
  forcePipeline: false,
  forceOnSubagent: false,
})

/** 规划子代理的结构化输出（裸 JSON Schema 子集，交给 startActivation 校验）。 */
const PLAN_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    kind: { type: 'string', enum: ['change', 'readonly', 'reply'] },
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
    notes: { type: 'string' },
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

/**
 * 工具结构化返回值（DSH 作者 DSL，见 schema.ts 的 ValueSchemaSpec）。
 * 两种形状：started（后台 job 已启动）或 completed（旧宿主无 jobs 服务时的同步回退结果）。
 */
const RESULT_SCHEMA = {
  oneOf: [
    {
      type: 'object',
      additionalProperties: false,
      properties: {
        kind: { type: 'string', required: true, const: 'started' },
        jobId: { type: 'string', required: true },
      },
    },
    {
      type: 'object',
      additionalProperties: false,
      properties: {
        kind: { type: 'string', required: true, const: 'completed' },
        verdict: { type: 'string', enum: ['pass', 'fail', 'error'], required: true },
        rounds: { type: 'integer', required: true },
        plan_summary: { type: 'string', required: true },
        plan: { type: 'json', required: true },
        worker_reports: { type: 'array', items: { type: 'json' }, required: true },
        reviews: { type: 'array', items: { type: 'json' }, required: true },
        final_issues: { type: 'array', items: { type: 'string' } },
        notes: { type: 'string' },
      },
    },
  ],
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
    planner: normalizeRole('planner', readLive(raw.planner), DEFAULT_CONFIG.planner),
    worker: normalizeRole('worker', readLive(raw.worker), DEFAULT_CONFIG.worker),
    reviewer: normalizeRole('reviewer', readLive(raw.reviewer), DEFAULT_CONFIG.reviewer),
    maxRounds: clampInt(readLive(raw.maxRounds) ?? DEFAULT_CONFIG.maxRounds, ROUNDS_MIN, ROUNDS_MAX),
    requireApproval: readLive(raw.requireApproval) === true,
    forcePipeline: readLive(raw.forcePipeline) === true,
    forceOnSubagent: readLive(raw.forceOnSubagent) === true,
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
    kind: 'completed',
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

function childSpec(ctx, { label, nickname, prompt, agentOptions, parent, signal, outputSchema }) {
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
  return spec
}

function plannerPrompt(task, attempt, rejection) {
  const budget = attempt > 1 ? Math.max(4, Math.floor(PLANNER_MAX_TOOL_CALLS / 2)) : PLANNER_MAX_TOOL_CALLS
  const lines = [
    '你是软件工程师团队里的**方案设计者**。你只做规划，不落笔改代码。',
    '',
    '## 任务',
    task,
    '',
    '## 工作要求',
    `1. 只读预算：最多 ${budget} 次工具调用，用完立即提交。只允许读任务里点名的文件/目录，以及 \`git status --short\`、\`git diff --stat\` 这类概览命令；禁止 Get-ChildItem -Recurse、全仓 rg/grep、遍历 node_modules 或 .git。任务没点名文件时，最多看一眼项目根目录一层列表，拿不准的写进 risks。`,
    '2. 方案必须可机械执行：每一步写清动作、目标文件、具体改动点。',
    '3. files_to_modify 只列真正要改的文件（相对路径）；确需新增文件也写进去；只读/答复类任务可为空数组。',
    '4. verify_commands 给出可复制执行的验证命令（构建、测试、lint、类型检查，按本项目实际工具链）；纯答复任务可为空数组，但此时 notes 必须非空。',
    '5. acceptance_criteria 逐条可判定（能被 reviewer 用命令或读码核实）；没有可验证内容时给空数组。',
    '6. 说明主要风险。方案尽量小：只解决任务本身，不做无关重构。',
    '7. 不要修改任何文件。',
    '8. 用 kind 标明任务类型：change=需要改代码/文档；readonly=只读验证或调查；reply=只需口头答复（如「收到」），此时 steps 仍至少给一条「直接回复」。',
    '',
    '## 输出（必须调用 structured_output 工具一次提交，不要只用文字回答）',
    '示例：{"kind":"change","summary":"…","files_to_modify":["a.js"],"steps":[{"action":"edit","file":"a.js","detail":"…"}],"verify_commands":["npm test"],"acceptance_criteria":["…"],"risks":["…"],"notes":""}',
  ]
  if (attempt > 1) {
    lines.push('', '## 上次提交未通过', rejection, '请直接调用 structured_output 提交完整 JSON，不要继续探索。')
  }
  return lines.join('\n')
}

function validatePlan(plan) {
  const problems = []
  if (plan === null || typeof plan !== 'object') problems.push('structured 不是对象')
  else {
    const kind = typeof plan.kind === 'string' && plan.kind !== '' ? plan.kind : 'change'
    if (!['change', 'readonly', 'reply'].includes(kind)) problems.push(`kind 取值非法：${kind}`)
    if (nonEmpty(plan.summary) === undefined) problems.push('summary 为空')
    if (!Array.isArray(plan.steps) || plan.steps.length === 0) problems.push('steps 为空')
    if (kind === 'change' && asArrayOfString(plan.files_to_modify).length === 0) problems.push('kind=change 但 files_to_modify 为空')
    if (asArrayOfString(plan.verify_commands).length === 0 && nonEmpty(plan.notes) === undefined) {
      problems.push('verify_commands 为空时必须用 notes 说明验证方式或原因')
    }
  }
  return problems
}

/** 当前已配置的 LLM provider id 列表，用于失败提示里给出可切换项。 */
function providerIds(ctx) {
  try {
    const llm = typeof ctx.get === 'function' ? ctx.get('llm') : undefined
    const list = llm?.listProviders?.() ?? []
    return list.map(provider => provider?.id).filter(id => typeof id === 'string' && id !== '')
  } catch {
    return []
  }
}

function routeNote(ctx, role, roleCfg) {
  const ids = providerIds(ctx)
  return `当前路由 ${roleCfg?.provider}/${roleCfg?.model}（角色 ${role}）；可用 provider：${ids.length > 0 ? ids.join('、') : '（无法列举）'}`
}

/**
 * 归类上游失败，决定是否重试。
 * - 402/余额不足：不重试，立即失败；
 * - 流空闲超时/调用超时：planner 与 reviewer 各可重试一次，worker 不自动重放（可能已改了一半文件）；
 * - 图片超预算：不重试，透传原始诊断。
 */
function classifyFailure(role, info) {
  const raw = `${info?.diagnostic ?? ''}\n${info?.output ?? ''}`
  const text = raw.toLowerCase()
  if (/402|insufficient[ _-]?balance|quota/.test(text)) return { kind: 'quota', label: '402/余额不足', raw, retryable: false }
  if (/stream idle timeout|idle timeout/.test(text)) return { kind: 'stream-idle', label: '模型流空闲超时', raw, retryable: role !== 'worker' }
  if (/image budget|images exceed|exceed[s]? the .*image/.test(text)) return { kind: 'image-budget', label: '图片超出路由预算', raw, retryable: false }
  if (/timeout|timed out|etimedout/.test(text)) return { kind: 'timeout', label: '调用超时', raw, retryable: role !== 'worker' }
  return { kind: 'other', label: info?.stopReason ?? 'error', raw, retryable: false }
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
    return { approved: false, note: 'requireApproval 已开启，但 userQuestions 服务不可用；按未批准处理' }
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
      return { approved: false, note: '用户未作答（已跳过）；按未批准处理，不进入执行' }
    }
    return {
      approved: false,
      note: `用户未批准计划（选择：${selected.join('/') || '自定义输入'}${nonEmpty(item?.custom) ? ` — ${item.custom}` : ''}）`,
    }
  } catch (error) {
    return {
      approved: false,
      note: `requireApproval 确认失败（${error?.code ?? error?.message ?? 'unknown'}）；按未批准处理`,
    }
  }
}

/** 把一次流水线终态结果渲染成给根代理看的紧凑文本（也是后台 job 的 result 正文）。 */
function renderCompletedText(value) {
  const lines = [`verdict=${value.verdict} 轮数=${value.rounds}`]
  if (value.plan_summary) lines.push(`规划摘要：${clip(value.plan_summary, 400)}`)
  const planKind = typeof value?.plan?.kind === 'string' ? value.plan.kind : undefined
  if (planKind) lines.push(`任务类型：${planKind}`)
  const filesToModify = asArrayOfString(value?.plan?.files_to_modify)
  if (filesToModify.length > 0) lines.push(`计划改动文件：${filesToModify.join('、')}`)
  const workerReports = Array.isArray(value.worker_reports) ? value.worker_reports : []
  for (const report of workerReports) {
    const round = report?.round ?? '?'
    lines.push(`· 第 ${round} 轮执行：${clip(report?.summary ?? '(无摘要)', 200)}`)
    const changed = asArrayOfString(report?.files_changed)
    if (changed.length > 0) lines.push(`  改动：${changed.join('、')}`)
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
  if (value.notes) lines.push(`备注：${clip(value.notes, 600)}`)
  return lines.join('\n')
}

function renderResult(args, value) {
  if (value && value.kind === 'started') {
    const jobId = value.jobId
    const lines = [
      `已启动后台流水线 jobId=${jobId}（规划 → 执行 → 验收在后台运行，本调用已返回）。`,
      '- 不要再次调用 plan_worker_review，也不要自己动手改文件或代替 worker/reviewer。',
      `- 等待完成通知（完成后会自动唤醒），或调用 job_output({ job_id: "${jobId}", wait: true }) 取最终 verdict 与报告；job_list 可看进度。`,
      '- 用户要求停止时用 job_kill({ job_id: jobId, reason: "…" })。',
      '- verdict=pass 才可向用户交付；fail/error 时如实汇报 final_issues 与备注。',
    ]
    return [{ type: 'text', text: lines.join('\n') }]
  }
  return [{ type: 'text', text: renderCompletedText(value) }]
}

// ───────────────────────── 三级模型设置：持久化与 RPC ─────────────────────────

const ROLE_KEYS = ['planner', 'worker', 'reviewer']
const RPC_ENDPOINTS = ['plan-worker-review/state', 'plan-worker-review/save', 'plan-worker-review/reset']

function defaultSettingsPath() {
  if (nonEmpty(process.env.DSH_PLAN_WORKER_REVIEW_SETTINGS)) return process.env.DSH_PLAN_WORKER_REVIEW_SETTINGS
  const profileDir = nonEmpty(process.env.DSH_PROFILE_DIR)
    || path.join(os.homedir(), '.dsh', 'profiles', nonEmpty(process.env.DSH_PROFILE) ?? 'desktop')
  return path.join(profileDir, 'plan-worker-review.settings.json')
}

/** 只接受三个角色各自的 provider/model 两个非空字符串，忽略未知字段。 */
function sanitizeOverrides(raw) {
  const out = {}
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out
  for (const role of ROLE_KEYS) {
    const value = raw[role]
    if (!value || typeof value !== 'object') continue
    const provider = nonEmpty(value.provider)
    const model = nonEmpty(value.model)
    if (provider !== undefined && model !== undefined && provider.length <= 200 && model.length <= 200) {
      out[role] = { provider, model }
    }
  }
  if (typeof raw.maxRounds === 'number' && Number.isFinite(raw.maxRounds)) {
    out.maxRounds = clampInt(raw.maxRounds, ROUNDS_MIN, ROUNDS_MAX)
  }
  if (typeof raw.requireApproval === 'boolean') out.requireApproval = raw.requireApproval
  if (typeof raw.forcePipeline === 'boolean') out.forcePipeline = raw.forcePipeline
  if (typeof raw.forceOnSubagent === 'boolean') out.forceOnSubagent = raw.forceOnSubagent
  return out
}

function loadOverrides(file) {
  try {
    if (!existsSync(file)) return {}
    return sanitizeOverrides(JSON.parse(readFileSync(file, 'utf8')))
  } catch {
    return {}
  }
}

function fileStamp(file) {
  try {
    const st = statSync(file)
    return `${st.mtimeMs}:${st.size}`
  } catch {
    return ''
  }
}

function persistOverrides(file, overrides) {
  mkdirSync(path.dirname(file), { recursive: true })
  const temp = `${file}.tmp-${process.pid}`
  writeFileSync(temp, `${JSON.stringify({ version: 1, ...overrides }, null, 2)}\n`, 'utf8')
  renameSync(temp, file)
}

function mergeConfig(base, overrides) {
  return {
    planner: overrides.planner ?? base.planner,
    worker: overrides.worker ?? base.worker,
    reviewer: overrides.reviewer ?? base.reviewer,
    maxRounds: overrides.maxRounds ?? base.maxRounds,
    requireApproval: overrides.requireApproval ?? base.requireApproval,
    forcePipeline: overrides.forcePipeline ?? base.forcePipeline,
    forceOnSubagent: overrides.forceOnSubagent ?? base.forceOnSubagent,
  }
}

/** 读取宿主已配置的 LLM provider 与模型目录，供标签页下拉选择。 */
async function catalogFor(ctx) {
  const llm = typeof ctx.get === 'function' ? ctx.get('llm') : undefined
  if (!llm || typeof llm.listProviders !== 'function') return []
  let providers = []
  try {
    providers = llm.listProviders() ?? []
  } catch {
    return []
  }
  const rows = await Promise.all(providers.map(async provider => {
    if (!provider || typeof provider.id !== 'string') return null
    let models = []
    try {
      const listed = typeof llm.listModels === 'function' ? await llm.listModels(provider.id) : []
      models = (Array.isArray(listed) ? listed : [])
        .filter(model => model && typeof model.id === 'string' && model.id.length > 0)
        .map(model => ({ id: model.id, name: typeof model.name === 'string' && model.name ? model.name : model.id }))
        .filter((model, index, all) => all.findIndex(other => other.id === model.id) === index)
    } catch {
      models = []
    }
    return { id: provider.id, name: typeof provider.name === 'string' && provider.name ? provider.name : provider.id, models }
  }))
  return rows.filter(Boolean)
}

function createRpcFetchHandler(handle, endpoint) {
  return async request => {
    // 这是 connection.fetch 的精确路由：Host 已在分派前完成认证与 owner 校验，
    // 不再对重建后的 Request 二次 admit（该请求不携带浏览器原始凭据）。
    if (request.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase() !== 'application/json') {
      return new Response('Expected application/json.', { status: 415 })
    }
    let message
    try {
      message = await request.json()
    } catch {
      return new Response('Invalid JSON.', { status: 400 })
    }
    if (!message || typeof message !== 'object' || Array.isArray(message)
      || Object.keys(message).some(key => !['type', 'rpcId', 'method', 'payload'].includes(key))
      || message.type !== 'client-request' || typeof message.rpcId !== 'string' || !message.rpcId
      || message.method !== endpoint || !Object.hasOwn(message, 'payload')) {
      return new Response('Invalid RPC envelope.', { status: 400 })
    }
    const result = await handle(endpoint, message.payload)
    return new Response(JSON.stringify({ type: 'server-response', rpcId: message.rpcId, result }), {
      status: 200,
      headers: { 'content-type': 'application/json; charset=utf-8' },
    })
  }
}

/**
 * 识别「明确要求走三级流水线」的用户消息。只认句首的动作指令，普通问答、
 * 对插件行为的吐槽（例如「为什么没调用」「让三级代理强制调用」）不触发。
 */
function normalizeTriggerText(text) {
  return String(text ?? '').normalize('NFKC').toLowerCase().replace(/[\s\u3000·•・._\-—–:：,，、。.!！?？"'“”‘’()（）\[\]【】`~]/g, '')
}

export function isPipelineInvocationTrigger(text) {
  const value = normalizeTriggerText(text)
  if (!value) return false
  if (/^(?:请|现在|立刻|马上|直接|继续|务必|必须|只)*(?:调用|启动|运行|执行|使用|用|走)(?:一下)?(?:tools)?planwork(?:er)?review/.test(value)) return true
  if (/^(?:请|现在|立刻|马上|直接|继续|务必|必须|只)*(?:调用|启动|运行|执行|使用|走)(?:一下)?三级(?:代理|模型|流水线)/.test(value)) return true
  return false
}

function actualUserMessageText(event) {
  if (!event || event.type !== 'user/message') return undefined
  const data = event.data
  if (!data || (data.role !== undefined && data.role !== 'user') || data.source?.kind !== 'user') return undefined
  const content = data.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map(part => typeof part === 'string' ? part : (typeof part?.text === 'string' ? part.text : '')).join('\n')
}

function isRootAgent(agent) {
  const session = agent?.session
  if (!session) return false
  if (session.origin === 'subagent' || session.header?.origin === 'subagent') return false
  return (session.header?.delegationDepth ?? 0) === 0
}

function agentRunState(agent) {
  const status = agent?.status
  if (typeof status === 'string') return status
  return status?.kind ?? status?.state
}

function isSubagentDelegationTool(name) {
  return typeof name === 'string' && (name === 'subagent' || name.startsWith('subagent_'))
}

export function apply(ctx, config = {}) {
  const readBase = () => {
    const current = ctx.fiber?.effectiveConfig
    if (current && typeof current === 'object') return normalizeConfig(current)
    return normalizeConfig(config)
  }
  const settingsFile = defaultSettingsPath()
  let overrides = loadOverrides(settingsFile)
  let overridesStamp = fileStamp(settingsFile)

  // 每次调用都读取 volatile 配置并叠加标签页保存的值；保存后下一次调用立即生效。
  // 设置文件被外部修改（手工编辑或另一次保存）时按 mtime/size 重新读取，避免用旧的缓存配置。
  const getConfig = () => {
    const stamp = fileStamp(settingsFile)
    if (stamp !== overridesStamp) {
      overrides = loadOverrides(settingsFile)
      overridesStamp = stamp
    }
    return mergeConfig(readBase(), overrides)
  }
  const forcedInvocation = new Map()
  /** 每个根代理当前在跑的后台流水线（agentId → { jobId, controller, finished }）。 */
  const activeJobs = new Map()
  const releaseInactiveArmed = (cfg) => {
    for (const [agentId, armed] of forcedInvocation) {
      if (armed.trigger === 'forcePipeline' && !cfg.forcePipeline) forcedInvocation.delete(agentId)
      else if (armed.trigger === 'subagent' && !cfg.forceOnSubagent) forcedInvocation.delete(agentId)
    }
  }
  const armedNotice = (agent) => {
    const armed = agent ? forcedInvocation.get(agent.id) : undefined
    if (!armed) return undefined
    const source = String(armed.source ?? '').replace(/\s+/g, ' ').trim().slice(0, 180)
    const origin = armed.trigger === 'subagent'
      ? '已启用调用子代理时强制流水线，请改用 plan_worker_review'
      : armed.trigger === 'forcePipeline'
        ? '「强制流水线」已开启，当前回合的每条真实用户消息都必须交由三级流水线处理'
        : '用户已明确要求启动三级流水线'
    const quote = source ? `（用户原话：「${source}」）` : ''
    return `宿主硬性拦截：${origin}${quote}。在当前回合，你必须先调用 plan_worker_review 完成用户请求，不能用 ${armed.attempted ?? '其它工具'} 自行开工、改代码或绕过。PTC 中请直接执行：const r = await tools.plan_worker_review({ task: '把用户请求整理为自包含任务：目标、涉及文件、约束、验收标准', max_rounds: 2 }); inspect(r); 完成后由流水线里的规划、执行、验收子代理干活；只有它返回后才可继续其它工具。`
  }

  const snapshot = async () => ({
    settings: getConfig(),
    defaults: readBase(),
    catalog: await catalogFor(ctx),
    customized: Object.keys(overrides).length > 0,
  })

  const handleRpc = async (endpoint, payload) => {
    try {
      if (endpoint === 'plan-worker-review/state') return { ok: true, value: await snapshot() }
      if (endpoint === 'plan-worker-review/reset') {
        try {
          if (existsSync(settingsFile)) unlinkSync(settingsFile)
        } catch (error) {
          if (error?.code !== 'ENOENT') throw error
        }
        overrides = {}
        overridesStamp = fileStamp(settingsFile)
        releaseInactiveArmed(getConfig())
        return { ok: true, value: await snapshot() }
      }
      if (endpoint === 'plan-worker-review/save') {
        const input = payload && typeof payload === 'object' && payload.settings && typeof payload.settings === 'object'
          ? payload.settings
          : undefined
        if (!input) throw new Error('缺少要保存的 settings')
        for (const role of ROLE_KEYS) {
          const value = input[role]
          if (!value || nonEmpty(value.provider) === undefined || nonEmpty(value.model) === undefined) {
            throw new Error(`角色 ${role} 必须同时选择 provider 与 model`)
          }
        }
        const base = readBase()
        const next = sanitizeOverrides({
          planner: input.planner,
          worker: input.worker,
          reviewer: input.reviewer,
          maxRounds: input.maxRounds ?? base.maxRounds,
          requireApproval: input.requireApproval ?? base.requireApproval,
          forcePipeline: input.forcePipeline ?? base.forcePipeline,
          forceOnSubagent: input.forceOnSubagent ?? base.forceOnSubagent,
        })
        persistOverrides(settingsFile, next)
        overrides = next
        overridesStamp = fileStamp(settingsFile)
        releaseInactiveArmed(getConfig())
        return { ok: true, value: await snapshot() }
      }
      return { ok: false, error: { code: 'plan-worker-review/not-found', message: `未知接口：${endpoint}` } }
    } catch (error) {
      return { ok: false, error: { code: 'plan-worker-review/failed', message: error?.message ?? String(error) } }
    }
  }

  const connection = typeof ctx.get === 'function' ? ctx.get('connection') : undefined
  if (connection?.fetch?.register) {
    const removers = RPC_ENDPOINTS.map(endpoint => connection.fetch.register({
      path: `/api/${endpoint}`,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: createRpcFetchHandler(handleRpc, endpoint),
    }))
    if (typeof ctx.effect === 'function') {
      ctx.effect(() => () => {
        for (const remove of removers) {
          try {
            remove?.()
          } catch {
            // 卸载阶段单个路由清理失败不阻塞其它清理。
          }
        }
      })
    }
  }

  const tool = defineTool({
    name: 'plan_worker_review',
    description: [
      '受控三段式流水线：贵模型规划（读码出方案 + 验收标准）→ 便宜模型执行（照方案改代码）→ 独立模型验收（只读核对 diff、跑验证命令，必要时打回返工）。',
      '本工具调用后立即返回 jobId，流水线在后台 job 中运行（不占用本次 tool call）；完成后宿主会发完成通知并唤醒，或主动用 job_output({ job_id, wait: true }) 取最终 verdict 与报告，job_list 看进度，job_kill 取消。',
      '适合中等以上复杂度的代码或文档任务：跨多文件改动、有明确验收标准、值得先想清楚再动手。',
      '简单任务（单文件小改、一次性问答、纯解释）不要用它：它要串三次模型调用，慢且贵。',
      '只有根代理能调用，子代理内的嵌套调用会被拒绝。三个角色的模型在会话顶部「三级模型」标签页中设置，保存后下一次调用立即生效。',
      '启动后不要再次调用本工具，也不要自己动手改文件或代替 worker/reviewer；等流水线结束拿到 verdict：pass 才可交付，fail/error 如实汇报 final_issues。',
      '强制路由：当用户消息以「调用 PLAN · WORK · REVIEW」「调用 plan_worker_review」或「调用三级模型/三级代理」等明确指令开头，或已在「三级模型」标签页开启「强制流水线」时，根代理必须直接调用本工具（PTC 中是 tools.plan_worker_review），不得先运行 pwsh、读写文件、脚本或其它工具自行开工；宿主会硬性拦截其它工具。',
      '调用子代理时强制流水线：第二个开关「调用子代理时强制流水线」（forceOnSubagent，默认关闭）开启时，正常任务不干预；根代理一旦尝试调用 subagent、subagent_fork 或任意 subagent_* 工具，宿主 guard 会硬性拦截并返回「已启用调用子代理时强制流水线，请改用 plan_worker_review」，此后该回合其它普通工具也被拦，直到实际调用 plan_worker_review 或回合结束。forcePipeline=true 时直接强制优先，无需等待子代理调用。',
    ].join('\n'),
    guidance: {
      section: 'tool:plan_worker_review:forced-routing',
      order: 'TOOL_SUBAGENT',
      text: '【三级模型强制路由】当用户在「三级模型」标签页开启「强制流水线」时，根代理收到的每条新的真实用户消息都必须交给 plan_worker_review：把用户请求整理成自包含的 task，并直接调用 plan_worker_review（PTC 中为 await tools.plan_worker_review({ task, max_rounds })，再 inspect 结果）。「调用子代理时强制流水线」（forceOnSubagent，默认关闭）开启时，正常任务不干预；根代理一旦尝试调用 subagent、subagent_fork 或任意 subagent_* 工具，宿主 guard 会硬性拦截并返回「已启用调用子代理时强制流水线，请改用 plan_worker_review」，此后该回合其它普通工具也被拦，直到实际调用 plan_worker_review 或回合结束。两个开关同时开启时，forcePipeline=true 的直接强制优先，无需等待子代理调用。未开启直接强制时，用户以「调用 PLAN · WORK · REVIEW」「调用 plan_worker_review」「调用三级模型/三级代理/三级流水线」等指令开头也同样强制。在此之前不得使用 pwsh、read、edit、写脚本或其它工具自行完成任务；宿主 guard 会拒绝并返回明确原因。调用后立即返回 jobId、流水线在后台运行：不要重复调用，也不要自己改文件；等待完成通知或调用 job_output({ job_id, wait: true }) 取最终 verdict 与报告，再向用户汇报或继续其它工作。',
    },
    parameters: {
      task: {
        type: 'string',
        required: true,
        description: '要完成的任务描述。写清目标、涉及文件/模块、约束与验收期望；planner 会自己去读代码确认现状（只读、有工具调用预算）。',
      },
      max_rounds: {
        type: 'number',
        description: `执行-验收最多几轮，1..${ROUNDS_MAX}，缺省用当前设置（${getConfig().maxRounds}）。验收通过即提前结束。`,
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
      forcedInvocation.delete(parent.id)
      const liveCfg = getConfig()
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

      const jobs = typeof ctx.get === 'function' ? ctx.get('jobs') : undefined
      if (jobs === undefined || typeof jobs.start !== 'function') {
        // 旧宿主无 jobs 服务：退回同步执行（会占住本次 tool call）。
        return await executePipeline(ctx, parent, task, maxRounds, exec.signal, liveCfg, { onProgress: () => {} })
      }

      // 同一个根代理同一时间只保留一条在跑：重复调用直接返回已有 jobId，避免叠跑。
      const existing = activeJobs.get(parent.id)
      if (existing !== undefined && !existing.finished) {
        return { kind: 'started', jobId: existing.jobId }
      }

      const controller = new AbortController()
      const entry = { jobId: undefined, controller, finished: false }
      const toolCall = typeof exec.callId === 'string' && exec.callId !== ''
        ? { callId: exec.callId, rootCallId: typeof exec.rootCallId === 'string' && exec.rootCallId !== '' ? exec.rootCallId : exec.callId }
        : undefined
      let jobId
      try {
        jobId = jobs.start({
          kind: JOB_KIND,
          label: `三级流水线：${clip(task, 60)}`,
          owner: parent.id,
          ...(toolCall === undefined ? {} : { toolCall }),
          outputLimitBytes: JOB_OUTPUT_LIMIT_BYTES,
          run: (job) => {
            const onProgress = (line) => {
              try {
                job.updateProgress(line)
              } catch {
                // 进度只是展示，写入失败不影响流水线。
              }
            }
            const settle = (result) => {
              entry.finished = true
              if (activeJobs.get(parent.id) === entry) activeJobs.delete(parent.id)
              return {
                status: 'completed',
                detail: `verdict=${result.verdict} 轮数=${result.rounds}`,
                result: renderCompletedText(result),
              }
            }
            const fail = (error) => {
              entry.finished = true
              if (activeJobs.get(parent.id) === entry) activeJobs.delete(parent.id)
              return {
                status: 'failed',
                detail: clip(String(error?.message ?? error), 300),
              }
            }
            // 后台运行：executePipeline 自己兜住所有异常并返回结构化结果（含 aborted → verdict=error）。
            const done = executePipeline(ctx, parent, task, maxRounds, controller.signal, liveCfg, { onProgress })
              .then(settle, fail)
            return {
              cancel: (reason) => {
                try {
                  controller.abort(reason ?? '用户取消了三级流水线')
                } catch {
                  // abort 幂等。
                }
              },
              done,
            }
          },
        })
      } catch (error) {
        throw new Error(`plan_worker_review 启动后台 job 失败：${error?.message ?? String(error)}`)
      }
      entry.jobId = jobId
      activeJobs.set(parent.id, entry)
      return { kind: 'started', jobId }
    },
  })

  ctx.tools.register(tool)

  // 确定性强制路由：明确触发后，根代理在真正调用流水线前只能发起 run_code，
  // 且 run_code 必须引用 tools.plan_worker_review；其它顶层或嵌套工具调用均被拒绝。
  if (typeof ctx.tools.guard === 'function') {
    const disposeGuard = ctx.tools.guard((execution) => {
      const agent = execution.agent
      if (!agent || !isRootAgent(agent)) return undefined
      if (execution.name === 'plan_worker_review') {
        forcedInvocation.delete(agent.id)
        return undefined
      }
      const armed = forcedInvocation.get(agent.id)
      if (armed) {
        if (execution.name === 'run_code') {
          const code = execution.arguments?.code
          if (typeof code === 'string' && code.includes('plan_worker_review')) return undefined
        }
        armed.attempted = execution.name
        return armedNotice(agent)
      }
      const cfg = getConfig()
      if (cfg.forceOnSubagent && isSubagentDelegationTool(execution.name)) {
        forcedInvocation.set(agent.id, {
          trigger: cfg.forcePipeline ? 'forcePipeline' : 'subagent',
          source: '',
          armedAt: Date.now(),
          attempted: execution.name,
        })
        return armedNotice(agent)
      }
      return undefined
    })
    if (typeof ctx.effect === 'function') ctx.effect(() => disposeGuard)
  }

  if (typeof ctx.on === 'function') {
    ctx.on('session/event', (session, event) => {
      const agents = typeof ctx.get === 'function' ? ctx.get('agents') : undefined
      const agent = agents?.get?.(session?.id)
      if (!agent || !isRootAgent(agent)) return
      if (event?.type === 'turn/end') {
        forcedInvocation.delete(agent.id)
        return
      }
      const text = actualUserMessageText(event)
      if (text === undefined) return
      const cfg = getConfig()
      if (cfg.forcePipeline) forcedInvocation.set(agent.id, { trigger: 'forcePipeline', source: text, armedAt: Date.now() })
      else if (isPipelineInvocationTrigger(text)) forcedInvocation.set(agent.id, { trigger: 'prefix', source: text, armedAt: Date.now() })
      else if (forcedInvocation.get(agent.id)?.trigger === 'subagent' && cfg.forceOnSubagent) return
      else forcedInvocation.delete(agent.id)
    }, { global: true })
  }

  // 热重载后接管已经跑偏的进行中会话：只看最后一条真实用户消息是否以触发指令开头。
  try {
    const agents = typeof ctx.get === 'function' ? ctx.get('agents') : undefined
    for (const agent of agents?.list?.() ?? []) {
      if (!isRootAgent(agent)) continue
      const runState = agentRunState(agent)
      if (runState && runState !== 'running') continue
      const events = agent.session?.ownEvents?.() ?? []
      for (let i = events.length - 1; i >= 0; i--) {
        const text = actualUserMessageText(events[i])
        if (text === undefined) continue
        const cfg = getConfig()
        if (cfg.forcePipeline) forcedInvocation.set(agent.id, { trigger: 'forcePipeline', source: text, armedAt: Date.now() })
        else if (isPipelineInvocationTrigger(text)) forcedInvocation.set(agent.id, { trigger: 'prefix', source: text, armedAt: Date.now() })
        break
      }
    }
  } catch {
    // 扫描只用于热重载接续；个别会话读取失败不影响新消息的强制路由。
  }
}

/**
 * 三段式流水线核心：规划（校验失败重试）→ 可选人工确认 → 执行 ↔ 验收循环。
 * parent 是实际派生角色的根代理；角色模型取自「三级模型」标签页保存的配置。
 */
async function executePipeline(ctx, parent, task, maxRounds, signal, liveCfg, hooks = {}) {
  const onProgress = typeof hooks.onProgress === 'function' ? hooks.onProgress : () => {}
  const notes = []
  const workerReports = []
  const reviews = []
  let planSummary = ''
  let plan = {}
  let planJson = ''
  let approvalAgent = parent
  try {
    approvalAgent = ctx.subagents.rootOf(parent) ?? parent
  } catch {
    // 无法解析根代理时保留 parent；确认失败会在 askPlanApproval 内按未批准处理。
  }

  const finish = (verdict, rounds, issues, extra = {}) => ({
    kind: 'completed',
    verdict,
    rounds,
    plan_summary: planSummary,
    plan,
    worker_reports: workerReports,
    reviews,
    final_issues: issues,
    notes: notes.join('\n'),
    ...extra,
  })

  const describeFailure = (info, cls) => {
    const raw = nonEmpty(cls?.raw) ?? nonEmpty(info?.diagnostic) ?? nonEmpty(info?.output) ?? ''
    return `（${cls?.label ?? info?.stopReason ?? 'error'}${raw ? `：${clip(raw, 300)}` : ''}）`
  }

  try {
    notes.push(`角色路由：${routeNote(ctx, 'planner', liveCfg.planner)}；${routeNote(ctx, 'worker', liveCfg.worker)}；${routeNote(ctx, 'reviewer', liveCfg.reviewer)}`)
    onProgress('规划：等待方案设计模型')

    // ── 1. 规划：读码 → 结构化方案（校验失败重试一次；超时/流中断可重试一次；402 不重试）
    let planResult = null
    let rejection = ''
    for (let attempt = 1; attempt <= PLANNER_ATTEMPTS; attempt++) {
      if (signal?.aborted === true) throw signal.reason ?? new Error('流水线被取消')
      onProgress(attempt === 1 ? '规划：方案设计模型正在读码' : '规划：重试方案设计')
      const attemptTimeout = AbortSignal.timeout(PLANNER_TIMEOUT_MS)
      const attemptSignal = typeof AbortSignal.any === 'function'
        ? AbortSignal.any([signal, attemptTimeout])
        : attemptTimeout
      let attemptResult
      try {
        attemptResult = await runChild(
          ctx,
          childSpec(ctx, {
            label: '方案设计',
            nickname: childName('plan', attempt),
            prompt: plannerPrompt(task, attempt, rejection),
            agentOptions: liveCfg.planner,
            parent,
            signal: attemptSignal,
            outputSchema: PLAN_SCHEMA,
          }),
        )
      } catch (error) {
        if (signal?.aborted === true) throw error
        attemptResult = { ok: false, stopReason: 'error', diagnostic: String(error?.message ?? error), output: '', name: 'plan' }
      }
      if (signal?.aborted === true) {
        notes.push('流水线被取消（规划阶段）')
        return finish('error', 0, ['调用被取消'])
      }
      if (!attemptResult.ok) {
        const info = { diagnostic: attemptResult.diagnostic, output: attemptResult.output, stopReason: attemptResult.stopReason }
        const cls = attemptTimeout.aborted && classifyFailure('planner', info).kind === 'other'
          ? { kind: 'timeout', label: `规划超时（${Math.round(PLANNER_TIMEOUT_MS / 1000)}s）`, raw: '', retryable: true }
          : classifyFailure('planner', info)
        notes.push(`第 ${attempt} 次规划失败 — ${describeFailure(info, cls)}；${routeNote(ctx, 'planner', liveCfg.planner)}`)
        if (cls.retryable && attempt < PLANNER_ATTEMPTS) continue
        if (cls.kind === 'quota' || cls.kind === 'image-budget') notes.push('该失败类型不可重试，流水线终止')
        return finish('error', 0, [`规划失败：${cls.label}`])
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
      notes.push('规划未产出可用方案，流水线终止')
      return finish('error', 0, ['规划未产出可用方案'])
    }

    plan = planResult
    planSummary = typeof plan.summary === 'string' ? plan.summary : ''
    planJson = JSON.stringify(plan, null, 2)
    const planKind = ['change', 'readonly', 'reply'].includes(plan.kind) ? plan.kind : 'change'

    // ── 2. 可选人工确认
    if (liveCfg.requireApproval) {
      onProgress('等待用户确认计划')
      const approval = await askPlanApproval(ctx, approvalAgent, signal, planSummary, planJson)
      notes.push(approval.note)
      if (!approval.approved) {
        return finish('fail', 0, ['用户未批准计划，未进入执行阶段'])
      }
    }

    // ── reply 类任务：无需执行与验收
    if (planKind === 'reply') {
      notes.push('规划判定 kind=reply：不需要执行与验收，直接结束')
      return finish('pass', 0, [])
    }

    // ── 3. 执行 ↔ 验收 循环
    let verdict = 'fail'
    let finalIssues = []
    let round = 0
    for (round = 1; round <= maxRounds; round += 1) {
      if (signal?.aborted === true) throw signal.reason ?? new Error('流水线被取消')
      onProgress(`第 ${round}/${maxRounds} 轮：执行模型改代码`)

      const workerResult = await runChild(
        ctx,
        childSpec(ctx, {
          label: `执行第${round}轮`,
          nickname: childName('worker', round),
          prompt: workerPrompt(task, planJson, finalIssues),
          agentOptions: liveCfg.worker,
          parent,
          signal,
          outputSchema: WORKER_SCHEMA,
        }),
      )
      if (!workerResult.ok) {
        const info = { diagnostic: workerResult.diagnostic, output: workerResult.output, stopReason: workerResult.stopReason }
        const cls = classifyFailure('worker', info)
        notes.push(`第 ${round} 轮执行失败 — ${describeFailure(info, cls)}；${routeNote(ctx, 'worker', liveCfg.worker)}`)
        if (cls.retryable) notes.push('执行阶段可能已产生部分文件改动，不自动重放；请查看工作区 diff 后人工决定是否重跑')
        verdict = 'error'
        finalIssues = [`执行子代理异常结束：${cls.label}`]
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
      onProgress(`第 ${round}/${maxRounds} 轮：验收模型核对 diff 与验收标准`)

      let reviewResult
      for (let reviewAttempt = 1; reviewAttempt <= 2; reviewAttempt++) {
        if (signal?.aborted === true) throw signal.reason ?? new Error('流水线被取消')
        reviewResult = await runChild(
          ctx,
          childSpec(ctx, {
            label: `验收第${round}轮`,
            nickname: childName('review', round * 10 + reviewAttempt),
            prompt: reviewerPrompt(task, planJson, workerReports[workerReports.length - 1]),
            agentOptions: liveCfg.reviewer,
            parent,
            signal,
            outputSchema: REVIEW_SCHEMA,
          }),
        )
        if (reviewResult.ok) break
        const info = { diagnostic: reviewResult.diagnostic, output: reviewResult.output, stopReason: reviewResult.stopReason }
        const cls = classifyFailure('reviewer', info)
        notes.push(`第 ${round} 轮验收失败（第 ${reviewAttempt} 次）— ${describeFailure(info, cls)}；${routeNote(ctx, 'reviewer', liveCfg.reviewer)}`)
        if (cls.retryable && reviewAttempt < 2) {
          onProgress(`第 ${round}/${maxRounds} 轮：验收模型重试一次`)
          continue
        }
        break
      }
      if (!reviewResult.ok) {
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

    return finish(verdict, reviews.length, finalIssues)
  } catch (error) {
    const aborted = signal?.aborted === true
    notes.push(
      aborted
        ? '流水线被取消（job_kill 或调用方中止）'
        : `流水线异常：${error?.message ?? String(error)}`,
    )
    const result = emptyResult('error', reviews.length, planSummary, plan, notes.join('\n'), {
      workerReports,
      reviews,
      finalIssues: [aborted ? '调用被取消' : String(error?.message ?? error)],
    })
    return result
  }
}