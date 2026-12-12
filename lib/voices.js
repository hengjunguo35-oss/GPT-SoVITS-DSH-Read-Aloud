/**
 * Voice registry.
 *
 * A "voice" is the pair of inference weights the engine needs (GPT + SoVITS)
 * plus the reference clip that conditions the timbre. Imported files live under
 * <plugin>/engine/models so every path can be relative to the engine working
 * directory, which is what /set_gpt_weights and /set_sovits_weights expect.
 */
import { mkdirSync, existsSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import path from 'node:path'

// Default (built-in) voice: a zero-shot preset that uses the upstream base
// models plus a reference clip the user supplies. This repository ships no
// model files, so these paths are expected to be filled per docs/MODELS.md.
const BUILTIN = {
  id: 'default',
  name: '默认音色（零样本）',
  gpt: 'GPT_SoVITS/pretrained_models/s1v3.ckpt',
  sovits: 'GPT_SoVITS/pretrained_models/gsv-v4-pretrained/s2Gv4.pth',
  refAudio: 'refs/reference.wav',
  promptText: '你好，很高兴认识你。',
  promptLang: 'zh',
  builtin: true,
}

export function createVoiceStore(pluginDir) {
  const file = path.join(pluginDir, 'voices.json')
  const modelsDir = path.join(pluginDir, 'engine', 'models')

  const read = () => {
    let imported = []
    try {
      if (existsSync(file)) {
        const raw = JSON.parse(readFileSync(file, 'utf8'))
        if (Array.isArray(raw?.voices)) imported = raw.voices
      }
    } catch {
      imported = []
    }
    return [BUILTIN, ...imported.filter((voice) => voice?.id && voice.id !== BUILTIN.id)]
  }

  const write = (voices) => {
    mkdirSync(pluginDir, { recursive: true })
    writeFileSync(file, `${JSON.stringify({ voices: voices.filter((voice) => voice.builtin !== true) }, null, 2)}\n`, 'utf8')
  }

  return {
    modelsDir,
    list: () => read(),
    get(id) {
      const found = read().find((voice) => voice.id === id)
      return found ?? read()[0]
    },
    /** Resolve where an uploaded file should land, without writing it. */
    modelTarget(kind, originalName) {
      const safe = String(originalName).replace(/[\\/:*?"<>|]/g, '_').replace(/\.\./g, '_')
      const name = `${kind}_${Date.now().toString(36)}_${safe}`
      if (kind === 'ref') {
        const refsDir = path.join(modelsDir, '..', 'refs')
        mkdirSync(refsDir, { recursive: true })
        return { relative: `refs/${name}`, target: path.join(refsDir, name) }
      }
      mkdirSync(modelsDir, { recursive: true })
      return { relative: `models/${name}`, target: path.join(modelsDir, name) }
    },

    /** Move an uploaded file into the engine tree and return its engine-relative path. */
    saveModel(kind, originalName, bytes) {
      const { relative, target } = this.modelTarget(kind, originalName)
      writeFileSync(target, bytes)
      return relative
    },
    add({ name, gpt, sovits, refAudio, promptText, promptLang, sovitsVersion, gptVersion }) {
      const voices = read()
      const id = `voice-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
      const voice = {
        id,
        name: String(name || '未命名音色').slice(0, 40),
        gpt,
        sovits,
        refAudio: refAudio || BUILTIN.refAudio,
        promptText: promptText || '',
        promptLang: promptLang || 'zh',
        ...(typeof sovitsVersion === 'string' ? { sovitsVersion } : {}),
        ...(typeof gptVersion === 'string' ? { gptVersion } : {}),
        builtin: false,
      }
      write([...voices, voice])
      return voice
    },
    /** Patch metadata fields of one imported voice (used for version backfill). */
    updateMeta(id, patch) {
      const voices = read()
      const target = voices.find((voice) => voice.id === id && voice.builtin !== true)
      if (target === undefined) return false
      Object.assign(target, patch)
      write(voices)
      return true
    },

    remove(id) {
      const voices = read()
      const target = voices.find((voice) => voice.id === id && voice.builtin !== true)
      if (target === undefined) return false
      const remaining = voices.filter((voice) => voice.id !== id)
      write(remaining)
      const referenced = new Set(remaining.flatMap((voice) => [voice.gpt, voice.sovits, voice.refAudio]))
      const dirs = { gpt: modelsDir, sovits: modelsDir, ref: path.join(modelsDir, '..', 'refs') }
      for (const rel of [target.gpt, target.sovits, target.refAudio]) {
        if (typeof rel !== 'string') continue
        // Never delete a file another voice still points at, and never touch the
        // shipped built-in reference clip.
        if (rel === BUILTIN.refAudio || referenced.has(rel)) continue
        const kind = rel.startsWith('refs/') ? 'ref' : rel.startsWith('models/') ? 'gpt' : null
        if (kind === null) continue
        try {
          rmSync(path.join(dirs[kind], path.basename(rel)), { force: true })
        } catch {
          // a locked file stays on disk; the registry entry is gone either way
        }
      }
      return true
    },
  }
}

export { BUILTIN }
