/**
 * Host smoke test: loads the release plugin with a mocked DSH context and drives
 * its HTTP routes over a real local server. No DSH, no engine, no models needed.
 *
 *   node scripts/host-smoke.mjs <plugin-dir>
 */
import http from 'node:http'
import { rmSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import path from 'node:path'

const pluginDir = process.argv[2]
if (!pluginDir) {
  console.error('usage: node host-smoke.mjs <plugin-dir>')
  process.exit(2)
}

const plugin = await import(pathToFileURL(path.join(pluginDir, 'index.js')).href)
const tools = []
const skills = []
let handler = null
const origin = 'http://127.0.0.1:59999'

const ctx = {
  logger: {
    info: (message) => console.log(`  [log] ${message}`),
    warn: (message) => console.log(`  [warn] ${message}`),
    error: (message) => console.log(`  [err] ${message}`),
  },
  tools: { register: (tool) => { tools.push(tool); return { dispose() {} } } },
  skills: { register: (skill) => { skills.push(skill); return () => {} } },
  get: (name) => (name === 'skills' ? ctx.skills : undefined),
  webServer: {
    getOrigin: () => origin,
    register: (route) => { handler = route.handler; return { dispose() {} } },
  },
  configEditor: { register: () => ({ dispose() {} }) },
  effect: (run) => { const result = run?.(); return () => { if (typeof result === 'function') result() } },
  on: () => ({ dispose() {} }),
  agents: { async get() { return undefined }, async list() { return [] }, async deriveMessages() { return [] } },
}

const fail = []
const expect = (label, condition, extra = '') => {
  console.log(`${condition ? 'PASS' : 'FAIL'}  ${label}${extra ? `  (${extra})` : ''}`)
  if (!condition) fail.push(label)
}

plugin.apply(ctx)
expect('导出 name', plugin.name === 'dsh-read-aloud-gpt-sovits', plugin.name)
expect('导出 apply', typeof plugin.apply === 'function')
expect('注册 speak 工具', tools.length === 1, `${tools.length}`)
expect('注册 Skill', skills.length === 1, `${skills.length}`)
expect('注册 Web 路由', typeof handler === 'function')

const server = http.createServer((req, res) => handler(req, res))
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const port = server.address().port
const base = `http://127.0.0.1:${port}/dsh-read-aloud-gpt-sovits`

const request = async (method, pathname, body, headers = {}) => {
  const response = await fetch(`${base}${pathname}`, {
    method,
    headers: { ...headers, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await response.text()
  let json = null
  try { json = JSON.parse(text) } catch { /* not json */ }
  return { status: response.status, json, text }
}

const config = await request('GET', '/config')
expect('GET /config 200', config.status === 200)
expect('音色列表存在默认音色', Array.isArray(config.json?.voices) && config.json.voices.some((voice) => voice.id === 'default'),
  `${config.json?.voices?.length}`)
expect('引擎状态字段存在', config.json?.engine !== undefined)
expect('音频统计存在', config.json?.audio !== undefined)

for (const key of ['temperature', 'topK', 'topP', 'repetitionPenalty', 'mergeShortChars', 'preloadEngine', 'parallelInfer']) {
  expect('config.settings.' + key + ' 存在', key in (config.json?.settings ?? {}), String(config.json?.settings?.[key]))
}

const health = await request('GET', '/health')
expect('GET /health 200', health.status === 200)

const badVoice = await request('POST', '/voices', { name: 'x', gpt: 'models/nope.ckpt', sovits: 'models/nope.pth' })
expect('POST /voices 拒绝不存在的模型', badVoice.status === 400, badVoice.json?.error?.slice(0, 40))

const speak = await request('POST', '/speak', { text: '测试' })
expect('POST /speak 在缺少模型时给出可读错误', speak.status >= 400 || speak.json?.ok === false,
  String(speak.json?.error ?? speak.status).slice(0, 60))

const crossOrigin = await request('GET', '/config', undefined, { Origin: 'https://evil.example', 'Sec-Fetch-Site': 'cross-site' })
expect('跨源请求被拒绝', crossOrigin.status === 403, `${crossOrigin.status}`)

const audio = await request('GET', '/audio/../../etc/passwd')
expect('音频路由拒绝路径穿越（404/403）', audio.status === 404 || audio.status === 403, `${audio.status}`)

server.close()
// the plugin creates its audio dir on load; keep the package clean
rmSync(path.join(pluginDir, 'audio'), { recursive: true, force: true })
console.log(`\n${fail.length === 0 ? '全部通过' : `${fail.length} 项失败：${fail.join('; ')}`}`)
process.exit(fail.length === 0 ? 0 : 1)
