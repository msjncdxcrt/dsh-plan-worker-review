window.__ModuleLoader__.load({
  id: 'dsh-plan-worker-review',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useMemo, useState } = React
    const NS = 'plan-worker-review'
    let rpcConnection

    const ROLE_META = [
      { key: 'planner', index: '01', title: '方案设计', tag: '规划者', desc: '读代码、确认现状、产出可执行方案与验收标准。' },
      { key: 'worker', index: '02', title: '具体执行', tag: '执行者', desc: '按方案修改代码或文档，并汇报改动了什么、跑了哪些验证。' },
      { key: 'reviewer', index: '03', title: '独立验收', tag: '验收者', desc: '对照方案与验收标准核查改动和验证结果，必要时打回返工。' },
    ]

    const CSS = `
.pwr-view{height:100%;overflow:auto;color:var(--dsw-alias-label-primary,#1f2328);scrollbar-gutter:stable}
.pwr-wrap{max-width:900px;margin:0 auto;padding:26px 26px 48px;box-sizing:border-box}
.pwr-head{display:flex;align-items:flex-start;justify-content:space-between;gap:20px;margin-bottom:20px}
.pwr-eyebrow{font-size:11px;font-weight:700;letter-spacing:.12em;text-transform:uppercase;color:var(--dsw-alias-state-business-primary,#4f7cff);margin-bottom:7px}
.pwr-title{margin:0;font-size:22px;line-height:1.3;font-weight:680;letter-spacing:-.01em}
.pwr-sub{margin:7px 0 0;font-size:13px;line-height:1.65;color:var(--dsw-alias-label-secondary,#6b7280);max-width:670px}
.pwr-state{flex:none;display:inline-flex;align-items:center;gap:6px;margin-top:3px;padding:4px 10px;border-radius:999px;font-size:12px;line-height:1.4;white-space:nowrap;border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.22));color:var(--dsw-alias-label-secondary,#6b7280);background:var(--dsw-alias-bg-layer-1,rgba(127,127,127,.06))}
.pwr-state[data-kind="saved"]{color:var(--dsw-alias-state-business-primary,#4f7cff);border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary,#4f7cff) 32%,transparent)}
.pwr-state[data-kind="dirty"]{color:var(--dsw-alias-state-warning-primary,#b7791f);border-color:color-mix(in srgb,var(--dsw-alias-state-warning-primary,#b7791f) 32%,transparent)}
.pwr-state[data-kind="error"]{color:var(--dsw-alias-state-error-primary,#d14343);border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary,#d14343) 32%,transparent)}
.pwr-dot{width:6px;height:6px;border-radius:50%;background:currentColor;flex:none}
.pwr-flow{display:flex;align-items:center;gap:8px;margin:0 0 16px;padding:9px 12px;border-radius:10px;background:var(--dsw-alias-bg-layer-1,rgba(127,127,127,.06));border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.18));font-size:12px;color:var(--dsw-alias-label-secondary,#6b7280);flex-wrap:wrap}
.pwr-flow b{font-weight:620;color:var(--dsw-alias-label-primary,#1f2328)}
.pwr-flow-arrow{opacity:.48}
.pwr-force-card{display:flex;align-items:center;justify-content:space-between;gap:18px;margin:0 0 12px;padding:15px 17px;border-radius:13px;border:1px solid color-mix(in srgb,var(--dsw-alias-state-business-primary,#4f7cff) 30%,var(--dsw-alias-border-l2,rgba(127,127,127,.20)));background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#4f7cff) 5%,var(--dsw-alias-bg-layer-1,rgba(127,127,127,.045)))}
.pwr-force-title{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.pwr-force-title strong{font-size:14.5px;font-weight:660}
.pwr-force-copy p{margin:4px 0 0;font-size:12px;line-height:1.65;color:var(--dsw-alias-label-secondary,#6b7280)}
.pwr-tag.on{color:var(--dsw-alias-state-business-primary,#4f7cff);border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary,#4f7cff) 30%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#4f7cff) 10%,transparent)}
.pwr-switch{appearance:none;flex:none;position:relative;width:46px;height:26px;padding:0;border-radius:999px;border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.32));background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.13));cursor:pointer;transition:background .16s ease,border-color .16s ease}
.pwr-switch-knob{position:absolute;top:3px;left:3px;width:18px;height:18px;border-radius:50%;background:#fff;box-shadow:0 1px 3px rgba(0,0,0,.26);transition:transform .16s ease}
.pwr-switch.on{background:var(--dsw-alias-state-business-primary,#4f7cff);border-color:transparent}
.pwr-switch.on .pwr-switch-knob{transform:translateX(20px)}
.pwr-switch:focus-visible{outline:2px solid color-mix(in srgb,var(--dsw-alias-state-business-primary,#4f7cff) 52%,transparent);outline-offset:2px}
.pwr-switch:disabled{opacity:.5;cursor:not-allowed}
.pwr-options{margin-top:12px}
.pwr-options-grid{display:grid;grid-template-columns:minmax(150px,.55fr) minmax(220px,1.45fr);gap:14px;align-items:end}
.pwr-check{display:flex;align-items:center;gap:8px;min-height:36px;font-size:12.5px;font-weight:560;cursor:pointer;color:var(--dsw-alias-label-primary,#1f2328)}
.pwr-check input{width:15px;height:15px;accent-color:var(--dsw-alias-state-business-primary,#4f7cff);cursor:pointer}
.pwr-check-note{display:block;margin:2px 0 0 23px;font-size:11.5px;line-height:1.5;color:var(--dsw-alias-label-tertiary,#8b93a1)}
.pwr-cards{display:flex;flex-direction:column;gap:12px}
.pwr-card{border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.20));border-radius:13px;background:var(--dsw-alias-bg-layer-1,rgba(127,127,127,.045));padding:15px 17px 16px;box-shadow:0 1px 0 rgba(0,0,0,.02);transition:border-color .16s ease,box-shadow .16s ease}
.pwr-card:focus-within{border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary,#4f7cff) 46%,var(--dsw-alias-border-l2,rgba(127,127,127,.2)));box-shadow:0 0 0 3px color-mix(in srgb,var(--dsw-alias-state-business-primary,#4f7cff) 9%,transparent)}
.pwr-card-head{display:flex;align-items:center;gap:11px;margin-bottom:12px}
.pwr-index{flex:none;width:34px;height:34px;display:grid;place-items:center;border-radius:9px;background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#4f7cff) 11%,transparent);color:var(--dsw-alias-state-business-primary,#4f7cff);font-size:12px;font-weight:730;font-variant-numeric:tabular-nums;letter-spacing:.02em}
.pwr-card-title{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.pwr-card-title strong{font-size:14.5px;font-weight:650;line-height:1.4}
.pwr-tag{font-size:11px;font-weight:560;line-height:1.4;padding:2px 7px;border-radius:5px;color:var(--dsw-alias-label-secondary,#6b7280);background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.10));border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.14))}
.pwr-card-desc{margin:3px 0 0;font-size:12px;line-height:1.55;color:var(--dsw-alias-label-secondary,#6b7280)}
.pwr-fields{display:grid;grid-template-columns:minmax(120px,.72fr) minmax(180px,1.28fr);gap:10px}
.pwr-field{min-width:0}
.pwr-label{display:block;margin:0 0 5px 2px;font-size:11px;line-height:1.4;font-weight:580;letter-spacing:.025em;color:var(--dsw-alias-label-secondary,#6b7280)}
.pwr-select{appearance:auto;width:100%;height:36px;box-sizing:border-box;padding:0 10px;border-radius:8px;border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.22));background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.075));color:var(--dsw-alias-label-primary,#1f2328);font:inherit;font-size:12.5px;line-height:1.4;cursor:pointer;outline:none;transition:border-color .14s ease,background .14s ease}
.pwr-select:hover:not(:disabled){border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary,#4f7cff) 36%,var(--dsw-alias-border-l2,rgba(127,127,127,.22)))}
.pwr-select:focus-visible{border-color:var(--dsw-alias-state-business-primary,#4f7cff);box-shadow:0 0 0 2px color-mix(in srgb,var(--dsw-alias-state-business-primary,#4f7cff) 16%,transparent)}
.pwr-select:disabled{opacity:.58;cursor:default}
.pwr-empty{padding:18px;border:1px dashed var(--dsw-alias-border-l2,rgba(127,127,127,.3));border-radius:10px;font-size:12.5px;line-height:1.7;color:var(--dsw-alias-label-secondary,#6b7280)}
.pwr-message{margin-top:12px;padding:9px 12px;border-radius:9px;font-size:12.5px;line-height:1.6;word-break:break-word;color:var(--dsw-alias-label-secondary,#6b7280);background:var(--dsw-alias-bg-layer-1,rgba(127,127,127,.06));border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.16))}
.pwr-message[data-kind="error"]{color:var(--dsw-alias-state-error-primary,#d14343);border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary,#d14343) 28%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#d14343) 6%,transparent)}
.pwr-message[data-kind="saved"]{color:var(--dsw-alias-state-business-primary,#4f7cff);border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary,#4f7cff) 24%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#4f7cff) 6%,transparent)}
.pwr-foot{display:flex;align-items:center;justify-content:space-between;gap:14px;margin-top:17px;padding-top:15px;border-top:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.16));flex-wrap:wrap}
.pwr-hint{font-size:11.5px;line-height:1.6;color:var(--dsw-alias-label-tertiary,#8b93a1);max-width:540px}
.pwr-actions{display:flex;align-items:center;gap:8px;flex:none}
.pwr-btn{appearance:none;height:34px;padding:0 14px;border-radius:8px;font:inherit;font-size:12.5px;font-weight:590;line-height:1;cursor:pointer;white-space:nowrap;border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.24));background:transparent;color:var(--dsw-alias-label-primary,#1f2328);transition:opacity .14s ease,background .14s ease,border-color .14s ease}
.pwr-btn:hover:not(:disabled){background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.09))}
.pwr-btn.primary{background:var(--dsw-alias-state-business-primary,#4f7cff);border-color:transparent;color:#fff}
.pwr-btn.primary:hover:not(:disabled){background:var(--dsw-alias-state-business-primary,#4f7cff);opacity:.88}
.pwr-btn:focus-visible{outline:2px solid color-mix(in srgb,var(--dsw-alias-state-business-primary,#4f7cff) 52%,transparent);outline-offset:2px}
.pwr-btn:disabled{opacity:.45;cursor:not-allowed}
.pwr-skeleton{height:112px;border-radius:13px;background:linear-gradient(100deg,var(--dsw-alias-bg-layer-1,rgba(127,127,127,.04)) 30%,var(--dsw-alias-bg-layer-2,rgba(127,127,127,.10)) 50%,var(--dsw-alias-bg-layer-1,rgba(127,127,127,.04)) 70%);background-size:300% 100%;animation:pwr-shimmer 1.5s ease infinite;margin-bottom:12px}
@keyframes pwr-shimmer{0%{background-position:100% 0}100%{background-position:0 0}}
@media (prefers-reduced-motion:reduce){.pwr-skeleton,.pwr-switch,.pwr-switch-knob{animation:none;transition:none}.pwr-card,.pwr-select,.pwr-btn{transition:none}}
@media (max-width:620px){.pwr-wrap{padding:18px 15px 36px}.pwr-head{flex-direction:column;gap:8px}.pwr-fields,.pwr-options-grid{grid-template-columns:1fr}.pwr-foot{align-items:flex-start;flex-direction:column}.pwr-actions{width:100%;justify-content:flex-end}}
`

    function roleSettings(settings) {
      const out = {}
      for (const role of ROLE_META) {
        const value = settings && settings[role.key]
        out[role.key] = { provider: value?.provider ?? '', model: value?.model ?? '' }
      }
      return out
    }

    function sameRoles(a, b) {
      return ROLE_META.every(role => a?.[role.key]?.provider === b?.[role.key]?.provider && a?.[role.key]?.model === b?.[role.key]?.model)
    }

    function settingsDraft(settings) {
      return {
        ...roleSettings(settings),
        maxRounds: settings?.maxRounds ?? 2,
        requireApproval: settings?.requireApproval === true,
        forcePipeline: settings?.forcePipeline === true,
        forceOnSubagent: settings?.forceOnSubagent === true,
      }
    }

    function sameDraft(a, b) {
      return sameRoles(a, b) && a?.maxRounds === b?.maxRounds && a?.requireApproval === b?.requireApproval && a?.forcePipeline === b?.forcePipeline && a?.forceOnSubagent === b?.forceOnSubagent
    }

    async function rpc(name, payload) {
      if (!rpcConnection || typeof rpcConnection.rpc?.call !== 'function') {
        throw new Error('宿主连接服务不可用')
      }
      let signal
      if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') signal = AbortSignal.timeout(20000)
      const result = await rpcConnection.rpc.call('/api', `${NS}/${name}`, payload, signal)
      if (!result || result.ok !== true) throw new Error(result?.error?.message || '请求失败')
      return result.value
    }

    function savedNotice(settings) {
      const direct = settings?.forcePipeline === true
      const onSubagent = settings?.forceOnSubagent === true
      if (direct && onSubagent) return '已保存。强制流水线已开启：此后每条新的用户消息都会直接自动走三级流水线，无需任何调用前缀，并优先于子代理触发；同时已开启调用子代理时强制流水线：根代理一旦尝试调用 subagent / subagent_fork / subagent_*，会被拦截并提示改用 plan_worker_review，本回合其它工具也被拦，直到实际调用 plan_worker_review 或回合结束。'
      if (direct) return '已保存。强制流水线已开启：此后每条新的用户消息都会直接自动走三级流水线，无需任何调用前缀，并优先于子代理触发。'
      if (onSubagent) return '已保存。调用子代理时强制流水线已开启：正常任务不干预；根代理一旦尝试调用 subagent / subagent_fork / subagent_*，会被拦截并提示改用 plan_worker_review，本回合其它工具也被拦，直到实际调用 plan_worker_review 或回合结束。'
      return '已保存。下一次调用 plan_worker_review 时会使用这组三级模型；普通消息不会被自动拦截。'
    }

    function modelOptions(catalog, providerId, currentModel) {
      const provider = catalog.find(item => item.id === providerId)
      const models = provider?.models ? [...provider.models] : []
      if (currentModel && !models.some(model => model.id === currentModel)) models.unshift({ id: currentModel, name: currentModel })
      return models
    }

    function OptionList(items) {
      return items.map(item => h('option', { key: item.id, value: item.id }, item.label))
    }

    function ModelSettingsView() {
      const [server, setServer] = useState(null)
      const [draft, setDraft] = useState(null)
      const [loading, setLoading] = useState(true)
      const [saving, setSaving] = useState(false)
      const [busyAction, setBusyAction] = useState('')
      const [notice, setNotice] = useState({ kind: 'idle', text: '' })

      const applyServer = useCallback((value, kind, text) => {
        setServer(value)
        setDraft(settingsDraft(value.settings))
        setNotice({ kind, text })
      }, [])

      const load = useCallback(async () => {
        setLoading(true)
        setNotice({ kind: 'idle', text: '' })
        try {
          const value = await rpc('state', {})
          applyServer(value, 'idle', '')
        } catch (error) {
          setNotice({ kind: 'error', text: `读取设置失败：${error?.message ?? String(error)}` })
        } finally {
          setLoading(false)
        }
      }, [applyServer])

      useEffect(() => { void load() }, [load])

      const catalog = server?.catalog ?? []
      const savedDraft = useMemo(() => settingsDraft(server?.settings), [server])
      const dirty = draft !== null && !sameDraft(draft, savedDraft)
      const stateKind = loading ? 'loading' : notice.kind === 'error' ? 'error' : saving ? 'saving' : dirty ? 'dirty' : server?.customized ? 'saved' : 'default'
      const stateText = loading ? '正在读取…' : saving ? '正在保存…' : dirty ? '有未保存的修改' : notice.kind === 'error' ? '需要处理' : server?.customized ? '已保存 · 自定义配置' : '插件默认配置'

      const updateRole = (roleKey, field, value) => {
        setDraft(previous => {
          const next = { ...previous, [roleKey]: { ...previous[roleKey], [field]: value } }
          if (field === 'provider') {
            const options = modelOptions(catalog, value, '')
            next[roleKey].model = options[0]?.id ?? ''
          }
          return next
        })
        if (notice.kind === 'error') setNotice({ kind: 'idle', text: '' })
      }

      const updateOption = (key, value) => {
        setDraft(previous => ({ ...previous, [key]: value }))
        if (notice.kind === 'error') setNotice({ kind: 'idle', text: '' })
      }

      const save = async () => {
        if (!draft || saving) return
        setSaving(true)
        setBusyAction('save')
        setNotice({ kind: 'idle', text: '正在保存并应用到流水线…' })
        try {
          const value = await rpc('save', { settings: draft })
          applyServer(value, 'saved', savedNotice(value.settings))
        } catch (error) {
          setNotice({ kind: 'error', text: `保存失败：${error?.message ?? String(error)}` })
        } finally {
          setSaving(false)
          setBusyAction('')
        }
      }

      const reset = async () => {
        if (saving) return
        setSaving(true)
        setBusyAction('reset')
        setNotice({ kind: 'idle', text: '正在恢复插件默认值…' })
        try {
          const value = await rpc('reset', {})
          applyServer(value, 'saved', '已恢复插件默认配置，自定义覆盖已清除。')
        } catch (error) {
          setNotice({ kind: 'error', text: `恢复默认失败：${error?.message ?? String(error)}` })
        } finally {
          setSaving(false)
          setBusyAction('')
        }
      }

      const header = h('div', { className: 'pwr-head' },
        h('div', null,
          h('div', { className: 'pwr-eyebrow' }, 'PLAN · WORK · REVIEW'),
          h('h1', { className: 'pwr-title' }, '三级模型'),
          h('p', { className: 'pwr-sub' }, '为方案设计、具体执行、独立验收分别指定模型，并可分别控制直接强制、调用子代理时强制、返工轮数和执行前确认。保存后直接作用于 plan_worker_review，不依赖任何代理预设。'),
        ),
        h('span', { className: 'pwr-state', 'data-kind': stateKind, role: 'status', 'aria-live': 'polite' },
          h('span', { className: 'pwr-dot', 'aria-hidden': 'true' }), stateText),
      )

      const flow = h('div', { className: 'pwr-flow', 'aria-label': '流水线顺序' },
        h('b', null, '规划者'), '读码定方案', h('span', { className: 'pwr-flow-arrow', 'aria-hidden': 'true' }, '→'),
        h('b', null, '执行者'), '照方案动手', h('span', { className: 'pwr-flow-arrow', 'aria-hidden': 'true' }, '→'),
        h('b', null, '验收者'), '独立核对证据', h('span', { className: 'pwr-flow-arrow', 'aria-hidden': 'true' }, '→'),
        h('b', null, '通过 / 返工'),
      )

      let body
      if (loading) {
        body = h('div', { 'aria-label': '正在加载模型设置' }, h('div', { className: 'pwr-skeleton' }), h('div', { className: 'pwr-skeleton' }), h('div', { className: 'pwr-skeleton' }))
      } else if (!draft) {
        body = h('div', { className: 'pwr-empty' },
          h('div', null, notice.text || '没有读到插件设置。请确认宿主插件 dsh-plan-worker-review 已启用，然后重试。'),
          h('div', { style: { marginTop: '12px' } },
            h('button', { type: 'button', className: 'pwr-btn', onClick: () => void load(), disabled: saving }, '重新读取')),
        )
      } else {
        const cards = ROLE_META.map(role => {
          const value = draft[role.key] ?? { provider: '', model: '' }
          const providers = catalog.map(item => ({ id: item.id, label: item.name && item.name !== item.id ? `${item.id} · ${item.name}` : item.id }))
          if (value.provider && !providers.some(item => item.id === value.provider)) providers.unshift({ id: value.provider, label: value.provider })
          const models = modelOptions(catalog, value.provider, value.model).map(item => ({ id: item.id, label: item.name && item.name !== item.id ? `${item.id} · ${item.name}` : item.id }))
          if (value.model && !models.some(item => item.id === value.model)) models.unshift({ id: value.model, label: value.model })
          return h('section', { className: 'pwr-card', key: role.key, 'aria-labelledby': `pwr-title-${role.key}` },
            h('div', { className: 'pwr-card-head' },
              h('span', { className: 'pwr-index', 'aria-hidden': 'true' }, role.index),
              h('div', null,
                h('div', { className: 'pwr-card-title' }, h('strong', { id: `pwr-title-${role.key}` }, role.title), h('span', { className: 'pwr-tag' }, role.tag)),
                h('p', { className: 'pwr-card-desc' }, role.desc),
              ),
            ),
            h('div', { className: 'pwr-fields' },
              h('div', { className: 'pwr-field' },
                h('label', { className: 'pwr-label', htmlFor: `pwr-provider-${role.key}` }, '模型来源（Provider）'),
                h('select', {
                  className: 'pwr-select', id: `pwr-provider-${role.key}`, value: value.provider, disabled: saving,
                  onChange: event => updateRole(role.key, 'provider', event.target.value),
                }, providers.length === 0 ? h('option', { value: '' }, '暂无可用 Provider') : OptionList(providers, value.provider)),
              ),
              h('div', { className: 'pwr-field' },
                h('label', { className: 'pwr-label', htmlFor: `pwr-model-${role.key}` }, '模型（Model）'),
                h('select', {
                  className: 'pwr-select', id: `pwr-model-${role.key}`, value: value.model, disabled: saving || models.length === 0,
                  onChange: event => updateRole(role.key, 'model', event.target.value),
                }, models.length === 0 ? h('option', { value: '' }, '请先选择有模型的 Provider') : OptionList(models, value.model)),
              ),
            ),
          )
        })
        const forceCard = h('section', { className: 'pwr-force-card', 'aria-labelledby': 'pwr-force-title' },
          h('div', { className: 'pwr-force-copy' },
            h('div', { className: 'pwr-force-title' },
              h('strong', { id: 'pwr-force-title' }, '强制流水线'),
              h('span', { className: `pwr-tag${draft.forcePipeline ? ' on' : ''}` }, draft.forcePipeline ? '已开启' : '未开启'),
            ),
            h('p', null, '开启后，每条新的用户消息都会自动走「规划 → 执行 → 独立验收」，不需要再说「调用 PLAN · WORK · REVIEW」。宿主会拦截根代理自行开工的其它工具，直到它真正调用 plan_worker_review。'),
          ),
          h('button', {
            type: 'button', role: 'switch', 'aria-checked': draft.forcePipeline, 'aria-label': '强制流水线', title: draft.forcePipeline ? '点击关闭：不再直接强制每条新用户消息' : '点击开启：每条新用户消息自动走三级流水线',
            className: `pwr-switch${draft.forcePipeline ? ' on' : ''}`, disabled: saving, onClick: () => updateOption('forcePipeline', !draft.forcePipeline),
          }, h('span', { className: 'pwr-switch-knob', 'aria-hidden': 'true' })),
        )
        const forceSubagentCard = h('section', { className: 'pwr-force-card', 'aria-labelledby': 'pwr-force-subagent-title' },
          h('div', { className: 'pwr-force-copy' },
            h('div', { className: 'pwr-force-title' },
              h('strong', { id: 'pwr-force-subagent-title' }, '调用子代理时强制流水线'),
              h('span', { className: `pwr-tag${draft.forceOnSubagent ? ' on' : ''}` }, draft.forceOnSubagent ? '已开启' : '未开启'),
            ),
            h('p', null, '开启后正常任务不干预；根代理一旦尝试调用 subagent / subagent_fork / subagent_* 委派工具，会被硬性拦截并进入强制状态，提示改用 plan_worker_review，本回合其它工具也被拦直至调用 plan_worker_review 或回合结束。'),
          ),
          h('button', {
            type: 'button', role: 'switch', 'aria-checked': draft.forceOnSubagent, 'aria-label': '调用子代理时强制流水线', title: draft.forceOnSubagent ? '点击关闭：不再拦截委派工具' : '点击开启：根代理尝试调用子代理时改走三级流水线',
            className: `pwr-switch${draft.forceOnSubagent ? ' on' : ''}`, disabled: saving, onClick: () => updateOption('forceOnSubagent', !draft.forceOnSubagent),
          }, h('span', { className: 'pwr-switch-knob', 'aria-hidden': 'true' })),
        )
        const optionsCard = h('section', { className: 'pwr-card pwr-options', 'aria-labelledby': 'pwr-options-title' },
          h('div', { className: 'pwr-card-head' },
            h('span', { className: 'pwr-index', 'aria-hidden': 'true' }, '04'),
            h('div', null,
              h('div', { className: 'pwr-card-title' }, h('strong', { id: 'pwr-options-title' }, '运行选项'), h('span', { className: 'pwr-tag' }, '流水线策略')),
              h('p', { className: 'pwr-card-desc' }, '限制执行与验收的返工次数，并决定动手前是否需要你确认方案。'),
            ),
          ),
          h('div', { className: 'pwr-options-grid' },
            h('div', { className: 'pwr-field' },
              h('label', { className: 'pwr-label', htmlFor: 'pwr-max-rounds' }, '最大执行-验收轮数'),
              h('select', { className: 'pwr-select', id: 'pwr-max-rounds', value: String(draft.maxRounds), disabled: saving, onChange: event => updateOption('maxRounds', Number(event.target.value)) },
                ...[1, 2, 3, 4, 5].map(n => h('option', { key: n, value: String(n) }, `${n} 轮`))),
            ),
            h('div', { className: 'pwr-field' },
              h('label', { className: 'pwr-check' },
                h('input', { type: 'checkbox', checked: draft.requireApproval, disabled: saving, onChange: event => updateOption('requireApproval', event.target.checked) }),
                '执行前确认计划'),
              h('small', { className: 'pwr-check-note' }, '开启后，规划完成会先请你批准，再让执行者修改文件。'),
            ),
          ),
        )
        body = h(React.Fragment, null,
          flow,
          forceCard,
          forceSubagentCard,
          catalog.length === 0 ? h('div', { className: 'pwr-empty', style: { marginBottom: '12px' } }, '暂时没有从宿主读取到 LLM 模型目录。当前选择仍会显示；待模型配置加载后可点“重新读取”刷新下拉选项。') : null,
          h('div', { className: 'pwr-cards' }, ...cards),
          optionsCard,
          notice.text ? h('div', { className: 'pwr-message', 'data-kind': notice.kind === 'error' ? 'error' : notice.kind === 'saved' ? 'saved' : 'idle', role: notice.kind === 'error' ? 'alert' : undefined }, notice.text) : null,
          h('div', { className: 'pwr-foot' },
            h('div', { className: 'pwr-hint' }, '保存按当前 DSH profile 持久化。模型修改只影响之后发起的 plan_worker_review 调用，不改变主会话或其他子代理的模型；两个强制开关分别持久化：「强制流水线」从下一条新的用户消息开始生效，「调用子代理时强制流水线」从下一次子代理调用尝试起生效。'),
            h('div', { className: 'pwr-actions' },
              h('button', { type: 'button', className: 'pwr-btn', onClick: () => void load(), disabled: saving, title: '重新读取宿主模型目录和已保存设置' }, '重新读取'),
              h('button', { type: 'button', className: 'pwr-btn', onClick: () => void reset(), disabled: saving || loading }, busyAction === 'reset' ? '恢复中…' : '恢复默认'),
              h('button', { type: 'button', className: 'pwr-btn primary', onClick: () => void save(), disabled: saving || loading || !dirty, title: !dirty ? '没有需要保存的修改' : '保存并立即应用' }, busyAction === 'save' ? '保存中…' : '保存设置'),
            ),
          ),
        )
      }

      return h('div', { className: 'pwr-view' },
        h('style', null, CSS),
        h('div', { className: 'pwr-wrap' }, header, body),
      )
    }

    return {
      name: NS,
      inject: ['slots', 'connection'],
      apply(ctx) {
        rpcConnection = ctx.get ? ctx.get('connection') : ctx.connection
        const slots = ctx.get ? ctx.get('slots') : ctx.slots
        if (!slots || typeof slots.inject !== 'function' || typeof slots.register !== 'function') return
        slots.inject('conversation.view', () => slots.register({
          name: 'conversation.view',
          id: 'plan-worker-review',
          order: 20,
          label: () => '三级模型',
        }, ModelSettingsView))
      },
    }
  },
})
