import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { installTavily } from '../src/tavily.ts'

let tool
installTavily({ registerTool(value) { tool = value } })
const search = () => tool.execute('test', { query: 'test' })

test('Tavily reads credentials at execution and rejects unsafe proxy settings', async () => {
  assert.equal(tool.name, 'tavily_search')
  delete process.env.TAVILY_API_KEY
  await assert.rejects(search, /TAVILY_API_KEY/)
  process.env.TAVILY_API_KEY = 'fake-key'
  process.env.TAVILY_PROXY = 'ftp://secret@localhost'
  await assert.rejects(search, { message: 'TAVILY_PROXY 需要有效的 HTTP 或 HTTPS 代理地址' })
})

test('Tavily uses the dedicated proxy and fails closed without sending credentials in CONNECT', async t => {
  const server = createServer()
  t.after(() => server.close())
  let target
  server.on('connect', (req, socket) => {
    target = req.url
    assert.equal(req.headers.authorization, undefined)
    socket.end('HTTP/1.1 403 Forbidden\r\n\r\n')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  process.env.TAVILY_API_KEY = 'fake-key'
  process.env.TAVILY_PROXY = `http://127.0.0.1:${server.address().port}`
  await assert.rejects(search, /Tavily 连接失败/)
  assert.equal(target, 'api.tavily.com:443')
})
