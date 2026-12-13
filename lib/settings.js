import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import path from 'node:path'
import os from 'node:os'

const DSH_HOME = process.env.DSH_HOME && process.env.DSH_HOME !== '' ? process.env.DSH_HOME : path.join(os.homedir(), '.dsh')
const DIR = path.join(DSH_HOME, 'read-aloud-gpt-sovits')
const FILE = path.join(DIR, 'settings.json')

export const DEFAULTS = {
  enabled: true,
  baseUrl: 'http://127.0.0.1:9880',
  voiceId: 'default',
  refAudioPath: 'refs/reference.wav',
  promptText: '',
  promptLang: 'zh',
  speed: 1,
  gapMs: 40,
  maxChars: 600,
  volume: 1,
  autoRead: false,
  joinStyle: 'natural',
  pathStyle: 'summary',
  engineDir: '',
  enginePort: 9880,
  autoCleanEnabled: true,
  autoCleanDays: 30,
  joinStyleMigrated: false,
  // Prosody controls: the engine's defaults (temperature 1.0 / top_k 15) are
  // chatty and reproduce breaths and sighs; these are calmer.
  temperature: 0.7,
  topK: 8,
  topP: 0.9,
  repetitionPenalty: 1.3,
  // Segments shorter than this are merged into a neighbour to cut request count.
  mergeShortChars: 12,
  // Start the engine when the plugin loads instead of on the first read.
  preloadEngine: true,
  // Let the engine batch the sentences inside one request (faster, more VRAM).
  parallelInfer: true,
}

const NUMERIC = {
  speed: [0.5, 2], gapMs: [0, 800], maxChars: [80, 2000], volume: [0, 1], enginePort: [1024, 65535],
  autoCleanDays: [1, 3650], temperature: [0.1, 1.5], topK: [1, 30], topP: [0.1, 1],
  repetitionPenalty: [0.8, 2], mergeShortChars: [0, 60],
}

function coerce(patch) {
  const out = {}
  for (const [key, value] of Object.entries(patch ?? {})) {
    if (!(key in DEFAULTS)) continue
    if (key === 'enabled' || key === 'autoRead' || key === 'autoCleanEnabled' || key === 'joinStyleMigrated' || key === 'preloadEngine' || key === 'parallelInfer') out[key] = Boolean(value)
    else if (key === 'joinStyle') {
      if (value === 'word' || value === 'natural') out[key] = value
    } else if (key === 'pathStyle') {
      if (value === 'summary' || value === 'literal') out[key] = value
    } else if (key in NUMERIC) {
      const number = Number(value)
      if (!Number.isFinite(number)) continue
      const [min, max] = NUMERIC[key]
      out[key] = Math.min(max, Math.max(min, number))
    } else if (typeof value === 'string') {
      out[key] = value.trim()
    }
  }
  return out
}

export function loadSettings() {
  try {
    if (!existsSync(FILE)) return { ...DEFAULTS }
    const raw = JSON.parse(readFileSync(FILE, 'utf8'))
    return { ...DEFAULTS, ...coerce(raw) }
  } catch {
    return { ...DEFAULTS }
  }
}

export function saveSettings(patch) {
  const next = { ...loadSettings(), ...coerce(patch) }
  mkdirSync(DIR, { recursive: true })
  writeFileSync(FILE, `${JSON.stringify(next, null, 2)}\n`, 'utf8')
  return next
}

export function settingsPath() {
  return FILE
}
