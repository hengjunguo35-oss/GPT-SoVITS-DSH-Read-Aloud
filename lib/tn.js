/**
 * Text normalization for read-aloud speech.
 *
 * Goal: turn model-facing Markdown/technical text into something a
 * Chinese-first TTS frontend can actually pronounce. Symbols that are not in
 * the acoustic model's phoneme table are replaced by their Chinese readings
 * BEFORE synthesis; pause punctuation (，。；：？！) is preserved untouched so
 * the model still uses it for prosody.
 */

const DIGITS = '零一二三四五六七八九'

/** 9880 -> 九八八零 (ports, ids and other digit strings must not become a number). */
export function digitsToChinese(value) {
  return String(value).replace(/\d/g, (d) => DIGITS[Number(d)] ?? d)
}

const CJK = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/
const PUNCT = /[，。；：？！、,.;:?!…—]/
/** A dot or comma between digits belongs to the number, not to the prosody. */
const isNumberSeparator = (text, index) => {
  const ch = text[index]
  if (ch !== '.' && ch !== ',') return false
  const before = text[index - 1] ?? ''
  const after = text[index + 1] ?? ''
  return /\d/.test(before) && /\d/.test(after)
}

/**
 * Split speakable text into language runs.
 *
 * Rules that matter for quality:
 *  - whitespace belongs to the current run (an English phrase stays ONE segment);
 *  - digits inherit the current run's language, so `推理 3.3 秒` stays Chinese;
 *  - punctuation flushes the run and attaches to the previous segment;
 *  - adjacent runs of the same language merge.
 */
export function speechSegments(text) {
  const runs = []
  let current = ''
  let currentScript = null

  const flush = () => {
    if (current !== '') runs.push({ script: currentScript, text: current })
    current = ''
    currentScript = null
  }

  for (let index = 0; index < text.length; index += 1) {
    const ch = text[index]
    if (/\s/.test(ch)) {
      if (current !== '') current += ' '
      continue
    }
    if (isNumberSeparator(text, index)) {
      if (current === '') currentScript = 'zh'
      current += ch
      continue
    }
    if (PUNCT.test(ch)) {
      flush()
      runs.push({ script: 'punct', text: ch })
      continue
    }
    const script = CJK.test(ch) ? 'zh' : /[A-Za-z]/.test(ch) ? 'en' : /\d/.test(ch) ? currentScript ?? 'zh' : 'punct'
    if (script === 'punct') {
      flush()
      runs.push({ script: 'punct', text: ch })
      continue
    }
    if (currentScript !== null && script !== currentScript) flush()
    current += ch
    currentScript = script
  }
  flush()

  const segments = []
  for (const run of runs) {
    if (run.script === 'punct') {
      if (segments.length > 0) segments[segments.length - 1].text += run.text
      else segments.push({ lang: 'zh', text: run.text })
      continue
    }
    const text2 = run.text.replace(/\s+/g, ' ').trim()
    if (text2 === '') continue
    if (segments.length > 0 && segments[segments.length - 1].lang === run.script) {
      segments[segments.length - 1].text += ' ' + text2
    } else {
      segments.push({ lang: run.script, text: text2 })
    }
  }

  // A one- or two-letter Latin fragment next to Chinese needs its own request but
  // reads better joined into the following word than standing alone.
  for (let i = 0; i < segments.length - 1; i += 1) {
    if (segments[i].lang === 'en' && segments[i].text.replace(/[^A-Za-z]/g, '').length <= 2
      && segments[i + 1].lang === 'en') {
      segments[i + 1].text = `${segments[i].text} ${segments[i + 1].text}`
      segments.splice(i, 1)
      i -= 1
    }
  }
  return segments.filter((segment) => segment.text.trim() !== '')
}

/**
 * Merge very short segments into a neighbour so the engine is called fewer
 * times. Each call resets prosody context, and tiny fragments are where
 * audible breaths/sighs come from.
 */
export function mergeShortSegments(segments, minChars) {
  const minimum = Number(minChars)
  if (!Number.isFinite(minimum) || minimum <= 0 || segments.length <= 1) return segments
  const coreLength = (value) => value.replace(/[^\p{L}\p{N}]/gu, '').length
  const firstKept = coreLength(segments[0].text) >= Math.max(6, minimum / 2)
  const out = [{ ...segments[0] }]
  for (let index = 1; index < segments.length; index += 1) {
    const segment = segments[index]
    const previous = out[out.length - 1]
    const sameLang = previous.lang === segment.lang
    const previousLength = coreLength(previous.text)
    const segmentLength = coreLength(segment.text)
    const mayMerge = sameLang && (segmentLength < minimum || previousLength < minimum)
    // A short English token inside Chinese is spoken letter-by-letter anyway;
    // keeping it in the same request avoids a separate engine call per token.
    const foreignMerge = !sameLang && previous.lang === 'zh' && segment.lang === 'en'
      && segmentLength <= minimum + 4
    const blocked = firstKept && out.length === 1
    if ((mayMerge || foreignMerge) && !blocked) {
      previous.text = previous.text + (segment.lang === 'en' ? ' ' : '') + segment.text
      continue
    }
    out.push({ ...segment })
  }
  return out
}

/**
 * Split an over-long first segment so playback can start before the whole
 * paragraph is synthesized. Later segments are already merged by the caller.
 */
export function capFirstSegment(segments, maxChars) {
  const limit = Number(maxChars)
  if (!Number.isFinite(limit) || limit <= 0 || segments.length === 0) return segments
  const first = segments[0]
  const text = first.text ?? ''
  if (text.length <= limit) return segments
  const cut = Math.max(text.lastIndexOf('，', limit), text.lastIndexOf('。', limit), text.lastIndexOf('；', limit), text.lastIndexOf(' ', limit))
  const at = cut > 10 ? cut + 1 : limit
  const head = text.slice(0, at).trim()
  const tail = text.slice(at).trim()
  if (head === '' || tail === '') return segments
  return [{ ...first, text: head }, { ...first, text: tail }, ...segments.slice(1)]
}

const SYMBOLS = [
  ['≥', '大于等于'], ['≤', '小于等于'], ['≠', '不等于'],
  ['→', '变成'], ['←', '得到'], ['≈', '约等于'], ['×', '乘以'], ['÷', '除以'],
  ['±', '正负'], ['∞', '无穷'], ['°', '度'], ['€', '欧元'], ['£', '英镑'],
  ['&', '和'], ['@', '艾特'], ['#', '井号'], ['*', '星号'], ['~', '大约'],
  ['^', '次方'], ['|', '竖线'], ['\\', '反斜杠'], ['/', '斜杠'], ['_', '下划线'],
  ['-', '横杠'], ['+', '加'], ['=', '等于'], ['$', '美元'], ['¥', '人民币'], ['￥', '人民币'],
]

/** A Markdown table separator / horizontal rule line: only |, :, -, spaces, with a dash. */
function isTableRule(line) {
  if (!/-/.test(line)) return false
  return /^[ \t]*\|?[ \t:|-]*\|[ \t:|-]*$/.test(line) || /^[ \t]*[-:][ \t:-]*$/.test(line)
}

/** Turn one Markdown table row into a spoken phrase: "项目：释放。" */
function speakTableRow(line) {
  const trimmed = line.trim()
  if (!trimmed.startsWith('|')) return line
  const cells = trimmed.split('|').map((cell) => cell.trim()).filter((cell) => cell !== '')
  if (cells.length === 0) return ''
  if (cells.length === 1) return `${cells[0]}。`
  return `${cells[0]}：${cells.slice(1).join('，')}。`
}

/** Strip Markdown scaffolding that must never be read aloud. */
function stripMarkdown(text, skipTables = false) {
  const body = text
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/)
    .filter((line) => !isTableRule(line))
    .filter((line) => !(skipTables && line.trim().startsWith('|')))
    .map((line) => speakTableRow(line))
    .join('\n')
  return body
    .replace(/```[\s\S]*?```/g, '，这里有一段代码，略过，')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]*)\]\(([^)]*)\)/g, '$1 ')
    .replace(/^\s{0,3}#{1,6}\s*/gm, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/^\s*[-*+]\s+\[[ xX]\]\s*/gm, '')
    .replace(/^\s*[-*+]\s+/gm, '')
    .replace(/^\s*\d+[.、)]\s+/gm, '')
    .replace(/^\s*>\s?/gm, '')
    .replace(/\|/g, '，')
    .replace(/^\s*[-—_=]{3,}\s*$/gm, '')
}

/** Emoji and pictographs carry no phonemes; drop them before synthesis. */
function stripEmoji(text) {
  return text.replace(
    /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}\u{FE0F}\u{200D}]/gu,
    ' ',
  )
}

/** Speak a URL as host + port + path words, never as raw punctuation. */
function speakUrl(raw) {
  const match = /^https?:\/\/([^/:\s]+)(?::(\d+))?(\/[^\s]*)?$/i.exec(raw)
  if (match === null) return ' 网址 '
  const host = match[1].replace(/\./g, '点').replace(/-/g, '横杠')
  const port = match[2] === undefined ? '' : ` 端口${digitsToChinese(match[2])} `
  const rest = (match[3] ?? '')
    .replace(/\//g, ' 斜杠 ')
    .replace(/_/g, ' 下划线 ')
    .replace(/\./g, '点')
    .replace(/\?/g, ' 问号 ')
  return ` 网址${host}${port}${rest} `
}

/**
 * Speak a Windows path.
 * `summary` (default) keeps the drive and the file name only — reading every
 * directory name aloud costs minutes of audio and dozens of language switches.
 * `literal` spells every segment with 反斜杠.
 */
function speakWindowsPath(raw, style) {
  const match = /^([A-Za-z]):\\(.*)$/.exec(raw)
  if (match === null) return ' 路径 '
  const parts = match[2].split('\\').filter((part) => part !== '')
  if (style !== 'literal') {
    const base = parts[parts.length - 1] ?? ''
    const isFile = /\.[A-Za-z0-9]+$/.test(base)
    const spokenBase = base.replace(/[._-]+/g, ' ').trim()
    return ` ${match[1]}盘下的${isFile ? '文件' : '目录'} ${spokenBase} `
  }
  const spoken = parts.map((part) => part.replace(/\./g, '点').replace(/_/g, ' 下划线 '))
  return ` ${match[1]}盘 ${spoken.join(' 反斜杠 ')} `
}

/**
 * Convert one block of model output into speakable Chinese.
 *
 * `joinStyle` decides how a hyphen/underscore BETWEEN word characters reads:
 *  - `word`    : 横杠 / 下划线 everywhere (literal, matches "read the symbol");
 *  - `natural` : a space (GPT-SoVITS → "GPT SoVITS"), which halves the number of
 *                language segments and therefore the synthesis latency.
 * Standalone symbols always get their Chinese reading in both styles.
 */
export function toSpeakable(input, options = {}) {
  const joinStyle = options.joinStyle === 'natural' ? 'natural' : 'word'
  let text = stripMarkdown(input, options.skipTables === true)
  text = stripEmoji(text)

  // Structured strings first: their punctuation must not reach SYMBOLS.
  text = text.replace(/https?:\/\/[^\s，。；：、）)】"']+/gi, speakUrl)
  text = text.replace(/[A-Za-z]:\\[^\s，。；、）)】"']+/g, (m) => speakWindowsPath(m, options.pathStyle))

  // Money, percentage, ratios and units.
  text = text.replace(/(\d+(?:\.\d+)?)\s*%/g, '百分之$1')
  text = text.replace(/([$¥￥])\s*(\d+(?:\.\d+)?)/g, (_m, symbol, value) => `${symbol === '$' ? '美元' : '人民币'}${value}`)
  text = text.replace(/(\d)\s*\/\s*(\d)/g, '$1 比 $2')
  // "0.02/分钟" is a rate, not a slash: read it "每".
  text = text.replace(/(\d+(?:\.\d+)?)\s*\/\s*(分钟|小时|秒钟|秒|次|天|人|台|页|月|年)/g, '$1 每$2')
  text = text.replace(/\b(GB|MB|KB|TB)\b/g, (m) => ` ${m.split('').join(' ')} `)
  text = text.replace(/\b(\d+(?:\.\d+)?)\s*(ms|s)\b/g, '$1 $2')

  // Ports and long identifier numbers are spoken digit by digit.
  text = text.replace(/(端口|端口号|port)\s*(\d{2,5})/gi, (_m, word, value) => `${word} ${digitsToChinese(value)}`)

  if (joinStyle === 'natural') {
    // Word-shaped identifiers join into one utterance: a-b → "a b", tts_infer → "tts infer".
    text = text.replace(/([A-Za-z0-9])[-_](?=[A-Za-z0-9])/g, '$1 ')
    // Flag prefixes: --no-cache-dir / -f → drop the dashes, keep the word.
    text = text.replace(/(^|[\s（，：；、])--?(?=[A-Za-z0-9])/g, '$1 ')
    // A leftover dash between digits reads as "to" instead of "横杠" (2026-12).
    text = text.replace(/(\d)\s*-\s*(?=\d)/g, '$1 到 ')
  }

  // An arrow between Chinese words names a location ("设置 → 朗读"), not a change.
  text = text.replace(/(?<=[\u4e00-\u9fff])\s*→\s*(?=[\u4e00-\u9fff])/g, '到')

  for (const [symbol, spoken] of SYMBOLS) {
    text = text.split(symbol).join(spoken)
  }

  // A line break is a sentence break: without punctuation two Markdown lines
  // ("## 清理结果" + "| 项目 | 释放 |") would be read as one glued phrase.
  text = text.replace(/\n+/g, '。')
  text = text.replace(/([。！？；，：、])\s*。/g, '$1')

  // Dotted file names / versions keep their dots spoken as 点.
  text = text.replace(/\b([A-Za-z][A-Za-z0-9]*(?:\.[A-Za-z0-9]+)+)\b/g, (m) => m.replace(/\./g, '点'))

  // Speech-only output: strip zero-width junk, then delete the spaces that only
  // existed for visual layout — every remaining space becomes a pause.
  return text
    .replace(/[\u200b-\u200d\ufeff\u00a0]/g, ' ')
    .replace(/\u3000/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .replace(/\s*\n\s*/g, '\n')
    .replace(/(?<=[\u4e00-\u9fff\u3400-\u4dbf（）：；，。？！、【】《》「」“”‘’])\s+(?=[\u4e00-\u9fff\u3400-\u4dbf（）：；，。？！、【】《》「」“”‘’])/g, '')
    .replace(/\s+([，。；：？！])/g, '$1')
    .replace(/，{2,}/g, '，')
    .trim()
}
