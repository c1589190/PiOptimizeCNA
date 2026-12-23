import type { AgentBeforeSettleEvent, ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'
import { setTimeout as sleep } from 'node:timers/promises'

export function transient(error: string, status?: number) {
  if (/insufficient.quota|billing|余额|鉴权|content.policy|content.filter|审核|context.length|maximum input|invalid.api.key|authentication|permission denied|invalid_request_error/i.test(error)) return false
  const code = status && status >= 400 ? status : Number(error.match(/^(?:.*?API error \()?([45]\d\d)\b/i)?.[1])
  if (code >= 400 && code < 500) return code === 408 || code === 429
  if (/model_not_found/i.test(error)) return code === 503 && /no available channel/i.test(error)
  return [500, 502, 503, 504].includes(code) ||
    /UND_ERR_(BODY_TIMEOUT|HEADERS_TIMEOUT|CONNECT_TIMEOUT|SOCKET)|ECONNRESET|ETIMEDOUT|EAI_AGAIN|request timed out|upstream (response stream was interrupted|HTTP\/2 stream failed)/i.test(error)
}

export function retryAfter(value?: string) {
  if (!value) return 0
  const seconds = Number(value)
  if (Number.isFinite(seconds)) return Date.now() + Math.max(0, seconds * 1000)
  return Date.parse(value) || 0
}

// Preserve the append-only transcript. Omit only consecutive failed responses
// from the next request, never a successful tool call or its result.
export function resumeDrafts(event: AgentBeforeSettleEvent) {
  const entries = [...event.entries]
  const projected = event.context.contextEntries
  for (let i = projected.length - 1; i >= 0; i--) {
    const { sourceEntry, messages } = projected[i]
    if (!messages.length) continue
    const last = messages.at(-1)!
    if (last.role === 'user' || last.role === 'toolResult') return entries
    if (last.role !== 'assistant' || last.stopReason !== 'error' ||
        sourceEntry.type !== 'message' || messages.length !== 1) return
    entries.push({ type: 'context_edit', targetId: sourceEntry.id, replacement: null })
  }
}

const limit = 20
const windowMs = 30 * 60_000
export function installRecovery(pi: ExtensionAPI) {
  let enabled = true
  let stopped = false
  let waiting = false
  let immediate = false
  let attempts = 0
  let deadline = 0
  let total = 0
  let recovered = 0
  let status: number | undefined
  let earliest = 0
  let error = ''
  let generation = 0
  const show = (ctx: ExtensionContext, text?: string) => {
    if (ctx.hasUI) ctx.ui.setStatus('cna-retry', text)
  }
  function reset() {
    attempts = deadline = earliest = 0
    stopped = immediate = false
    error = ''
    status = undefined
  }
  pi.on('before_provider_request', (_, ctx) => {
    status = undefined
    earliest = 0
    error = ''
    show(ctx)
  })
  pi.on('after_provider_response', e => {
    status = e.status
    earliest = retryAfter(e.headers['retry-after'] ?? e.headers['Retry-After'])
  })
  pi.on('message_end', ({ message }, ctx) => {
    if (message.role !== 'assistant') return
    if (message.stopReason === 'error') {
      error = message.errorMessage ?? ''
      if (!deadline) deadline = performance.now() + windowMs
      return
    }
    if (attempts && message.stopReason !== 'aborted') {
      recovered++
      show(ctx, `已恢复 · 重试 ${attempts} 次`)
    }
    reset()
  })
  pi.on('agent_before_settle', async (event, ctx) => {
    if (event.outcome !== 'error' || event.continue || waiting || !deadline ||
        !transient(error, status) || event.context.pendingMessages.length) return
    const entries = resumeDrafts(event)
    if (!entries) return
    const token = generation
    const cancelled = () => token !== generation || stopped || !enabled || ctx.signal?.aborted || ctx.hasPendingMessages()
    if (cancelled()) return
    const delay = Math.min(120_000, 5000 * 2 ** attempts * (0.8 + Math.random() * 0.4))
    const due = performance.now() + delay
    waiting = true
    immediate = false
    const unsubscribe = ctx.hasUI ? ctx.ui.onTerminalInput(data => {
      if (data === '\x1b' || data === '\x1b[27u') stopped = true
      return undefined
    }) : undefined
    let previous = -1
    try {
      while (!cancelled()) {
        const now = performance.now()
        const remaining = Math.max(immediate ? 0 : due - now, earliest - Date.now())
        if (attempts >= limit || now + Math.max(remaining, 0) >= deadline) {
          show(ctx, '重试已达上限')
          return
        }
        if (remaining <= 0) {
          attempts++
          total++
          show(ctx)
          return { entries, continue: true }
        }
        const seconds = Math.ceil(remaining / 1000)
        if (seconds !== previous) {
          previous = seconds
          show(ctx, `重试 ${attempts + 1}/${limit} · ${seconds}s 后 · Esc 取消`)
        }
        await sleep(Math.min(remaining, 100))
      }
      if (token === generation) show(ctx)
    } finally {
      unsubscribe?.()
      waiting = false
    }
  })
  pi.on('agent_settled', () => reset())
  pi.on('session_shutdown', (_, ctx) => {
    generation++
    reset()
    total = recovered = 0
    show(ctx)
  })
  pi.registerCommand('retry', {
    description: '重试控制 [status|stats|stop|on|off]，无参数跳过当前退避',
    async handler(args, ctx) {
      switch (args.trim()) {
        case 'on': enabled = true; break
        case 'off': enabled = false; stopped = true; break
        case 'stop': stopped = true; break
        case '': immediate = true; break
        case 'status': case 'stats': break
        default: return ctx.ui.notify('用法 /retry [status|stats|stop|on|off]', 'warning')
      }
      ctx.ui.notify(`自动重试${enabled ? '开启' : '关闭'} · ${waiting && !stopped ? '退避中' : '无等待'} · 续接 ${total} 次 · 恢复 ${recovered} 次`)
    },
  })
}
