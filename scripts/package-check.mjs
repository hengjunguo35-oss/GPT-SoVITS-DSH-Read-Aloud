/**
 * 环境自检 — 发布版（不含任何模型文件）
 *   node scripts/package-check.mjs
 *
 * 检查两类内容：
 *   1. 运行时（必需）：Python 运行时、推理入口、插件代码
 *   2. 模型（用户自备）：基础模型与参考音频按 docs/MODELS.md 放置
 *
 * 运行时缺失 → 退出码 1；仅模型缺失 → 退出码 0，但打印清晰的放置指引。
 */
import { existsSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const pluginDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const engine = path.join(pluginDir, 'engine')

const runtime = [
  ['runtime/python.exe', '内置 Python 运行时'],
  ['api_v2.py', '推理服务入口'],
  ['GPT_SoVITS', '推理代码目录'],
  ['GPT_SoVITS/pretrained_models', '基础模型目录'],
]

const models = [
  ['GPT_SoVITS/pretrained_models/chinese-hubert-base', 'CNHuBERT 底模'],
  ['GPT_SoVITS/pretrained_models/chinese-roberta-wwm-ext-large', 'BERT 底模'],
  ['GPT_SoVITS/pretrained_models/s1v3.ckpt', 'v3/v4/v2Pro GPT 底模'],
  ['GPT_SoVITS/pretrained_models/s2Gv3.pth', 'v3 SoVITS 底模'],
  ['GPT_SoVITS/pretrained_models/gsv-v4-pretrained/s2Gv4.pth', 'v4 SoVITS 底模'],
  ['GPT_SoVITS/pretrained_models/gsv-v4-pretrained/vocoder.pth', 'v4 声码器'],
  ['GPT_SoVITS/pretrained_models/v2Pro/s2Gv2Pro.pth', 'v2Pro SoVITS 底模'],
  ['GPT_SoVITS/pretrained_models/v2Pro/s2Gv2ProPlus.pth', 'v2ProPlus SoVITS 底模'],
  ['GPT_SoVITS/pretrained_models/gsv-v2final-pretrained/s2G2333k.pth', 'v2 SoVITS 底模'],
  ['GPT_SoVITS/pretrained_models/s2G488k.pth', 'v1 SoVITS 底模'],
  ['refs/reference.wav', '默认音色的参考音频'],
]

const check = (items, label) => {
  let missing = 0
  for (const [relative, name] of items) {
    const full = path.join(engine, relative)
    const exists = existsSync(full)
    if (!exists) missing += 1
    let extra = ''
    if (exists) {
      const stat = statSync(full)
      extra = stat.isDirectory() ? '  (dir)' : `  (${(stat.size / 1048576).toFixed(1)} MB)`
    }
    console.log(`${exists ? 'OK  ' : 'MISS'} ${name.padEnd(20, ' ')} ${relative}${extra}`)
  }
  console.log(label === 'runtime'
    ? `\n运行时：${items.length - missing}/${items.length} 就绪`
    : `\n模型：${items.length - missing}/${items.length} 就绪`)
  return missing
}

const runtimeMissing = check(runtime, 'runtime')
const modelMissing = check(models, 'models')

if (runtimeMissing > 0) {
  console.error('\n运行时缺失：这不是完整的发行版。源码方式请把「设置 → 朗读 → 高级 → 引擎目录」指向你自己的 GPT-SoVITS 目录。')
  process.exit(1)
}

if (modelMissing > 0) {
  console.log('\n模型未就绪（这是正常的：发布版不附带任何模型文件）。')
  console.log('请按 docs/MODELS.md 放置基础模型与参考音频，或在设置页导入你自己训练的音色。')
  console.log('官方仓库与教程见 RESOURCES.txt。')
  process.exit(0)
}

console.log('\n运行时与模型均已就绪。')
