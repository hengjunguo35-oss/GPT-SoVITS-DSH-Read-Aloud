import { createHash } from 'node:crypto'
import { mkdirSync, existsSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import path from 'node:path'
import os from 'node:os'

import { toSpeakable, speechSegments, mergeShortSegments } from './tn.js'

const CACHE_DIR_DEFAULT = path.join(os.tmpdir(), 'dsh-read-aloud-gpt-sovits')
let AUDIO_DIR = CACHE_DIR_DEFAULT

/** Point clip storage at the plugin directory (unified management). */
export function setAudioDir(dir) {
  AUDIO_DIR = dir
}

function parseWav(buffer) {
  const view = Buffer.from(buffer)
  if (view.toString('ascii', 0, 4) !== 'RIFF' || view.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error('引擎返回的不是 WAV 数据')
  }
  let offset = 12
  let fmt = null
  let data = null
  while (offset + 8 <= view.length) {
    const id = view.toString('ascii', offset, offset + 4)
    const size = view.readUInt32LE(offset + 4)
    const body = offset + 8
    if (id === 'fmt ') {
      fmt = {
        channels: view.readUInt16LE(body + 2),
        sampleRate: view.readUInt32LE(body + 4),
        bitsPerSample: view.readUInt16LE(body + 14),
      }
    } else if (id === 'data') {
      data = view.subarray(body, Math.min(body + size, view.length))
    }
    offset = body + size + (size % 2)
  }
  if (fmt === null || data === null) throw new Error('WAV 数据缺少 fmt/data 块')
  return { ...fmt, data }
}

function buildWav(chunks, { sampleRate, channels, bitsPerSample }, gapMs) {
  const bytesPerFrame = (bitsPerSample / 8) * channels
  const gapFrames = Math.round((sampleRate * gapMs) / 1000)
  const gap = Buffer.alloc(gapFrames * bytesPerFrame)
  const parts = []
  chunks.forEach((chunk, index) => {
    if (index > 0 && gapFrames > 0) parts.push(gap)
    parts.push(chunk)
  })
  const body = Buffer.concat(parts)
  const header = Buffer.alloc(44)
  header.write('RIFF', 0, 'ascii')
  header.writeUInt32LE(36 + body.length, 4)
  header.write('WAVE', 8, 'ascii')
  header.write('fmt ', 12, 'ascii')
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20)
  header.writeUInt16LE(channels, 22)
  header.writeUInt32LE(sampleRate, 24)
  header.writeUInt32LE(sampleRate * bytesPerFrame, 28)
  header.writeUInt16LE(bytesPerFrame, 32)
  header.writeUInt16LE(bitsPerSample, 34)
  header.write('data', 36, 'ascii')
  header.writeUInt32LE(body.length, 40)
  return Buffer.concat([header, body])
}

async function requestSegment(segment, settings, voice, signal) {
  const url = `${settings.baseUrl.replace(/\/+$/, '')}/tts`
  const payload = {
    text: segment.text,
    text_lang: segment.lang,
    ref_audio_path: voice.refAudio,
    prompt_text: voice.promptText,
    prompt_lang: voice.promptLang,
    text_split_method: 'cut5',
    media_type: 'wav',
    streaming_mode: false,
    speed_factor: settings.speed,
    temperature: Number(settings.temperature ?? 1),
    top_k: Number(settings.topK ?? 15),
    top_p: Number(settings.topP ?? 1),
    repetition_penalty: Number(settings.repetitionPenalty ?? 1.35),
    seed: Number(settings.seed ?? -1),
    batch_size: 1,
    parallel_infer: settings.parallelInfer !== false,
  }
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
    body: JSON.stringify(payload),
    signal,
  })
  if (!response.ok) {
    const detail = await response.text().catch(() => '')
    throw new Error(`引擎返回 ${response.status}${detail === '' ? '' : `: ${detail.slice(0, 300)}`}`)
  }
  return Buffer.from(await response.arrayBuffer())
}

/** Cheap liveness probe for the local engine. */
export async function probeEngine(settings) {
  const base = settings.baseUrl.replace(/\/+$/, '')
  try {
    const response = await fetch(`${base}/docs`, { signal: AbortSignal.timeout(4000) })
    return { ok: response.status < 500, status: response.status }
  } catch (error) {
    return { ok: false, status: 0, message: error instanceof Error ? error.message : String(error) }
  }
}

/** Split by sentence so each part stays under `limit` characters. */
function splitIntoParts(text, limit) {
  const sentences = text.split(/(?<=[。！？!?；;])/)
  const parts = []
  let buffer = ''
  for (const sentence of sentences) {
    if (buffer !== '' && buffer.length + sentence.length > limit) {
      parts.push(buffer)
      buffer = ''
    }
    buffer += sentence
    if (buffer.length >= limit) {
      parts.push(buffer)
      buffer = ''
    }
  }
  if (buffer.trim() !== '') parts.push(buffer)
  return parts.length === 0 ? [text] : parts
}

/**
 * Normalize, split into paragraphs, segment by language, synthesize each
 * segment with a fixed `text_lang`, then join the PCM into one WAV.
 *
 * Nothing is silently dropped any more: text longer than `maxChars` becomes
 * several parts, and a part with more than MAX_SEGMENTS segments is batched
 * into several engine calls.
 */
export async function synthesize(rawText, settings, options = {}) {
  const text = String(rawText ?? '').trim()
  if (text === '') throw new Error('没有可朗读的文本')
  const voice = options.voice ?? {
    refAudio: settings.refAudioPath,
    promptText: settings.promptText,
    promptLang: settings.promptLang,
  }

  const limit = Math.max(80, Number(settings.maxChars) || 600)
  const MAX_SEGMENTS = 24
  const MAX_TOTAL_CHARS = 8000
  const allParts = splitIntoParts(text, limit)
  const parts = []
  let totalChars = 0
  for (const part of allParts) {
    if (totalChars >= MAX_TOTAL_CHARS) break
    parts.push(part)
    totalChars += part.length
  }
  const truncated = parts.length < allParts.length

  const spokenParts = []
  const batches = []
  for (const part of parts) {
    const spokenPart = toSpeakable(part, { joinStyle: settings.joinStyle, pathStyle: settings.pathStyle })
    if (spokenPart.trim() === '') continue
    spokenParts.push(spokenPart)
    const segments = mergeShortSegments(speechSegments(spokenPart), settings.mergeShortChars)
    for (let index = 0; index < segments.length; index += MAX_SEGMENTS) {
      batches.push(segments.slice(index, index + MAX_SEGMENTS))
    }
  }
  if (batches.length === 0) throw new Error('文本规范化后为空')
  const spoken = spokenParts.join('\n')
  const segments = batches.flat()

  // Cache only on what actually changes the audio: any unrelated setting
  // (volume, auto-read, cleanup) must not invalidate an existing clip.
  const cacheKey = createHash('sha1')
    .update(JSON.stringify({
      spoken,
      voiceId: voice.id ?? 'custom',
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
    }))
    .digest('hex')
    .slice(0, 16)
  const file = path.join(AUDIO_DIR, `${cacheKey}.wav`)
  const url = `/dsh-read-aloud-gpt-sovits/audio/${cacheKey}.wav`

  if (existsSync(file) && options.useCache !== false) {
    const parsed = parseWav(readFileSync(file))
    return {
      id: cacheKey,
      file,
      url,
      cached: true,
      segments,
      parts: parts.length,
      spoken,
      truncated,
      durationSec: Math.round((parsed.data.length / (parsed.sampleRate * parsed.channels * (parsed.bitsPerSample / 8))) * 100) / 100,
    }
  }

  if (typeof options.ensureVoice === 'function') await options.ensureVoice(voice)

  const signal = AbortSignal.timeout(Number(options.timeoutMs ?? 300000))
  const renderOnce = async () => {
    const chunks = []
    let format = null
    for (const batch of batches) {
      for (const segment of batch) {
        const buffer = await requestSegment(segment, settings, voice, signal)
        const parsed = parseWav(buffer)
        format = format ?? { sampleRate: parsed.sampleRate, channels: parsed.channels, bitsPerSample: parsed.bitsPerSample }
        chunks.push(parsed.data)
      }
    }
    const joined = buildWav(chunks, format, settings.gapMs)
    const seconds = joined.length / (format.sampleRate * format.channels * (format.bitsPerSample / 8))
    return { wav: joined, format, seconds }
  }

  // The very first inference right after the engine boots can come back
  // degenerate (a fraction of a second at the wrong rate). One retry is much
  // cheaper than making the human click again.
  let rendered = await renderOnce()
  const expectedSeconds = Math.min(spoken.length, 2000) * 0.06
  if (rendered.seconds < Math.max(0.8, expectedSeconds)) {
    rendered = await renderOnce()
  }
  const wav = rendered.wav
  const format = rendered.format

  mkdirSync(AUDIO_DIR, { recursive: true })
  try {
    writeFileSync(file, wav)
  } catch (error) {
    // Antivirus or a concurrent reader can hold the freshly written file.
    await new Promise((resolve) => setTimeout(resolve, 120))
    writeFileSync(file, wav)
  }

  return {
    id: cacheKey,
    file,
    url,
    cached: false,
    segments,
    parts: parts.length,
    spoken,
    truncated,
    durationSec: Math.round((wav.length / (format.sampleRate * format.channels * (format.bitsPerSample / 8))) * 100) / 100,
  }
}

export function readCachedAudio(id) {
  if (!/^[a-f0-9]{8,32}(s\d{1,3})?$/.test(id)) return null
  const file = path.join(AUDIO_DIR, `${id}.wav`)
  if (!existsSync(file)) return null
  return readFileSync(file)
}

/**
 * Same preparation as synthesize(), but yields one clip per segment so the
 * Client can start playing after the first segment instead of waiting for the
 * whole answer. Ends with a `done` event carrying the joined clip.
 */
export async function* synthesizeStream(rawText, settings, options = {}) {
  const text = String(rawText ?? '').trim()
  if (text === '') throw new Error('没有可朗读的文本')
  const voice = options.voice ?? {
    refAudio: settings.refAudioPath,
    promptText: settings.promptText,
    promptLang: settings.promptLang,
  }

  const limit = Math.max(80, Number(settings.maxChars) || 600)
  const MAX_SEGMENTS = 24
  const MAX_TOTAL_CHARS = 8000
  const allParts = splitIntoParts(text, limit)
  const parts = []
  let totalChars = 0
  for (const part of allParts) {
    if (totalChars >= MAX_TOTAL_CHARS) break
    parts.push(part)
    totalChars += part.length
  }
  const truncated = parts.length < allParts.length

  const spokenParts = []
  const batches = []
  for (const part of parts) {
    const spokenPart = toSpeakable(part, { joinStyle: settings.joinStyle, pathStyle: settings.pathStyle })
    if (spokenPart.trim() === '') continue
    spokenParts.push(spokenPart)
    const segments = mergeShortSegments(speechSegments(spokenPart), settings.mergeShortChars)
    for (let index = 0; index < segments.length; index += MAX_SEGMENTS) {
      batches.push(segments.slice(index, index + MAX_SEGMENTS))
    }
  }
  if (batches.length === 0) throw new Error('文本规范化后为空')
  const spoken = spokenParts.join('\n')
  const segments = batches.flat()

  const cacheKey = createHash('sha1')
    .update(JSON.stringify({
      spoken,
      voiceId: voice.id ?? 'custom',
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
    }))
    .digest('hex')
    .slice(0, 16)
  const file = path.join(AUDIO_DIR, `${cacheKey}.wav`)
  const url = `/dsh-read-aloud-gpt-sovits/audio/${cacheKey}.wav`

  if (existsSync(file) && options.useCache !== false) {
    const parsed = parseWav(readFileSync(file))
    yield {
      type: 'done',
      id: cacheKey,
      url,
      cached: true,
      segments: segments.length,
      parts: parts.length,
      spoken,
      truncated,
      durationSec: Math.round((parsed.data.length / (parsed.sampleRate * parsed.channels * (parsed.bitsPerSample / 8))) * 100) / 100,
    }
    return
  }

  if (typeof options.ensureVoice === 'function') await options.ensureVoice(voice)

  const signal = AbortSignal.timeout(Number(options.timeoutMs ?? 300000))
  mkdirSync(AUDIO_DIR, { recursive: true })
  const chunks = []
  const segmentFiles = []
  let format = null

  for (let index = 0; index < segments.length; index += 1) {
    const buffer = await requestSegment(segments[index], settings, voice, signal)
    const parsed = parseWav(buffer)
    format = format ?? { sampleRate: parsed.sampleRate, channels: parsed.channels, bitsPerSample: parsed.bitsPerSample }
    chunks.push(parsed.data)
    const clipId = `${cacheKey}s${index}`
    const clipFile = path.join(AUDIO_DIR, `${clipId}.wav`)
    writeFileSync(clipFile, buildWav([parsed.data], format, 0))
    segmentFiles.push(clipFile)
    yield {
      type: 'clip',
      id: clipId,
      url: `/dsh-read-aloud-gpt-sovits/audio/${clipId}.wav`,
      index,
      total: segments.length,
      durationSec: Math.round((parsed.data.length / (parsed.sampleRate * parsed.channels * (parsed.bitsPerSample / 8))) * 100) / 100,
    }
  }

  const wav = buildWav(chunks, format, settings.gapMs)
  try {
    writeFileSync(file, wav)
  } catch {
    await new Promise((resolve) => setTimeout(resolve, 120))
    writeFileSync(file, wav)
  }

  yield {
    type: 'done',
    id: cacheKey,
    url,
    cached: false,
    segments: segments.length,
    parts: parts.length,
    spoken,
    truncated,
    durationSec: Math.round((wav.length / (format.sampleRate * format.channels * (format.bitsPerSample / 8))) * 100) / 100,
  }

  // Segment clips exist only so the Client can start playing early. Delete them
  // after the last one has surely been fetched; without this every streamed
  // answer leaves a dozen orphan files behind.
  if (segmentFiles.length > 0) {
    const timer = setTimeout(() => {
      for (const segmentFile of segmentFiles) {
        try {
          rmSync(segmentFile, { force: true })
        } catch {
          // a clip the browser still holds stays until the next cleanup
        }
      }
    }, 60_000)
    timer.unref?.()
  }
}

export function cacheDir() {
  return AUDIO_DIR
}
