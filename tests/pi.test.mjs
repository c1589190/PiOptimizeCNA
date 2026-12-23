import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { once } from 'node:events'
import { setTimeout as sleep } from 'node:timers/promises'

async function run(t, { native = false, cancel = false, interrupt = false, exhaust = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'pi-cna-'))
  const requests = []
  const server = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    const { messages } = JSON.parse(body)
    requests.push(messages)
    if ((!interrupt && requests.length === 2) || (exhaust && requests.length === 3)) {
      res.writeHead(503, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { code: 'model_not_found', message: 'No available channel for model test' } }))
      return
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    const send = (delta, finish_reason = null) => res.write(`data: ${JSON.stringify({
      id: 'local', object: 'chat.completion.chunk', model: 'test', created: 1,
      choices: [{index: 0, delta, finish_reason}],
    })}\n\n`)
    send({role: 'assistant', content: ''})
    if (interrupt && requests.length === 2) {
      send({content: 'partial'})
      await sleep(100)
      res.destroy()
      return
    }
    if (requests.length === 1) {
      await sleep(1200)
      send({tool_calls: [{index: 0, id: 'call_one', type: 'function', function: {
        name: 'read', arguments: JSON.stringify({path: 'fixture.txt'}),
      }}]})
      send({}, 'tool_calls')
    } else {
      send({content: 'OK'})
      send({}, 'stop')
    }
    res.end('data: [DONE]\n\n')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  writeFileSync(join(dir, 'fixture.txt'), 'marker-cna')
  writeFileSync(join(dir, 'models.json'), JSON.stringify({providers: {localtest: {
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`, api: 'openai-completions',
    apiKey: 'local-only', models: [{id: 'test', name: 'test'}],
  }}}))
  writeFileSync(join(dir, 'settings.json'), JSON.stringify({retry: {enabled: native, baseDelayMs: 10, maxRetries: 1}}))
  const child = spawn(resolve('node_modules/.bin/pi'), ['--offline', '--mode', 'rpc', '--no-session',
    '--no-extensions', '-e', resolve('src/index.ts'), '--model', 'localtest/test', '--tools', 'read'], {
    cwd: dir, env: {PATH: process.env.PATH, HOME: dir, PI_CODING_AGENT_DIR: dir},
  })
  t.after(() => {
    child.kill('SIGKILL')
    server.closeAllConnections()
    server.close()
    rmSync(dir, {recursive: true, force: true})
  })
  const statuses = [], log = []
  child.stderr.on('data', chunk => log.push(chunk.toString()))
  const prompt = message => child.stdin.write(JSON.stringify({type: 'prompt', message}) + '\n')
  prompt('read fixture')
  for await (const line of createInterface({input: child.stdout})) {
    const e = JSON.parse(line)
    if (e.statusText) {
      statuses.push(e.statusText)
      if (cancel && e.statusText.startsWith('重试 ')) prompt('/retry stop')
    }
    log.push(e.error || e.message?.errorMessage || e.type)
    if (e.type === 'agent_settled' || (e.type === 'response' && e.success === false)) break
  }
  const info = JSON.stringify({statuses, log})
  assert.equal(requests.length, cancel ? 2 : exhaust ? 4 : 3, info)
  assert.ok(statuses.includes('等待输出 1s'), info)
  assert.ok(statuses.some(s => /^首输出 1\./.test(s)), info)
  assert.equal(statuses.filter(s => s === '等待输出 0s').length, requests.length, info)
  assert.equal(statuses.some(s => s.startsWith('重试 ')), !native || exhaust, info)
  assert.equal(log.filter(s => s === 'tool_execution_start').length, 1, info)
  if (!cancel) {
    assert.deepEqual(requests.at(-1), requests[1])
    assert.match(JSON.stringify(requests.at(-1).at(-1)), /marker-cna/)
    assert.equal(statuses.some(s => s.startsWith('已恢复')), !native || exhaust, info)
  }
}

const options = {timeout: 20000}
test('Pi retries after tool output without replaying it', options, t => run(t))
test('Pi native recovery takes precedence', options, t => run(t, {native: true}))
test('Pi cancels backoff via command', options, t => run(t, {cancel: true}))
test('Pi exhausts native retries before extension recovery', options, t => run(t, {native: true, exhaust: true}))
test('Pi recovers interrupted SSE without partial content', options, t => run(t, {interrupt: true}))
