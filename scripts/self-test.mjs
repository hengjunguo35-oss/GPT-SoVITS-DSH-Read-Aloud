/**
 * Self-test for the speech engine layer (no DSH host required).
 *   node scripts/self-test.mjs ["optional text"]
 * Normalizes the text, prints the segments, synthesizes through the local
 * GPT-SoVITS service and writes the joined WAV next to the workspace.
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'

import { loadSettings } from '../lib/settings.js'
import { toSpeakable, speechSegments } from '../lib/tn.js'
import { synthesize, probeEngine } from '../lib/synth.js'

const settings = loadSettings()
const raw = process.argv[2]
  ?? '## 结论：本地方案已跑通 ✅\n使用 GPT-SoVITS + DSH 插件，推理 3.3 秒，显存 7.0/8.1 GB，成本 ¥0.02/分钟。\n关键指标：CTR 提升 +12.5%，延迟下降 38%，成功率 ≥ 99.2%。\n配置在 D:\\work\\tts\\config\\tts_infer.yaml，服务地址 http://127.0.0.1:9880/tts。\n下一步：subagent_fork 拆任务 → 跑 python -m pytest → present 交付。'

const engine = await probeEngine(settings)
console.log('engine:', JSON.stringify(engine))
if (!engine.ok) {
  console.error('引擎不可达：', engine.message ?? engine.status)
  process.exit(2)
}

const spoken = toSpeakable(raw, { joinStyle: settings.joinStyle, pathStyle: settings.pathStyle })
const segments = speechSegments(spoken)
console.log('--- 归一化 ---')
console.log(spoken)
console.log('--- 分段 ---')
for (const segment of segments) console.log(`[${segment.lang}] ${segment.text}`)

if (process.env.DRY === '1') {
  for (const style of ['word', 'natural']) {
    const text2 = toSpeakable(raw, { joinStyle: style, pathStyle: settings.pathStyle })
    const segs = speechSegments(text2)
    console.log(`segment count (${style}) = ${segs.length}  chars=${text2.length}`)
  }
  const literal = speechSegments(toSpeakable(raw, { joinStyle: 'word', pathStyle: 'literal' }))
  console.log(`segment count (literal path) = ${literal.length}`)
  console.log('(dry run: 未合成)')
  process.exit(0)
}

const result = await synthesize(raw, settings, { useCache: false })
console.log('--- 结果 ---')
console.log(JSON.stringify({ durationSec: result.durationSec, segments: result.segments.length, cached: result.cached }, null, 2))

const outDir = path.resolve(process.cwd())
mkdirSync(outDir, { recursive: true })
const outFile = path.join(outDir, 'read-aloud-selftest.wav')
writeFileSync(outFile, result.file === undefined ? Buffer.alloc(0) : (await import('node:fs')).readFileSync(result.file))
console.log('wrote', outFile)
