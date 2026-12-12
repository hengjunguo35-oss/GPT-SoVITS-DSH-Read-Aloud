/**
 * Weight inspection and compatibility checks.
 *
 * GPT-SoVITS stores a version tag in the first two bytes of SoVITS weights
 * (00..06) and keeps the GPT base name inside the checkpoint config, so an
 * imported pair can be checked without loading any model into the engine.
 */
import { execFile } from 'node:child_process'
import { openSync, readSync, closeSync, existsSync } from 'node:fs'
import path from 'node:path'

const HEADER_VERSIONS = {
  '00': { sovits: 'v1', family: 'v12' },
  '01': { sovits: 'v2', family: 'v12' },
  '02': { sovits: 'v3', family: 'v34' },
  '03': { sovits: 'v3-lora', family: 'v34' },
  '04': { sovits: 'v4-lora', family: 'v34' },
  '05': { sovits: 'v2Pro', family: 'v34' },
  '06': { sovits: 'v2ProPlus', family: 'v34' },
}

/** Base SoVITS file each version needs, relative to GPT_SoVITS/pretrained_models. */
const BASE_FILES = {
  v1: ['s2G488k.pth'],
  v2: ['gsv-v2final-pretrained/s2G2333k.pth'],
  v3: ['s2Gv3.pth'],
  'v3-lora': ['s2Gv3.pth'],
  'v4-lora': ['gsv-v4-pretrained/s2Gv4.pth', 'gsv-v4-pretrained/vocoder.pth'],
  v2Pro: ['v2Pro/s2Gv2Pro.pth'],
  v2ProPlus: ['v2Pro/s2Gv2ProPlus.pth'],
}

export function sovitsVersionOf(file) {
  let fd
  try {
    fd = openSync(file, 'r')
    const buffer = Buffer.alloc(2)
    const read = readSync(fd, buffer, 0, 2, 0)
    if (read < 2) return null
    const tag = buffer.toString('latin1')
    return HEADER_VERSIONS[tag] ?? null
  } catch {
    return null
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd) } catch { /* already closed */ }
    }
  }
}

/** Read `config.pretrained_s1` (and output_dir) from a GPT checkpoint. */
export function gptInfoOf(file, pythonPath, cwd) {
  return new Promise((resolve) => {
    const script = [
      'import sys, json, torch',
      'p = sys.argv[1]',
      'd = torch.load(p, map_location="cpu", weights_only=False)',
      'c = d.get("config", {})',
      'print(json.dumps({"pretrained_s1": c.get("pretrained_s1"), "output_dir": c.get("output_dir")}, ensure_ascii=False))',
    ].join('\n')
    execFile(pythonPath, ['-c', script, file], { cwd, timeout: 120000, windowsHide: true }, (error, stdout) => {
      if (error !== null) {
        resolve(null)
        return
      }
      try {
        resolve(JSON.parse(String(stdout).trim().split('\n').pop()))
      } catch {
        resolve(null)
      }
    })
  })
}

export function gptFamilyOf(info) {
  const base = String(info?.pretrained_s1 ?? '').toLowerCase()
  const out = String(info?.output_dir ?? '').toLowerCase()
  if (base.includes('s1v3')) return { family: 'v34', label: out.includes('_v4') ? 'v4' : 'v3-family' }
  if (base.includes('5kh')) return { family: 'v12', label: 'v2' }
  if (base.includes('2kh')) return { family: 'v12', label: 'v1' }
  if (out.includes('_v4')) return { family: 'v34', label: 'v4' }
  if (out.includes('_v3')) return { family: 'v34', label: 'v3-family' }
  return null
}

export function missingBaseFiles(engineRoot, sovitsVersion) {
  const required = BASE_FILES[sovitsVersion] ?? []
  const missing = []
  for (const rel of required) {
    if (!existsSync(path.join(engineRoot, 'GPT_SoVITS', 'pretrained_models', rel))) missing.push(rel)
  }
  return missing
}

/**
 * Decide whether the pair can run. Returns { ok, reason, sovits, gpt }.
 * Unknown information never blocks an import — only a proven mismatch does.
 */
export function checkPair({ engineRoot, pythonPath, gptFile, sovitsFile }) {
  const sovits = sovitsVersionOf(sovitsFile)
  if (sovits === null) {
    return { ok: false, reason: '这个 SoVITS 文件的版本头无法识别（既不是标准权重也不是 LoRA 权重）' }
  }
  const missing = missingBaseFiles(engineRoot, sovits.sovits)
  if (missing.length > 0) {
    return {
      ok: false,
      reason: `缺少 ${sovits.sovits} 所需的底模：${missing.join('、')}`,
      sovits: sovits.sovits,
    }
  }
  return gptInfoOf(gptFile, pythonPath, engineRoot).then((gptInfo) => {
    const gpt = gptFamilyOf(gptInfo)
    if (gpt === null) {
      return { ok: true, sovits: sovits.sovits, gpt: '未知', warning: '无法从 GPT 权重读出训练版本，跳过配对校验' }
    }
    if (gpt.family !== sovits.family) {
      return {
        ok: false,
        reason: `GPT 权重属于 ${gpt.label}，SoVITS 权重属于 ${sovits.sovits}，两者不属于同一代，混合使用会报“权重不匹配”`,
        sovits: sovits.sovits,
        gpt: gpt.label,
      }
    }
    return { ok: true, sovits: sovits.sovits, gpt: gpt.label }
  })
}
