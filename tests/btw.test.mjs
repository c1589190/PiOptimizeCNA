import test from 'node:test'
import assert from 'node:assert/strict'
import { Input, TuiAltScreen, VStack } from '@earendil-works/pi-tui'
import { SideChat, installBtw } from '../src/btw.ts'

function fixture() {
  const requests = []
  const parent = [
    {role: 'user', content: '主任务'},
    {role: 'assistant', content: [{type: 'text', text: '主回答'}, {type: 'thinking', thinking: 'private'}]},
    {role: 'toolResult', content: [{type: 'text', text: 'tool output'}]},
  ]
  const ctx = {
    model: {id: 'test', provider: 'local'}, thinkingLevel: 'medium',
    getSystemPrompt: () => 'system',
    sessionManager: {buildSessionProjection: () => ({messages: parent})},
    modelRegistry: {streamSimple(model, context, options) {
      const gate = Promise.withResolvers()
      requests.push({model, context, options, gate})
      return {
        async *[Symbol.asyncIterator]() { yield {type: 'text_delta', delta: await gate.promise} },
        async result() { return {role: 'assistant', content: [{type: 'text', text: await gate.promise}], stopReason: 'stop'} },
      }
    }},
  }
  const chat = new SideChat(payload => ({...payload, service_tier: 'priority'}), () => {})
  return {chat, ctx, parent, requests}
}

test('BTW snapshots conversational text, streams independently and retains only side history', async () => {
  const {chat, ctx, parent, requests} = fixture()
  const before = structuredClone(parent)
  const first = chat.ask(ctx, '问题一')
  const {model, context, options, gate} = requests[0]
  assert.equal(model, ctx.model)
  assert.equal(options.reasoning, 'medium')
  assert.equal(options.onPayload({}).service_tier, 'priority')
  assert.equal(context.tools, undefined)
  assert.match(context.messages[0].content, /主任务.*主回答.*问题一/s)
  assert.doesNotMatch(JSON.stringify(context), /private|tool output/)
  gate.resolve('回答一')
  await first
  assert.deepEqual(parent, before)
  assert.equal(chat.text.match(/回答一/g).length, 1)
  parent.push({role: 'user', content: '新主任务'})
  const second = chat.ask(ctx, '问题二')
  assert.deepEqual(requests[1].context.messages.map(m => m.role), ['user', 'assistant', 'user'])
  assert.doesNotMatch(JSON.stringify(requests[1].context), /新主任务/)
  requests[1].gate.resolve('回答二')
  await second
  chat.stop(true)
  assert.equal(chat.text, '')
  const third = chat.ask(ctx, '问题三')
  assert.match(requests[2].context.messages[0].content, /新主任务/)
  assert.equal(requests[2].context.messages.length, 1)
  requests[2].gate.resolve('回答三')
  await third
})

test('BTW cancellation cannot overwrite a newer request or abort the parent', async () => {
  const {chat, ctx, requests} = fixture()
  ctx.signal = new AbortController().signal
  const first = chat.ask(ctx, 'first')
  await chat.ask(ctx, 'ignored')
  assert.equal(requests.length, 1)
  chat.stop()
  assert.equal(requests[0].options.signal.aborted, true)
  assert.equal(ctx.signal.aborted, false)
  const next = chat.ask(ctx, 'second')
  requests[0].gate.resolve('stale')
  await first
  assert.equal(chat.busy, true)
  assert.doesNotMatch(chat.text, /stale/)
  assert.equal(requests[1].context.messages.length, 1)
  requests[1].gate.resolve('fresh')
  await next
  assert.equal(chat.busy, false)
  assert.match(chat.text, /fresh/)
})

test('native layout restores focus, preserves hidden work and aborts on session changes', async () => {
  const ui = new TuiAltScreen({columns: 120, rows: 30})
  ui.requestRender = () => {}
  const main = new Input()
  const root = new VStack([main])
  ui.setLayoutRoot(root)
  ui.setFocus(main)
  const {ctx, requests} = fixture()
  ctx.mode = 'tui'
  ctx.ui = {setWidget: (_, factory) => factory?.(ui, {fg: (_, s) => s})}
  const handlers = {}
  installBtw({registerCommand(name, cmd) { handlers[name] = cmd.handler }, on(name, fn) { handlers[name] = fn }}, () => {})
  handlers.session_start()
  await handlers.btw('question', ctx)
  const side = ui.getFocusedComponent()
  assert.notEqual(side, main)
  assert.notEqual(ui.layoutRoot, root)
  await handlers.btw('off', ctx)
  assert.equal(ui.layoutRoot, root)
  assert.equal(ui.getFocusedComponent(), main)
  assert.equal(requests[0].options.signal.aborted, false)
  await handlers.btw('', ctx)
  assert.equal(ui.getFocusedComponent(), side)
  handlers.session_shutdown()
  assert.equal(ui.layoutRoot, root)
  assert.equal(requests[0].options.signal.aborted, true)
  requests[0].gate.resolve('obsolete')
})

test('BTW fails closed outside fullscreen without sending a request', async () => {
  let command
  const notices = []
  const {ctx, requests} = fixture()
  installBtw({registerCommand(name, cmd) { command = cmd }, on() {}}, () => {})
  ctx.ui = {notify: text => notices.push(text), setWidget: (_, factory) => factory?.({}, {})}
  for (ctx.mode of ['rpc', 'tui']) await command.handler('question', ctx)
  assert.equal(notices.length, 2)
  assert.equal(requests.length, 0)
})
