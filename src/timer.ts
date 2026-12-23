import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'

export function installTimer(pi: ExtensionAPI) {
  let ticker: ReturnType<typeof setInterval> | undefined
  let start = 0
  function clear() {
    clearInterval(ticker)
    ticker = undefined
  }
  function show(ctx: ExtensionContext, text?: string) {
    if (ctx.hasUI) ctx.ui.setStatus('cna-wait', text)
  }
  function finish(ctx: ExtensionContext, label: string) {
    if (!ticker) return
    clear()
    show(ctx, `${label} ${((performance.now() - start) / 1000).toFixed(1)}s`)
  }
  pi.on('before_provider_request', (_, ctx) => {
    clear()
    if (!ctx.hasUI) return
    start = performance.now()
    let displayed = -1
    const update = () => {
      const elapsed = Math.floor((performance.now() - start) / 1000)
      if (elapsed === displayed) return
      displayed = elapsed
      show(ctx, `等待输出 ${elapsed}s`)
    }
    update()
    ticker = setInterval(update, 100)
    ticker.unref()
  })
  pi.on('message_update', ({ assistantMessageEvent: e }, ctx) => {
    if (!ticker) return
    if (e.type === 'toolcall_start' || e.type === 'toolcall_end' ||
        ('delta' in e && e.delta.length > 0)) finish(ctx, '首输出')
  })
  pi.on('message_end', ({ message: m }, ctx) => {
    if (m.role !== 'assistant') return
    const output = m.content.some(c => c.type === 'toolCall' ||
      (c.type === 'text' ? c.text.length : c.thinking.length))
    finish(ctx, output ? '首输出' : m.stopReason === 'error' ? '失败' :
      m.stopReason === 'aborted' ? '取消' : '无输出')
  })
  pi.on('agent_settled', (e, ctx) => finish(ctx, e.aborted ? '取消' : '无输出'))
  pi.on('session_shutdown', (_, ctx) => {
    clear()
    show(ctx)
  })
}
