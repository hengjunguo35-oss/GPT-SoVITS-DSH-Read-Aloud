/**
 * Host half of dsh-read-aloud-gpt-sovits.
 *
 * Owns:
 *  1. persisted speech settings (DSH_HOME/read-aloud/settings.json),
 *  2. the voice registry (imported GPT + SoVITS weights under engine/models),
 *  3. the HTTP surface for the settings panel, the footer toggle, the
 *     per-answer action and <audio> playback,
 *  4. the `speak` tool and the bundled read-aloud skill,
 *  5. lifecycle of the bundled GPT-SoVITS engine (auto-start on demand).
 */
import { readFileSync, existsSync, readdirSync, rmSync, openSync, closeSync, writeSync, mkdirSync, statSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { loadSettings, saveSettings, settingsPath, DEFAULTS } from './lib/settings.js'
import { synthesize, synthesizeStream, probeEngine, readCachedAudio, cacheDir, setAudioDir } from './lib/synth.js'
import { createVoiceStore } from './lib/voices.js'
import { createAudioStore } from './lib/audiostore.js'
import { checkPair, sovitsVersionOf, gptInfoOf, gptFamilyOf } from './lib/version.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SKILL_DIR = path.join(HERE, 'skills', 'read-aloud')
const SKILL_FILE = path.join(SKILL_DIR, 'SKILL.md')
const BUNDLED_ENGINE_DIR = path.join(HERE, 'engine')
const AUDIO_DIR = path.join(HERE, 'audio')
const ROUTE_PREFIX = '/dsh-read-aloud-gpt-sovits'

setAudioDir(AUDIO_DIR)

export const name = 'dsh-read-aloud-gpt-sovits'
export const inject = ['tools', 'webServer']

function sendJson(res, body, status = 200) {
  const buffer = Buffer.from(JSON.stringify(body), 'utf8')
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': buffer.length,
    'Cache-Control': 'no-store',
  })
  res.end(buffer)
}

function sendWav(res, buffer) {
  res.writeHead(200, {
    'Content-Type': 'audio/wav',
    'Content-Length': buffer.length,
    'Cache-Control': 'no-store',
  })
  res.end(buffer)
}

async function readBody(req, limitBytes = 512 * 1024 * 1024) {
  const chunks = []
  let total = 0
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buffer.length
    if (total > limitBytes) throw new Error('请求体过大')
    chunks.push(buffer)
  }
  const raw = Buffer.concat(chunks)
  if (raw.length === 0) return { raw, json: {} }
  const text = raw.toString('utf8')
  if (!text.trimStart().startsWith('{')) return { raw, json: {} }
  try {
    return { raw, json: JSON.parse(text) }
  } catch {
    throw new Error('请求体不是合法 JSON')
  }
}

/** GPT-SoVITS weight headers: PK archive, legacy pickle, or '00'..'06' version tag. */
function looksLikeWeight(head) {
  if (head.length < 2) return false
  const zip = head[0] === 0x50 && head[1] === 0x4b
  const pickle = head[0] === 0x80
  const gsvHeader = head[0] === 0x30 && head[1] >= 0x30 && head[1] <= 0x36
  return zip || pickle || gsvHeader
}

/**
 * Stream a request body straight to disk instead of buffering it: model files
 * are 70–200 MB each, and two concurrent uploads used to cost ~300 MB of RAM.
 */
async function saveRequestBodyToFile(req, targetPath, options = {}) {
  const limit = options.limitBytes ?? 512 * 1024 * 1024
  const fd = openSync(targetPath, 'w')
  let total = 0
  const head = Buffer.alloc(2)
  let headLength = 0
  let failed = false
  try {
    for await (const chunk of req) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      total += buffer.length
      if (total > limit) throw new Error('文件超过 512 MB 上限')
      if (headLength < 2) {
        const take = Math.min(2 - headLength, buffer.length)
        buffer.copy(head, headLength, 0, take)
        headLength += take
      }
      writeSync(fd, buffer)
    }
  } catch (error) {
    failed = true
    throw error
  } finally {
    try { closeSync(fd) } catch { /* already closed */ }
    if (failed) {
      try { rmSync(targetPath, { force: true }) } catch { /* best effort */ }
    }
  }
  if (total === 0) {
    try { rmSync(targetPath, { force: true }) } catch { /* best effort */ }
    throw new Error('文件内容为空')
  }
  if (options.validateWeights === true && !looksLikeWeight(head)) {
    try { rmSync(targetPath, { force: true }) } catch { /* best effort */ }
    throw new Error('这个文件不像 GPT-SoVITS 权重（.ckpt/.pth），请检查是否选错文件')
  }
  return total
}

function parseSkill(source) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(source.replace(/^\uFEFF/, ''))
  if (match === null) return { name: '', description: '', content: source }
  const fields = {}
  for (const line of match[1].split(/\r?\n/)) {
    const kv = /^([A-Za-z][A-Za-z0-9_-]*):\s*(.*)$/.exec(line.trim())
    if (kv !== null) fields[kv[1]] = kv[2].replace(/^["']|["']$/g, '').trim()
  }
  return { name: fields.name ?? '', description: fields.description ?? '', content: source.slice(match[0].length).trim() }
}

function messageText(message) {
  const blocks = Array.isArray(message?.content) ? message.content : []
  return blocks
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
    .trim()
}

function lastTextMessage(messages, minLength = 1) {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const text = messageText(messages[index])
    if (text.length >= minLength) return messages[index]
  }
  return undefined
}

function sessionOf(ctx, sessionId) {
  try {
    const agents = ctx.get('agents')
    const agent = agents?.get?.(sessionId)
    const session = agent?.session ?? agent?.agentSession ?? null
    if (session !== null) return session
    // Fallback only when there is exactly one live agent: guessing among several
    // conversations would read the wrong one aloud.
    const live = agents?.list?.() ?? []
    if (live.length !== 1) return null
    return live[0]?.session ?? live[0]?.agentSession ?? null
  } catch {
    return null
  }
}

function assistantMessages(session) {
  try {
    const messages = typeof session?.deriveMessages === 'function' ? session.deriveMessages() : []
    return Array.isArray(messages) ? messages.filter((m) => m?.role === 'assistant') : []
  } catch {
    return []
  }
}

/**
 * Message ids are UUIDs, so searching every live session is unambiguous — it
 * rescues the case where a Client slot renders without a SessionId.
 */
function findMessageAnywhere(ctx, messageId) {
  if (typeof messageId !== 'string' || messageId === '') return null
  try {
    const agents = ctx.get('agents')
    for (const agent of agents?.list?.() ?? []) {
      const found = assistantMessages(agent?.session ?? agent?.agentSession).find((m) => m.id === messageId)
      if (found !== undefined) return found
    }
  } catch {
    return null
  }
  return null
}

/**
 * The final answer of the most recently completed turn.
 *
 * `assistant/message` events carry `{ turn, step }`, so the last message of the
 * last *finished* turn is the answer — earlier steps of the same turn are
 * commentary and must not be read aloud.
 */
function lastTurnAnswer(session) {
  try {
    const events = typeof session?.snapshotEvents === 'function' ? session.snapshotEvents() : []
    if (!Array.isArray(events) || events.length === 0) return undefined
    // Only completed turns count. While a turn is still running its commentary
    // must stay silent, so we fall back to the previous finished turn.
    const endedTurns = new Set()
    for (const event of events) {
      if (event?.type === 'turn/end' && typeof event.data?.turn === 'number') endedTurns.add(event.data.turn)
    }
    let lastTurn = -1
    for (const event of events) {
      if (event?.type !== 'assistant/message') continue
      const turn = event.data?.turn
      if (typeof turn === 'number' && endedTurns.has(turn)) lastTurn = Math.max(lastTurn, turn)
    }
    if (lastTurn < 0) return undefined
    let found
    for (const event of events) {
      if (event?.type !== 'assistant/message' || event.data?.turn !== lastTurn) continue
      if (messageText(event.data.message) !== '') found = event.data.message
    }
    return found
  } catch {
    return undefined
  }
}

function registerSkill(ctx, logger) {
  let skills
  try {
    skills = ctx.get('skills')
  } catch {
    skills = undefined
  }
  if (skills === undefined || skills === null || typeof skills.register !== 'function') return
  if (!existsSync(SKILL_FILE)) return
  try {
    const parsed = parseSkill(readFileSync(SKILL_FILE, 'utf8'))
    if (parsed.name === '' || parsed.description === '' || parsed.content === '') return
    const dispose = skills.register({
      name: parsed.name,
      description: parsed.description,
      content: parsed.content,
      source: 'runtime',
      resourceBase: { kind: 'directory', path: SKILL_DIR },
    })
    ctx.effect(() => () => {
      if (typeof dispose === 'function') dispose()
    })
  } catch (error) {
    logger?.warn?.(`[dsh-read-aloud-gpt-sovits] 技能注册失败：${error instanceof Error ? error.message : String(error)}`)
  }
}

function audioStats(store) {
  return store.stats()
}

export function apply(ctx) {
  const logger = ctx.logger
  let settings = loadSettings()
  // One-time migration: the old default "word" spelled every hyphen as 横杠 and
  // produced walls of "横杠横杠横杠" on tables and file names.
  if (settings.joinStyleMigrated !== true) {
    settings = saveSettings({ joinStyle: 'natural', joinStyleMigrated: true })
  }
  let engine = { child: null, pid: null, startedAt: null }
  let loadedWeights = { gpt: '', sovits: '' }
  // Idle unload bookkeeping: only our own child can be stopped, and only
  // while nothing is being synthesized.
  let synthBusy = 0
  let lastActivityAt = Date.now()
  const touchActivity = () => { lastActivityAt = Date.now() }
  const voices = createVoiceStore(HERE)
  const audioStore = createAudioStore(AUDIO_DIR)
  // Lightweight diagnostics for the auto-read path; the settings page never
  // shows them, but /debug/auto tells us whether polling ran and what it found.
  const telemetry = {
    lastAnswerAt: 0,
    lastAnswerSession: '',
    lastAnswerFound: '',
    readAt: 0,
    readMessageId: '',
    readOk: false,
    readError: '',
  }

  // Cleanup happens once per activation, i.e. every time the app starts. While
  // the app stays closed nothing deletes anything, so long gaps keep the clips
  // until the next launch — exactly the requested behaviour.
  try {
    const result = audioStore.cleanup({ enabled: settings.autoCleanEnabled, days: settings.autoCleanDays })
    logger?.info?.(`[dsh-read-aloud-gpt-sovits] 启动清理：删除 ${result.removed} 个音频，保留索引 ${result.remaining} 条（阈值 ${result.days} 天，${result.enabled ? '启用' : '停用'}）`)
  } catch (error) {
    logger?.warn?.(`[dsh-read-aloud-gpt-sovits] 启动清理失败：${error instanceof Error ? error.message : String(error)}`)
  }

  /**
   * Failed or abandoned imports leave weights behind. Remove any model/reference
   * file that no registered voice references — but never touch files newer than
   * 10 minutes, which may belong to an import in progress.
   */
  const cleanOrphanWeights = () => {
    try {
      const referenced = new Set(voices.list().flatMap((voice) => [voice.gpt, voice.sovits, voice.refAudio]))
      const now = Date.now()
      const roots = [
        { dir: path.join(engineDir(), 'models'), prefix: 'models/' },
        { dir: path.join(engineDir(), 'refs'), prefix: 'refs/' },
      ]
      for (const root of roots) {
        if (!existsSync(root.dir)) continue
        for (const name of readdirSync(root.dir)) {
          if (!/\.(ckpt|pth|wav)$/i.test(name)) continue
          const relative = `${root.prefix}${name}`
          if (relative === 'refs/furina.wav' || referenced.has(relative)) continue
          const full = path.join(root.dir, name)
          try {
            if (now - statSync(full).mtimeMs < 10 * 60 * 1000) continue
            rmSync(full, { force: true })
            logger?.info?.(`[dsh-read-aloud-gpt-sovits] 清理未引用的模型文件：${relative}`)
          } catch {
            // locked or in use: the next launch will try again
          }
        }
      }
    } catch (error) {
      logger?.warn?.(`[dsh-read-aloud-gpt-sovits] 孤儿权重清理失败：${error instanceof Error ? error.message : String(error)}`)
    }
  }
  {
    const timer = setTimeout(cleanOrphanWeights, 8000)
    timer.unref?.()
  }

  /** Fill in version metadata for voices imported before the check existed. */
  const backfillVoiceVersions = async () => {
    try {
      const engineRoot = engineDir()
      const pythonPath = path.join(engineRoot, 'runtime', 'python.exe')
      for (const voice of voices.list()) {
        if (voice.builtin === true) continue
        if (typeof voice.sovitsVersion === 'string' && typeof voice.gptVersion === 'string') continue
        const patch = {}
        if (typeof voice.sovitsVersion !== 'string') {
          const sovits = sovitsVersionOf(path.join(engineRoot, voice.sovits))
          if (sovits !== null) patch.sovitsVersion = sovits.sovits
        }
        if (typeof voice.gptVersion !== 'string') {
          const gpt = gptFamilyOf(await gptInfoOf(path.join(engineRoot, voice.gpt), pythonPath, engineRoot))
          if (gpt !== null) patch.gptVersion = gpt.label
        }
        if (Object.keys(patch).length > 0) voices.updateMeta(voice.id, patch)
      }
    } catch (error) {
      logger?.warn?.(`[dsh-read-aloud-gpt-sovits] 版本信息回填失败：${error instanceof Error ? error.message : String(error)}`)
    }
  }
  {
    const timer = setTimeout(() => { void backfillVoiceVersions() }, 12000)
    timer.unref?.()
  }

  const engineDir = () => (settings.engineDir !== '' ? settings.engineDir : BUNDLED_ENGINE_DIR)
  const currentVoice = () => voices.get(settings.voiceId)

  /**
   * Everything that changes the generated audio for one answer. A retained clip
   * is only replayed when the current voice + speech settings still match — a
   * cached clip made with another voice must not be reused.
   */
  const speechSignature = (voice) => createHash('sha1').update(JSON.stringify({
    voiceId: voice.id,
    refAudio: voice.refAudio,
    promptText: voice.promptText,
    speed: settings.speed,
    gapMs: settings.gapMs,
    joinStyle: settings.joinStyle,
    pathStyle: settings.pathStyle,
    temperature: settings.temperature,
    topK: settings.topK,
    topP: settings.topP,
    repetitionPenalty: settings.repetitionPenalty,
    mergeShortChars: settings.mergeShortChars,
    parallelInfer: settings.parallelInfer,
  })).digest('hex').slice(0, 16)

  /**
   * Replay lookup. Exact (message + signature) first. Records written by an
   * older build have no `params` marker: when their text and voice match, reuse
   * them instead of synthesizing again — an upgrade must not invalidate a clip
   * the user already paid for.
   */
  const findReplay = (messageId, signature, textHash, voiceId) => {
    const exact = audioStore.get(messageId, signature)
    if (exact !== null && exact.textHash === textHash) return { entry: exact, legacy: false }
    for (const entry of audioStore.all(messageId)) {
      if (entry.params === 2) continue
      if (entry.textHash !== textHash) continue
      if (entry.voice !== voiceId) continue
      return { entry, legacy: true }
    }
    // The message id may have changed since the clip was made (session
    // compaction): match by text + voice anywhere in the index.
    const global = audioStore.findByText(textHash, voiceId, signature)
    if (global !== null) return { entry: global.entry, legacy: global.exact !== true }
    return { entry: null, legacy: false }
  }

  const enginePost = async (endpoint, params, timeoutMs = 60000) => {
    const base = settings.baseUrl.replace(/\/+$/, '')
    const query = new URLSearchParams(params).toString()
    const response = await fetch(`${base}${endpoint}?${query}`, { signal: AbortSignal.timeout(timeoutMs) })
    if (!response.ok) {
      const detail = await response.text().catch(() => '')
      throw new Error(`引擎返回 ${response.status}${detail === '' ? '' : `: ${detail.slice(0, 200)}`}`)
    }
    return response
  }

  /** Make the engine use this voice's weights (once per switch). */
  const ensureVoice = async (voice) => {
    if (loadedWeights.gpt === voice.gpt && loadedWeights.sovits === voice.sovits) return
    await enginePost('/set_gpt_weights', { weights_path: voice.gpt })
    await enginePost('/set_sovits_weights', { weights_path: voice.sovits })
    loadedWeights = { gpt: voice.gpt, sovits: voice.sovits }
  }

  const startEngine = async () => {
    if (engine.child !== null && engine.child.exitCode === null) return { ok: true, pid: engine.pid, already: true }
    const dir = engineDir()
    const python = path.join(dir, 'runtime', 'python.exe')
    if (!existsSync(python)) throw new Error(`找不到引擎运行时：${python}`)
    // Keep the engine's own output: a crash with no log is undebuggable.
    let logFd
    try {
      const logDir = path.join(dir, 'logs')
      mkdirSync(logDir, { recursive: true })
      logFd = openSync(path.join(logDir, 'api.log'), 'a')
    } catch {
      logFd = undefined
    }
    const child = spawn(python, ['api_v2.py', '-a', '127.0.0.1', '-p', String(settings.enginePort)], {
      cwd: dir,
      env: {
        ...process.env,
        TEMP: path.join(dir, 'TEMP'),
        TMP: path.join(dir, 'TEMP'),
        PYTHONIOENCODING: 'utf-8',
        PYTHONUTF8: '1',
        PYTORCH_CUDA_ALLOC_CONF: 'expandable_segments:True,max_split_size_mb:128',
      },
      stdio: ['ignore', logFd ?? 'ignore', logFd ?? 'ignore'],
      windowsHide: true,
      detached: false,
    })
    if (logFd !== undefined) {
      try { closeSync(logFd) } catch { /* the child owns its copy now */ }
    }
    engine = { child, pid: child.pid, startedAt: Date.now() }
    loadedWeights = { gpt: '', sovits: '' }
    child.on('exit', () => {
      if (engine.child === child) engine = { child: null, pid: null, startedAt: null }
      // The next engine starts with no weights loaded; never skip the switch.
      loadedWeights = { gpt: '', sovits: '' }
    })
    child.on('error', (error) => {
      logger?.warn?.(`[dsh-read-aloud-gpt-sovits] 引擎进程错误：${error instanceof Error ? error.message : String(error)}`)
      if (engine.child === child) engine = { child: null, pid: null, startedAt: null }
      loadedWeights = { gpt: '', sovits: '' }
    })
    touchActivity()
    return { ok: true, pid: child.pid, starting: true }
  }

  const stopEngine = async () => {
    if (engine.child === null) {
      // Something else owns the port; say so instead of pretending to stop it.
      const external = (await probeEngine(settings)).ok
      return { ok: true, stopped: false, external, message: external ? '引擎由外部进程提供，插件无法停止它' : '引擎当前未运行' }
    }
    try {
      engine.child.kill()
    } catch (error) {
      logger?.warn?.(`[dsh-read-aloud-gpt-sovits] 停止引擎失败：${error instanceof Error ? error.message : String(error)}`)
    }
    engine = { child: null, pid: null, startedAt: null }
    loadedWeights = { gpt: '', sovits: '' }
    return { ok: true, stopped: true }
  }

  /** Free VRAM after a quiet period; the next read starts the engine again. */
  const idleTick = () => {
    if (settings.idleUnloadEnabled === false) return
    if (synthBusy > 0) return
    const child = engine.child
    if (child === null || child.exitCode !== null) return
    const minutes = Math.max(1, Number(settings.idleUnloadMinutes) || 30)
    if (Date.now() - lastActivityAt < minutes * 60 * 1000) return
    logger?.info?.(`[dsh-read-aloud-gpt-sovits] 引擎空闲 ${minutes} 分钟，自动卸载以释放显存`)
    void stopEngine()
  }
  {
    const timer = setInterval(idleTick, 30_000)
    timer.unref?.()
  }

  /** Wake the bundled engine on demand so the plugin never needs a manual start. */
  const ensureEngine = async (options = {}) => {
    if (options.skipEnsure === true) return
    if ((await probeEngine(settings)).ok) return
    if (!existsSync(path.join(engineDir(), 'runtime', 'python.exe'))) {
      throw new Error(`引擎不可达，且找不到自带运行时：${engineDir()}`)
    }
    await startEngine()
    const deadline = Date.now() + Number(options.engineTimeoutMs ?? 150000)
    let ready = false
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 2000))
      if ((await probeEngine(settings)).ok) { ready = true; break }
    }
    if (!ready) throw new Error('引擎启动超时（首次加载模型可能需要 40–90 秒），请稍后重试')
    // uvicorn answers before the first inference warms up; one throwaway call
    // keeps the real request from returning a stub clip.
    try {
      const voice = currentVoice()
      await enginePost('/set_gpt_weights', { weights_path: voice.gpt }, 90000)
      await enginePost('/set_sovits_weights', { weights_path: voice.sovits }, 90000)
      loadedWeights = { gpt: voice.gpt, sovits: voice.sovits }
      const base = settings.baseUrl.replace(/\/+$/, '')
      await fetch(`${base}/tts`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
        body: JSON.stringify({
          text: '测试。',
          text_lang: 'zh',
          ref_audio_path: voice.refAudio,
          prompt_text: voice.promptText,
          prompt_lang: voice.promptLang,
          text_split_method: 'cut5',
          media_type: 'wav',
          streaming_mode: false,
          batch_size: 1,
          parallel_infer: false,
        }),
        signal: AbortSignal.timeout(90000),
      })
    } catch {
      // warmup is best effort
    }
  }

  // Voice switching mutates one shared engine, so synthesis is serialized: two
  // parallel reads with different voices must not swap weights underneath each
  // other.
  let synthChain = Promise.resolve()
  const withSynthLock = (task) => {
    const guarded = async () => {
      synthBusy += 1
      touchActivity()
      try {
        return await task()
      } finally {
        synthBusy -= 1
        touchActivity()
      }
    }
    const run = synthChain.then(guarded, guarded)
    synthChain = run.then(() => undefined, () => undefined)
    return run
  }

  const speak = async (rawText, options = {}) => {
    if (!settings.enabled) throw new Error('朗读已在设置中关闭')
    return withSynthLock(async () => {
      await ensureEngine(options)
      const voice = currentVoice()
      const textHash = createHash('sha1').update(String(rawText ?? '')).digest('hex')
      const result = await synthesize(rawText, settings, { ...options, voice, ensureVoice })
      if (typeof options.messageId === 'string' && options.messageId !== '') {
        audioStore.set(options.messageId, {
          id: result.id,
          textHash,
          signature: speechSignature(voice),
          params: 2,
          createdAt: Date.now(),
          durationSec: result.durationSec,
          spoken: result.spoken,
          voice: voice.id,
        })
      }
      return {
        ok: true,
        url: result.url,
        id: result.id,
        durationSec: result.durationSec,
        cached: result.cached,
        truncated: result.truncated,
        parts: result.parts,
        segments: result.segments,
        spoken: result.spoken,
        voice: { id: voice.id, name: voice.name },
      }
    })
  }

  ctx.effect(() => () => {
    void stopEngine()
  }, 'dsh-read-aloud-gpt-sovits: engine shutdown')

  // ---- HTTP surface (handler route: full method control) ------------------
  const serverOrigin = (() => {
    try {
      return ctx.webServer.getOrigin()
    } catch {
      return ''
    }
  })()

  /**
   * Same-origin gate. The real page is always same-origin, so this works no
   * matter when the plugin activates; a different web origin is rejected.
   * (A local non-browser process can still call the loopback server — it can
   * also read the files directly, so that is not the threat being closed.)
   */
  const isSameOrigin = (req) => {
    const origin = req.headers.origin
    // 'null' appears for file://-like or sandboxed shells; the Sec-Fetch-Site
    // check below still rejects真 cross-site callers.
    if (typeof origin === 'string' && origin !== '' && origin !== 'null' && serverOrigin !== '' && origin !== serverOrigin) return false
    const site = req.headers['sec-fetch-site']
    if (typeof site === 'string' && site !== '' && site !== 'same-origin' && site !== 'none') return false
    return true
  }

  /** Last few inbound requests, so a silent UI failure can be diagnosed. */
  const recentRequests = []
  const recordRequest = (req, method, route) => {
    recentRequests.push({
      at: Date.now(),
      method,
      route,
      origin: String(req.headers.origin ?? ''),
      site: String(req.headers['sec-fetch-site'] ?? ''),
      contentType: String(req.headers['content-type'] ?? ''),
      model: String(req.headers['x-read-aloud-client'] ?? ''),
      length: Number(req.headers['content-length'] ?? 0),
    })
    if (recentRequests.length > 20) recentRequests.shift()
  }

  /** Client-reported failures land here so a silent UI problem is diagnosable. */
  const clientLog = []
  const recordClientLog = (entry) => {
    clientLog.push({ at: Date.now(), ...entry })
    if (clientLog.length > 10) clientLog.shift()
  }

  ctx.effect(
    () => {
      const handler = async (req, res) => {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1')
        const route = url.pathname.slice(ROUTE_PREFIX.length) || '/'
        const method = req.method ?? 'GET'
        recordRequest(req, method, route)
        if (!isSameOrigin(req)) {
          sendJson(res, { ok: false, error: 'cross-origin request rejected' }, 403)
          return
        }
        try {
          if (method === 'GET' && route === '/config') {
            sendJson(res, {
              ok: true,
              settings,
              defaults: DEFAULTS,
              settingsPath: settingsPath(),
              audio: audioStats(audioStore),
              engineDir: engineDir(),
              enginePort: settings.enginePort,
              engine: await probeEngine(settings),
              childPid: engine.pid,
              voices: voices.list(),
              selectedVoice: currentVoice(),
            })
            return
          }
          if ((method === 'POST' || method === 'PATCH') && route === '/config') {
            const { json } = await readBody(req)
            settings = saveSettings(json)
            sendJson(res, { ok: true, settings })
            return
          }
          if (method === 'GET' && route === '/voices') {
            sendJson(res, { ok: true, voices: voices.list(), selectedVoice: currentVoice() })
            return
          }
          if (method === 'POST' && route === '/voices/upload') {
            const kind = (url.searchParams.get('kind') ?? '').toLowerCase()
            if (kind !== 'gpt' && kind !== 'sovits' && kind !== 'ref') throw new Error('kind 必须是 gpt、sovits 或 ref')
            const name = url.searchParams.get('name') ?? `upload-${Date.now()}`
            const { relative, target } = voices.modelTarget(kind, name)
            const bytes = await saveRequestBodyToFile(req, target, { validateWeights: kind !== 'ref' })
            sendJson(res, { ok: true, kind, path: relative, bytes })
            return
          }
          if (method === 'POST' && route === '/voices') {
            const { json } = await readBody(req)
            if (typeof json?.gpt !== 'string' || typeof json?.sovits !== 'string') {
              throw new Error('需要同时提供 GPT 模型与 SoVITS 模型')
            }
            // Version/base-model pre-check: fail here with a clear reason
            // instead of at the first weight switch, when the engine error is
            // far less specific.
            const engineRoot = engineDir()
            const pythonPath = path.join(engineRoot, 'runtime', 'python.exe')
            const pair = await checkPair({
              engineRoot,
              pythonPath,
              gptFile: path.join(engineRoot, json.gpt),
              sovitsFile: path.join(engineRoot, json.sovits),
            })
            if (pair.ok !== true) {
              sendJson(res, { ok: false, error: pair.reason ?? '模型版本不匹配' }, 400)
              return
            }
            const voice = voices.add({
              name: json.name,
              gpt: json.gpt,
              sovits: json.sovits,
              refAudio: json.refAudio,
              promptText: json.promptText,
              promptLang: json.promptLang,
              sovitsVersion: pair.sovits,
              gptVersion: pair.gpt,
            })
            sendJson(res, { ok: true, voice, voices: voices.list(), warning: pair.warning })
            return
          }
          if (method === 'POST' && route === '/voices/select') {
            const { json } = await readBody(req)
            const id = String(json?.id ?? '')
            if (voices.get(id).id !== id) throw new Error('找不到这个音色')
            settings = saveSettings({ voiceId: id })
            sendJson(res, { ok: true, settings, selectedVoice: currentVoice() })
            return
          }
          if (method === 'POST' && route === '/voices/delete') {
            const { json } = await readBody(req)
            const id = String(json?.id ?? '')
            if (settings.voiceId === id) settings = saveSettings({ voiceId: 'furina' })
            const removed = voices.remove(id)
            sendJson(res, { ok: removed, voices: voices.list(), selectedVoice: currentVoice() })
            return
          }
          if (method === 'POST' && route === '/speak') {
            const { json } = await readBody(req)
            sendJson(res, await speak(json.text ?? '', { useCache: json.useCache !== false }))
            return
          }
          if (method === 'GET' && route === '/health') {
            sendJson(res, { ok: true, engine: await probeEngine(settings) })
            return
          }
          if (method === 'GET' && route === '/last-answer') {
            const sessionId = url.searchParams.get('sessionId') ?? ''
            const session = sessionOf(ctx, sessionId)
            const last = lastTurnAnswer(session)
            telemetry.lastAnswerAt = Date.now()
            telemetry.lastAnswerSession = sessionId
            telemetry.lastAnswerFound = last?.id ?? ''
            sendJson(res, { ok: true, messageId: last?.id ?? null, text: messageText(last) })
            return
          }
          if (method === 'GET' && route === '/debug/auto') {
            sendJson(res, {
              ok: true,
              telemetry,
              recentRequests,
              audio: audioStats(audioStore),
              autoRead: settings.autoRead,
              engine: await probeEngine(settings),
            })
            return
          }
          if (method === 'POST' && route === '/read-message') {
            const { json } = await readBody(req)
            const messages = assistantMessages(sessionOf(ctx, json.sessionId ?? ''))
            const target = json.messageId === undefined || json.messageId === ''
              ? lastTextMessage(messages)
              : messages.find((m) => m.id === json.messageId) ?? findMessageAnywhere(ctx, json.messageId) ?? null
            if (target === null || target === undefined) {
              sendJson(res, { ok: false, error: '找不到这条回答' }, 404)
              return
            }
            const text = messageText(target)
            if (text === '') {
              sendJson(res, { ok: false, error: '这条回答没有可朗读的文本' }, 400)
              return
            }
            telemetry.readAt = Date.now()
            telemetry.readMessageId = target.id
            // A retained clip for this exact answer replays from disk, but only
            // when it was made with the currently selected voice/settings.
            const textHash = createHash('sha1').update(text).digest('hex')
            const voiceA = currentVoice()
            const signatureA = speechSignature(voiceA)
            const { entry: record } = findReplay(target.id, signatureA, textHash, voiceA.id)
            if (record !== null) {
              sendJson(res, {
                ok: true,
                url: `/dsh-read-aloud-gpt-sovits/audio/${record.id}.wav`,
                id: record.id,
                durationSec: record.durationSec,
                cached: true,
                replayed: true,
                spoken: record.spoken,
                messageId: target.id,
              })
              return
            }
            const payload = { ...(await speak(text, { messageId: target.id })), messageId: target.id }
            telemetry.readOk = true
            telemetry.readError = ''
            sendJson(res, payload)
            return
          }
          if (method === 'POST' && route === '/read-message-stream') {
            const { json } = await readBody(req)
            const messages = assistantMessages(sessionOf(ctx, json.sessionId ?? ''))
            const target = json.messageId === undefined || json.messageId === ''
              ? lastTurnAnswer(sessionOf(ctx, json.sessionId ?? ''))
              : messages.find((m) => m.id === json.messageId) ?? findMessageAnywhere(ctx, json.messageId) ?? null
            res.writeHead(200, {
              'Content-Type': 'application/x-ndjson; charset=utf-8',
              'Cache-Control': 'no-store',
              'X-Accel-Buffering': 'no',
            })
            const sendLine = (payload) => {
              try { res.write(`${JSON.stringify(payload)}\n`) } catch { /* client went away */ }
            }
            try {
              if (target === null || target === undefined) {
                sendLine({ type: 'error', error: '找不到这条回答' })
                return
              }
              const text = messageText(target)
              if (text === '') {
                sendLine({ type: 'error', error: '这条回答没有可朗读的文本' })
                return
              }
              const textHash = createHash('sha1').update(text).digest('hex')
              const voice = currentVoice()
              const signature = speechSignature(voice)
              const { entry: record } = findReplay(target.id, signature, textHash, voice.id)
              if (record !== null) {
                sendLine({
                  type: 'done',
                  id: record.id,
                  url: `/dsh-read-aloud-gpt-sovits/audio/${record.id}.wav`,
                  durationSec: record.durationSec,
                  cached: true,
                  replayed: true,
                  segments: 0,
                  messageId: target.id,
                })
                return
              }
              // Do NOT abort the engine fetch when the client disconnects:
              // undici surfaces that abort as an uncaught "terminated" error and
              // takes the whole host down. Playback stops on the client; the
              // current answer may finish synthesizing in the background.
              await withSynthLock(async () => {
                await ensureEngine({})
                let lastDone = null
                for await (const event of synthesizeStream(text, settings, { voice, ensureVoice })) {
                  if (event.type === 'done') lastDone = event
                  sendLine({ ...event, messageId: target.id })
                }
                if (lastDone !== null) {
                  audioStore.set(target.id, {
                    id: lastDone.id,
                    textHash,
                    signature,
                    params: 2,
                    createdAt: Date.now(),
                    durationSec: lastDone.durationSec,
                    spoken: lastDone.spoken,
                    voice: voice.id,
                  })
                  telemetry.readAt = Date.now()
                  telemetry.readMessageId = target.id
                  telemetry.readOk = true
                  telemetry.readError = ''
                }
              })
            } catch (error) {
              const message = error instanceof Error ? error.message : String(error)
              telemetry.readOk = false
              telemetry.readError = message
              sendLine({ type: 'error', error: message })
            } finally {
              try { res.end() } catch { /* already closed */ }
            }
            return
          }
          if (method === 'GET' && route === '/audio/stats') {
            sendJson(res, { ok: true, ...audioStats(audioStore) })
            return
          }
          if (method === 'POST' && route === '/audio/cleanup') {
            const { json } = await readBody(req)
            const enabled = json.enabled === undefined ? settings.autoCleanEnabled : Boolean(json.enabled)
            const days = json.days === undefined ? settings.autoCleanDays : Number(json.days)
            const result = audioStore.cleanup({ enabled, days })
            sendJson(res, { ok: true, ...result, ...audioStats(audioStore) })
            return
          }
          if (method === 'POST' && route === '/audio/clear') {
            let removed = 0
            try {
              for (const name of readdirSync(AUDIO_DIR)) {
                if (!name.endsWith('.wav')) continue
                try {
                  rmSync(path.join(AUDIO_DIR, name), { force: true })
                  removed += 1
                } catch {
                  // a clip in use stays until the browser releases it
                }
              }
            } catch {
              removed = 0
            }
            audioStore.cleanup({ enabled: true, days: 0 })
            sendJson(res, { ok: true, removed, ...audioStats(audioStore) })
            return
          }
          if (method === 'GET' && route === '/engine/status') {
            sendJson(res, { ok: true, engine: await probeEngine(settings), pid: engine.pid, dir: engineDir() })
            return
          }
          if (method === 'POST' && route === '/engine/start') {
            sendJson(res, { ...(await startEngine()), dir: engineDir(), port: settings.enginePort })
            return
          }
          if (method === 'POST' && route === '/engine/stop') {
            sendJson(res, await stopEngine())
            return
          }
          const audio = /^\/audio\/([a-f0-9]{8,32}(?:s\d{1,3})?)\.wav$/.exec(route)
          if (method === 'GET' && audio !== null) {
            const bytes = readCachedAudio(audio[1])
            if (bytes === null) {
              sendJson(res, { ok: false, error: '音频不存在或已清空' }, 404)
              return
            }
            sendWav(res, bytes)
            return
          }
          sendJson(res, { ok: false, error: `未知路由 ${method} ${route}` }, 404)
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          if (route === '/read-message') {
            telemetry.readOk = false
            telemetry.readError = message
          }
          logger?.warn?.(`[dsh-read-aloud-gpt-sovits] ${method} ${route}: ${message}`)
          sendJson(res, { ok: false, error: message }, 400)
        }
      }
      return ctx.webServer.register({ kind: 'prefix', path: ROUTE_PREFIX, handler })
    },
    'dsh-read-aloud-gpt-sovits: routes',
  )

  // ---- model tool ---------------------------------------------------------
  ctx.effect(
    () =>
      ctx.tools.register({
        name: 'speak',
        description:
          'Synthesize speech with the local GPT-SoVITS engine and return a playable audio URL. '
          + 'Pass the text you want spoken (Markdown is fine): symbols, paths, URLs, ports and emoji are '
          + 'normalized into Chinese readings automatically, and Chinese/English runs are synthesized with a '
          + 'fixed language each so the engine never guesses. Use it when the human asked to hear the content.',
        parameters: {
          text: { type: 'string', required: true, description: 'Text to speak. Its literal punctuation is kept as prosody.' },
          useCache: { type: 'boolean', description: 'Reuse a previously synthesized clip for identical input. Default true.' },
        },
        output: {
          schema: {
            type: 'object',
            additionalProperties: false,
            properties: {
              ok: { type: 'boolean' },
              id: { type: 'string' },
              url: { type: 'string' },
              durationSec: { type: 'number' },
              cached: { type: 'boolean' },
              spoken: { type: 'string' },
              truncated: { type: 'boolean' },
              parts: { type: 'number' },
              error: { type: 'string' },
              voice: { type: 'object', additionalProperties: true },
              segments: { type: 'array', items: { type: 'object', additionalProperties: true } },
            },
            required: ['ok'],
          },
          render: (_args, value) => {
            if (value === null || value === undefined) return [{ type: 'text', text: '未生成语音' }]
            if (value.ok !== true) return [{ type: 'text', text: `生成失败：${value.error ?? '未知错误'}` }]
            return [{
              type: 'text',
              text: `语音已生成：${value.url}（${value.durationSec} 秒，${value.segments?.length ?? 0} 段`
                + `${value.parts > 1 ? `，${value.parts} 段长文` : ''}，音色 ${value.voice?.name ?? '默认'}）`
                + `${value.truncated ? '\n注意：文本超过 8000 字，后半部分未朗读。' : ''}\n朗读文本：${value.spoken}`,
            }]
          },
        },
        async execute(args) {
          try {
            return await speak(args.text ?? '', { useCache: args.useCache !== false })
          } catch (error) {
            return { ok: false, url: '', durationSec: 0, cached: false, spoken: '', segments: [], error: error instanceof Error ? error.message : String(error) }
          }
        },
      }),
    'dsh-read-aloud-gpt-sovits: speak tool',
  )

  // ---- model guidance -----------------------------------------------------
  try {
    const systemPrompt = ctx.get('systemPrompt')
    if (systemPrompt !== undefined && systemPrompt !== null && typeof systemPrompt.section === 'function') {
      ctx.effect(
        () =>
          systemPrompt.section({
            name: 'tool:speak',
            order: 152,
            text:
              'Use `speak` when the human asks to hear something, and for short spoken confirmations. It returns '
              + 'a same-origin audio URL the human can play. Do not pre-rewrite symbols, paths or URLs yourself: '
              + 'the plugin normalizes them deterministically before synthesis.',
          }),
        'dsh-read-aloud-gpt-sovits: prompt section',
      )
    }
  } catch {
    // A host without the system-prompt service simply gets no guidance band.
  }

  registerSkill(ctx, logger)

  // Warm the engine on load: the first read otherwise waits 40-90 s.
  const preload = async () => {
    if (settings.preloadEngine !== true) return
    if (!existsSync(path.join(engineDir(), 'runtime', 'python.exe'))) return
    try {
      logger?.info?.('[dsh-read-aloud-gpt-sovits] 预加载引擎…')
      await ensureEngine({ engineTimeoutMs: 240000 })
      logger?.info?.('[dsh-read-aloud-gpt-sovits] 引擎已就绪')
    } catch (error) {
      logger?.warn?.(`[dsh-read-aloud-gpt-sovits] 预加载引擎失败：${error instanceof Error ? error.message : String(error)}`)
    }
  }
  {
    const timer = setTimeout(() => { void preload() }, 3500)
    timer.unref?.()
  }
}
