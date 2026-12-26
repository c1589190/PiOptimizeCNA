import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { zstdDecompressSync } from 'node:zlib'
import { RpcClient } from '@earendil-works/pi-coding-agent'

async function fixture(t, { auto = false, api = 'openai-responses', firstInput = 10, intercept, readFile = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'pi-fast-'))
  const requests = []
  const server = createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const body = Buffer.concat(chunks)
    const request = JSON.parse(req.headers['content-encoding'] === 'zstd' ? zstdDecompressSync(body) : body)
    requests.push(request)
    if (intercept?.(requests.length, res)) return
    const id = `msg_${requests.length}`
    const input = requests.length === 1 ? firstInput : 10
    const item = readFile && requests.length === 1
      ? {id, type: 'function_call', name: 'read', call_id: 'call_one', arguments: JSON.stringify({path: 'fast-models.json'})}
      : {id, type: 'message', role: 'assistant', content: [{type: 'output_text', text: `answer ${id}`}]}
    res.writeHead(200, {'content-type': 'text/event-stream'})
    res.write(`data: ${JSON.stringify({type: 'response.output_item.done', output_index: 0, item})}\n\n`)
    res.end(`data: ${JSON.stringify({type: 'response.completed', response: {
      id, status: 'completed', service_tier: request.service_tier, output: [item],
      usage: {input_tokens: input, output_tokens: 2, total_tokens: input + 2},
    }})}\n\n`)
  })
  server.on('upgrade', (_, socket) => socket.destroy())
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const model = 'localtest/gpt-6.3-astra'
  // The Codex serializer requires an account ID even for local HTTP fixtures.
  const claims = {'https://api.openai.com/auth': {chatgpt_account_id: 'fixture'}}
  const apiKey = api === 'openai-codex-responses' ? `local.${btoa(JSON.stringify(claims))}.test` : 'local-only'
  writeFileSync(join(dir, 'fast-models.json'), JSON.stringify([model]))
  writeFileSync(join(dir, 'models.json'), JSON.stringify({providers: {localtest: {
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`, api, apiKey,
    models: [{id: 'gpt-6.3-astra', name: 'test', reasoning: true, contextWindow: 65536}],
  }}}))
  writeFileSync(join(dir, 'settings.json'), JSON.stringify({
    transport: 'sse', compaction: {enabled: auto, reserveTokens: 8192, keepRecentTokens: 1}, retry: {enabled: false},
  }))
  const pi = new RpcClient({
    cliPath: process.env.PI_TEST_CLI ?? resolve('node_modules/.bin/pi'), cwd: dir, model,
    env: {HOME: dir, PI_CODING_AGENT_DIR: dir},
    args: ['--offline', '--no-session', '--no-extensions', '-e', resolve('src/index.ts'), '--thinking', 'medium'],
  })
  t.after(async () => {
    await pi.stop()
    server.closeAllConnections()
    server.close()
    rmSync(dir, {recursive: true, force: true})
  })
  await pi.start()
  await pi.prompt('/fast on')
  return {pi, requests}
}

test('manual compaction sends Priority for both split summaries only while Fast is on', async t => {
  const {pi, requests} = await fixture(t)
  await pi.promptAndWait('first question')
  await pi.promptAndWait('second question')
  const result = await pi.compact('focus marker')
  assert.match(result.summary, /answer msg_3.*answer msg_4/s)
  assert.equal(result.usage.totalTokens, 24)
  assert.deepEqual(requests.map(r => r.service_tier), Array(4).fill('priority'))
  for (const summary of requests.slice(2)) {
    assert.match(JSON.stringify(summary.input), /focus marker/)
    assert.equal(summary.reasoning.effort, 'medium')
    assert.equal(summary.prompt_cache_key, undefined)
  }
  await pi.prompt('/fast off')
  await pi.promptAndWait('third question')
  await pi.compact()
  assert.ok(requests.length >= 6)
  assert.ok(requests.slice(4).every(r => !('service_tier' in r)))
})

test('file tracking survives the switch from Fast to native compaction', async t => {
  const {pi} = await fixture(t, {readFile: true})
  await pi.promptAndWait('read the fixture')
  const fast = await pi.compact()
  assert.deepEqual(fast.details.readFiles, ['fast-models.json'])
  await pi.prompt('/fast off')
  await pi.promptAndWait('next question')
  const native = await pi.compact()
  assert.deepEqual(native.details.readFiles, fast.details.readFiles)
  assert.equal(native.details.cnaFast, undefined)
})

test('Codex automatic threshold compaction sends Priority without a manual command', async t => {
  const {pi, requests} = await fixture(t, {auto: true, firstInput: 60000, api: 'openai-codex-responses'})
  const events = await pi.promptAndWait('threshold question')
  const end = events.find(e => e.type === 'compaction_end')
  assert.equal(end?.reason, 'threshold')
  assert.match(end.result.summary, /answer msg_2/)
  assert.deepEqual(requests.map(r => r.service_tier), ['priority', 'priority'])
})

test('overflow recovery keeps Priority for the summary and the retried turn', async t => {
  const {pi, requests} = await fixture(t, {auto: true, intercept(n, res) {
    if (n !== 2) return
    res.writeHead(400, {'content-type': 'application/json'})
    res.end(JSON.stringify({error: {message: 'This model’s maximum context length is 65536 tokens'}}))
    return true
  }})
  await pi.promptAndWait('first question')
  const events = await pi.promptAndWait('overflow question')
  const end = events.find(e => e.type === 'compaction_end')
  assert.equal(end?.reason, 'overflow')
  assert.equal(end.willRetry, true)
  assert.match(end.result.summary, /answer msg_3/)
  assert.match(JSON.stringify(requests.at(-1).input), /answer msg_3/)
  assert.ok(requests.every(r => r.service_tier === 'priority'))
})

test('a rejected Priority tier retries only the affected split and disables Fast', async t => {
  const {pi, requests} = await fixture(t, {intercept(n, res) {
    if (n !== 4) return
    res.writeHead(400, {'content-type': 'application/json'})
    res.end(JSON.stringify({error: {message: 'Unsupported parameter: service_tier'}}))
    return true
  }})
  await pi.promptAndWait('first question')
  await pi.promptAndWait('second question')
  const result = await pi.compact()
  assert.match(result.summary, /answer msg_3.*answer msg_5/s)
  assert.deepEqual(requests[4].input, requests[3].input)
  await pi.promptAndWait('after rejection')
  assert.deepEqual(requests.map(r => r.service_tier), ['priority', 'priority', 'priority', 'priority', undefined, undefined])
})

test('cancelling a summary does not start another request or save a partial checkpoint', {timeout: 10000}, async t => {
  const pending = Promise.withResolvers()
  const {pi, requests} = await fixture(t, {intercept(n) {
    if (n !== 3) return
    pending.resolve()
    return true
  }})
  await pi.promptAndWait('first question')
  await pi.promptAndWait('second question')
  const cancelled = assert.rejects(pi.compact(), /cancelled/i)
  await pending.promise
  await pi.abort()
  await cancelled
  assert.equal(requests.length, 3)
  const result = await pi.compact()
  assert.match(result.summary, /answer msg_4.*answer msg_5/s)
  assert.ok(requests.every(r => r.service_tier === 'priority'))
})
