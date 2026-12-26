import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { StreamFn } from '@earendil-works/pi-agent-core'
import {
  compact, getAgentDir, getLatestCompactionEntry, SettingsManager,
  type ExtensionAPI, type ExtensionContext, type SessionBeforeCompactEvent,
} from '@earendil-works/pi-coding-agent'

// These routes can report default even when Priority accelerates generation.
const priorityMayReportDefault = new Set([
  'openai-codex/gpt-6.3-astra',
  'newapi/gpt-6.3-astra',
])

function loadModels(): Set<string> {
  const path = join(getAgentDir(), 'fast-models.json')
  try {
    const models: unknown = JSON.parse(readFileSync(path, 'utf8'))
    if (!Array.isArray(models) || !models.every(id => typeof id === 'string')) {
      throw new Error('应为 provider/model 字符串数组')
    }
    return new Set(models)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') console.warn(`无法读取 ${path}，Fast 不可用`)
    return new Set()
  }
}

function priorityRejected(error = '') {
  return /service[_ ]tier|priority tier/i.test(error) && /unsupported|not supported|not allowed|invalid|unknown|not available|不支持/i.test(error)
}

// Pi skips file lists from extension summaries. Carry ours forward even if this
// compaction runs with Fast off and Pi takes over again.
function restoreFileOps({ preparation, branchEntries }: SessionBeforeCompactEvent) {
  if (!preparation.previousSummary) return
  const previous = getLatestCompactionEntry(branchEntries)
  const details = previous?.details as { cnaFast?: boolean; readFiles?: string[]; modifiedFiles?: string[] } | undefined
  if (!previous?.fromHook || details?.cnaFast !== true) return
  if (Array.isArray(details.readFiles)) for (const file of details.readFiles) preparation.fileOps.read.add(file)
  if (Array.isArray(details.modifiedFiles)) for (const file of details.modifiedFiles) preparation.fileOps.edited.add(file)
}

export function installFast(pi: ExtensionAPI, models = loadModels()) {
  let active: string | undefined

  function eligible(model: ExtensionContext['model']) {
    if (!model || !/^gpt-\d/.test(model.id)) return
    if (model.api !== 'openai-codex-responses' && model.api !== 'openai-responses') return
    const key = `${model.provider}/${model.id}`
    return models.has(key) ? key : undefined
  }

  let pending = false
  const unavailable = new Set<string>()

  function reset(ctx: ExtensionContext, key = eligible(ctx.model)) {
    active = undefined
    pending = false
    ctx.ui.setStatus('cna-fast', !key || unavailable.has(key) ? 'Fast 不可用' : undefined)
  }

  function rejectFast(ctx: ExtensionContext, reason: string) {
    if (!active) return
    unavailable.add(active)
    reset(ctx)
    ctx.ui.notify(`Fast 不可用：${reason}，已关闭。可用 /fast on 重试。`, 'warning')
  }

  pi.registerCommand('fast', {
    description: '切换 GPT Fast 模式（/fast [on|off]）',
    handler: async (args, ctx) => {
      const arg = args.trim().toLowerCase()
      if (arg && arg !== 'on' && arg !== 'off') return ctx.ui.notify('用法：/fast [on|off]', 'warning')
      const key = eligible(ctx.model)
      if (!key) {
        reset(ctx)
        return ctx.ui.notify('Fast 不可用：当前模型未配置或接口不兼容', 'warning')
      }
      if (arg === 'off' || (!arg && active === key)) {
        reset(ctx)
        return ctx.ui.notify('Fast 已关闭', 'info')
      }
      if (active === key) return
      unavailable.delete(key)
      active = key
      ctx.ui.setStatus('cna-fast', 'Fast 待确认')
      ctx.ui.notify('下一次请求将尝试 Priority', 'info')
    },
  })

  pi.on('session_start', (_, ctx) => {
    unavailable.clear()
    reset(ctx)
  })
  pi.on('model_select', ({ model }, ctx) => {
    const key = eligible(model)
    if (!active || active !== key) reset(ctx, key)
  })
  function applyFast(payload: unknown, model: ExtensionContext['model']) {
    if (!active || active !== eligible(model)) return
    if (!payload || typeof payload !== 'object' || !('model' in payload) || payload.model !== model?.id) return
    return { ...payload, service_tier: 'priority' }
  }
  // Pi bypasses before_provider_request for summaries. Reuse its compactor
  // (including split turns), but give each summary stream our own payload hook.
  pi.on('session_before_compact', async (event, ctx) => {
    restoreFileOps(event)
    const { model } = ctx
    const key = active
    if (!model || !key || key !== eligible(model)) return
    const { preparation, customInstructions, signal } = event
    if (signal.aborted) return { cancel: true }
    try {
      const settings = SettingsManager.create(ctx.cwd, getAgentDir(), { projectTrusted: ctx.isProjectTrusted() })
      const provider = settings.getProviderRetrySettings()
      const streamSummary: StreamFn = async (target, context, options) => {
        signal.throwIfAborted()
        const request = {
          ...provider,
          // Pi maps a disabled idle timeout to the largest Node timer delay.
          timeoutMs: provider.timeoutMs ?? (settings.getHttpIdleTimeoutMs() || 2_147_483_647),
          websocketConnectTimeoutMs: settings.getWebSocketConnectTimeoutMs(),
          transport: settings.getTransport(),
          ...options,
        }
        const stream = ctx.modelRegistry.streamSimple(target, context, { ...request, onPayload: applyFast })
        const reply = await stream.result()
        signal.throwIfAborted()
        if (reply.stopReason !== 'error' || !priorityRejected(reply.errorMessage) || active !== key) return stream
        // Retry just the rejected part, not a successfully billed history summary.
        rejectFast(ctx, '上游拒绝 Priority')
        return ctx.modelRegistry.streamSimple(target, context, request)
      }
      // The registry resolves credentials at request time, including OAuth refreshes.
      const compaction = await compact(preparation, model, undefined, undefined, customInstructions,
        signal, ctx.thinkingLevel, streamSummary, undefined, settings.getRetrySettings())
      if (signal.aborted) return { cancel: true }
      const details = { ...compaction.details ?? {}, cnaFast: true }
      return { compaction: { ...compaction, details } }
    } catch (error) {
      // Throwing from an extension hook would start a second, unaccelerated compaction.
      if (!signal.aborted) ctx.ui.notify(`压缩失败：${error instanceof Error ? error.message : String(error)}`, 'error')
      return { cancel: true }
    }
  })
  pi.on('before_provider_request', ({ payload }, ctx) => {
    const request = applyFast(payload, ctx.model)
    pending = !!request
    if (pending) ctx.ui.setStatus('cna-fast', 'Fast 待确认')
    return request
  })
  pi.on('provider_stream_event', ({ provider, model, data }, ctx) => {
    if (!pending || active !== `${provider}/${model}` || active !== eligible(ctx.model)) return
    const event = data as { type?: string; response?: { service_tier?: unknown } } | null
    if (event?.type !== 'response.completed' && event?.type !== 'response.incomplete') return
    pending = false
    const tier = event.response?.service_tier
    const compatibleDefault = tier === 'default' && priorityMayReportDefault.has(active)
    if (tier === 'priority' || tier === 'fast' || compatibleDefault) ctx.ui.setStatus('cna-fast', 'Fast')
    else if (tier === 'default' || tier === 'flex' || tier === 'scale') rejectFast(ctx, `上游返回 ${tier}`)
    else ctx.ui.setStatus('cna-fast', 'Fast 未确认')
  })
  pi.on('message_end', ({ message }, ctx) => {
    if (!pending || message.role !== 'assistant' || active !== `${message.provider}/${message.model}`) return
    pending = false
    if (priorityRejected(message.errorMessage)) {
      rejectFast(ctx, '上游拒绝 Priority')
    } else ctx.ui.setStatus('cna-fast', 'Fast 未确认')
  })
  return applyFast
}
