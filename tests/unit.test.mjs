import test from 'node:test'
import assert from 'node:assert/strict'
import optimize from '../src/index.ts'
import { transient, retryAfter } from '../src/recovery.ts'

function fixture() {
  const handlers = new Map(), status = new Map(), commands = new Map()
  let input
  const ctx = {
    hasUI: true, hasPendingMessages: () => false,
    ui: {
      setStatus: (key, text) => status.set(key, text), notify() {},
      onTerminalInput(fn) { input = fn; return () => { input = undefined } },
    },
  }
  optimize({
    registerTool() {},
    on(name, fn) { handlers.set(name, [...handlers.get(name) ?? [], fn]) },
    registerCommand(name, command) { commands.set(name, command) },
  })
  return {
    ctx, status, esc: () => input?.('\x1b'),
    retry: args => commands.get('retry').handler(args, ctx),
    emit: (name, event = {}) => Promise.all(handlers.get(name).map(fn => fn(event, ctx))),
  }
}

test('known transport and gateway errors only', () => {
  for (const error of ['terminated: Body Timeout Error (UND_ERR_BODY_TIMEOUT)', 'read ECONNRESET',
    'Upstream response stream was interrupted', 'Upstream HTTP/2 stream failed',
    'newapi API error (503): model_not_found No available channel', '408: Timeout', '429: slow down']) {
    assert.ok(transient(error), error)
  }
  for (const error of ['401: auth', '403: forbidden', '400: Maximum input context', '429: insufficient_quota',
    'newapi API error (503): model_not_found', '503: content_filter', 'unknown']) {
    assert.equal(transient(error), false, error)
  }
  assert.equal(transient('ECONNRESET', 403), false)
  assert.equal(retryAfter('invalid'), 0)
  assert.equal(retryAfter('Wed, 21 Oct 2015 07:28:00 GMT'), 1445412480000)
})

test('empty content, thinking, next request and shutdown', async t => {
  const {emit, status} = fixture()
  let now = 0
  t.mock.method(performance, 'now', () => now)
  const update = (type, delta) => emit('message_update', {assistantMessageEvent: {type, delta}})
  await emit('before_provider_request')
  await update('text_delta', '')
  assert.equal(status.get('cna-wait'), '等待输出 0s')
  now = 3200
  await update('thinking_delta', 'a')
  now = 7500
  await update('text_delta', 'b')
  assert.equal(status.get('cna-wait'), '首输出 3.2s')
  await emit('before_provider_request')
  assert.equal(status.get('cna-wait'), '等待输出 0s')
  await emit('session_shutdown')
  assert.equal(status.get('cna-wait'), undefined)
})

async function failure(f, after) {
  await f.emit('before_provider_request')
  await f.emit('after_provider_response', {status: 503, headers: {'retry-after': after}})
  const message = {role: 'assistant', stopReason: 'error', errorMessage: '503: unavailable', content: []}
  await f.emit('message_end', {message})
  const contextEntries = [{messages: [{role: 'user'}]}, {messages: [message], sourceEntry: {type: 'message', id: 'err'}}]
  return {context: {pendingMessages: [], contextEntries}, outcome: 'error', entries: []}
}

test('server delay exceeding budget stops recovery', async () => {
  const f = fixture()
  const event = await failure(f, '3600')
  assert.deepEqual(await f.emit('agent_before_settle', event), [undefined])
  assert.equal(f.status.get('cna-retry'), '重试已达上限')
})

test('Esc, session shutdown and pending input veto continuation', async () => {
  for (const reason of ['esc', 'shutdown', 'pending']) {
    const f = fixture()
    const event = await failure(f)
    const waiting = f.emit('agent_before_settle', event)
    if (reason === 'esc') f.esc()
    if (reason === 'shutdown') await f.emit('session_shutdown')
    if (reason === 'pending') f.ctx.hasPendingMessages = () => true
    assert.deepEqual(await waiting, [undefined])
    assert.equal(f.status.get('cna-retry'), undefined)
  }
})

test('manual retry skips backoff but preserves retry budget', async () => {
  const f = fixture()
  for (let i = 0; i < 20; i++) {
    const event = await failure(f)
    const waiting = f.emit('agent_before_settle', event)
    await f.retry('')
    assert.equal((await waiting)[0].continue, true)
  }
  assert.deepEqual(await f.emit('agent_before_settle', await failure(f)), [undefined])
  assert.equal(f.status.get('cna-retry'), '重试已达上限')
})
