import test from 'node:test'
import assert from 'node:assert/strict'
import { installFast } from '../src/fast.ts'

const codex = { provider: 'openai-codex', id: 'gpt-6.3-astra', api: 'openai-codex-responses' }
const relay = { ...codex, provider: 'newapi', api: 'openai-responses' }

function fixture(model, allowed = [codex, relay]) {
  const handlers = {}, notices = []
  const ctx = { model, ui: {
    setStatus(key, text) { assert.equal(key, 'cna-fast'); ctx.status = text },
    notify(message, level) { notices.push(level) },
  } }
  installFast({
    on(name, fn) { handlers[name] = fn },
    registerCommand(name, command) { handlers[name] = command.handler },
  }, new Set(allowed.map(m => `${m.provider}/${m.id}`)))
  return { ctx, notices, fast: arg => handlers.fast(arg, ctx),
    request: payload => handlers.before_provider_request({payload}, ctx),
    stream: (tier, type = 'response.completed', source = ctx.model) => handlers.provider_stream_event({
      provider: source.provider, model: source.id, data: {type, response: {service_tier: tier}},
    }, ctx),
    end: errorMessage => handlers.message_end({message: {role: 'assistant', provider: model.provider, model: model.id, errorMessage}}, ctx),
    select(model) { ctx.model = model; handlers.model_select({model}, ctx) },
    start: () => handlers.session_start({}, ctx),
  }
}

for (const model of [codex, relay]) {
  test(`Fast toggle and explicit settings: ${model.provider}`, async () => {
    const f = fixture(model)
    const payload = Object.freeze({model: model.id, reasoning: {effort: 'medium'}})
    assert.equal(f.request(payload), undefined)
    for (const [arg, enabled] of [['', true], ['', false], ['on', true], ['on', true], ['bad', true], ['off', false], ['off', false]]) {
      await f.fast(arg)
      assert.equal(f.ctx.status, enabled ? 'Fast 待确认' : undefined)
      assert.deepEqual(f.request(payload), enabled ? {...payload, service_tier: 'priority'} : undefined)
    }
    assert.equal(f.notices.filter(level => level === 'warning').length, 1)
  })
}

test('Fast requires an exact allowlisted GPT model and Responses API', async () => {
  for (const model of [undefined, codex, relay, {...codex, id: 'claude'}, {...codex, api: 'openai-completions'}]) {
    const f = fixture(model, model === codex ? [] : model === relay ? [codex] : model ? [model] : [])
    f.start()
    assert.equal(f.ctx.status, 'Fast 不可用')
    await f.fast('on')
    assert.deepEqual(f.notices, ['warning'])
    assert.equal(f.request({model: model?.id}), undefined)
  }
})

for (const model of [codex, relay]) {
  test(`Astra keeps requesting Priority after default: ${model.provider}`, async () => {
    const f = fixture(model)
    await f.fast('on')
    for (let i = 0; i < 2; i++) {
      assert.equal(f.request({model: model.id}).service_tier, 'priority')
      f.stream('default')
      f.end()
      assert.equal(f.ctx.status, 'Fast')
    }
    assert.ok(!f.notices.includes('warning'))
    await f.fast('off')
    assert.equal(f.request({model: model.id}), undefined)
  })
}

test('Default exception never extends to another model or provider', async () => {
  for (const model of [{...relay, provider: 'other'}, {...codex, id: 'gpt-6.2-sol'}]) {
    const f = fixture(model, [model])
    await f.fast('on')
    f.request({model: model.id})
    f.stream('default')
    assert.equal(f.ctx.status, 'Fast 不可用')
    assert.equal(f.request({model: model.id}), undefined)
  }
})

test('Only final tiers confirm Fast; downgrade disables it for this channel until retried', async () => {
  const f = fixture(relay)
  const payload = {model: relay.id}
  await f.fast('on')
  f.request(payload)
  f.stream('auto', 'response.created')
  f.stream('priority', 'response.completed', codex)
  assert.equal(f.ctx.status, 'Fast 待确认')
  f.stream('priority')
  assert.equal(f.ctx.status, 'Fast')
  f.request(payload)
  f.stream('flex')
  assert.equal(f.ctx.status, 'Fast 不可用')
  assert.equal(f.notices.at(-1), 'warning')
  assert.equal(f.request(payload), undefined)
  f.select(codex)
  assert.equal(f.ctx.status, undefined)
  f.select(relay)
  assert.equal(f.ctx.status, 'Fast 不可用')
  await f.fast('on')
  assert.equal(f.request(payload).service_tier, 'priority')
  f.stream('fast')
  assert.equal(f.ctx.status, 'Fast')
})

test('Missing metadata and unrelated errors are not explicit rejection', async () => {
  const f = fixture(codex)
  await f.fast('on')
  for (const result of [() => f.stream(undefined), () => f.end('timeout')]) {
    f.request({model: codex.id})
    result()
    assert.equal(f.ctx.status, 'Fast 未确认')
  }
  f.request({model: codex.id})
  f.end('unsupported parameter: service_tier')
  assert.equal(f.ctx.status, 'Fast 不可用')
  f.select({...codex, id: 'other'})
  assert.equal(f.ctx.status, 'Fast 不可用')
})

test('Fast does not leak to another request model, provider or session', async () => {
  const f = fixture(codex)
  await f.fast('on')
  assert.equal(f.request({model: 'gpt-6.2-astra'}), undefined)
  f.select(relay)
  assert.equal(f.ctx.status, undefined)
  assert.equal(f.request({model: relay.id}), undefined)
  await f.fast('on')
  f.start()
  assert.equal(f.request({model: relay.id}), undefined)
})
