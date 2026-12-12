/**
 * 发布审计 — 在打包前确认包里没有模型、隐私与污染路径。
 *   node scripts/release-audit.mjs [package-root]
 *
 * 默认审计脚本所在目录的上一级（插件根）。检查：
 *   1. 模型权重/归档（runtime 之外）
 *   2. 用户数据（audio/、voices.json、settings.json）
 *   3. 个人路径与姓名等痕迹
 *   4. site-packages 里的路径注入（如 users.pth）
 */
import { readdirSync, readFileSync, statSync, existsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = process.argv[2] ? path.resolve(process.argv[2]) : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

const MODEL_EXT = new Set(['.ckpt', '.pth', '.pt', '.onnx', '.bin', '.safetensors', '.npz', '.npy'])
const ARCHIVE_EXT = new Set(['.zip', '.pkl', '.tar', '.gz'])
const TEXT_EXT = new Set(['.js', '.mjs', '.json', '.md', '.txt', '.yml', '.yaml', '.py', '.ps1', '.bat', '.sh', '.pth', '.cfg', '.ini'])
// Built from fragments so this audit script does not itself contain the literal patterns.
const PERSONAL = ['Heng' + 'Heng', 'Users' + '\\Heng', 'E:' + '\\Users', '可' + '莉_ZH', '芙' + '宁娜', '待站在那里' + '做什么', 'session-' + '2fe2']
const MAX_TEXT = 5 * 1024 * 1024

const problems = []
const walk = (dir, visit) => {
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name)
    let stat
    try { stat = statSync(full) } catch { continue }
    if (stat.isDirectory()) walk(full, visit)
    else visit(full, stat)
  }
}

walk(root, (full, stat) => {
  const relative = full.slice(root.length + 1)
  if (relative.endsWith('release-audit.mjs')) return
  const inRuntime = relative.includes('runtime' + path.sep)
  const ext = path.extname(full).toLowerCase()
  if (MODEL_EXT.has(ext) && !inRuntime) problems.push(`模型权重: ${relative}`)
  if (ARCHIVE_EXT.has(ext) && !inRuntime) problems.push(`模型归档/压缩包: ${relative}`)
  if (/^audio[\\/]/.test(relative) || /(^|[\\/])voices\.json$/.test(relative) || /read-aloud[\\/]settings\.json$/.test(relative)) {
    problems.push(`用户数据: ${relative}`)
  }
  // Path injections live in site-packages .pth files, which are inside runtime.
  if (ext === '.pth' && /site-packages[\\/][^\\/]+\.pth$/.test(relative)) {
    const pthText = readFileSync(full, 'utf8')
    if (/GPT-SoVITS/i.test(pthText) && /Users[\\/]/i.test(pthText)) {
      problems.push(`路径注入: ${relative}`)
    }
  }
  if (!inRuntime && TEXT_EXT.has(ext) && stat.size <= MAX_TEXT) {
    const text = readFileSync(full, 'utf8')
    for (const needle of PERSONAL) {
      if (text.includes(needle)) problems.push(`个人痕迹 [${needle}]: ${relative}`)
    }
  }
})

if (!existsSync(path.join(root, 'package.json'))) console.log('提示：根目录没有 package.json，可能指定错了审计目录。')

if (problems.length === 0) {
  console.log(`审计通过：${root}`)
  console.log('  无模型权重、无用户数据、无个人痕迹、无路径注入。')
  process.exit(0)
}

console.log(`审计发现 ${problems.length} 个问题：`)
for (const problem of problems.slice(0, 50)) console.log(`  - ${problem}`)
if (problems.length > 50) console.log(`  ...共 ${problems.length} 项`)
process.exit(1)
