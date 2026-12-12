import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { loadSettings } from '../lib/settings.js'
import { synthesizeStream, setAudioDir } from '../lib/synth.js'

// Production writes clips into <plugin>/audio, not the OS temp directory.
const pluginDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
setAudioDir(path.join(pluginDir, 'audio'))

const settings = loadSettings()
const text = process.argv[2] ?? '流式播放测试：第一段先出来，后面的边合成边播放。'

let clips = 0
let done = null
for await (const event of synthesizeStream(text, settings, { useCache: false })) {
  if (event.type === 'clip') {
    clips += 1
    console.log(`clip ${event.index + 1}/${event.total} ${event.url} ${event.durationSec}s`)
  } else {
    done = event
    console.log(`done cached=${event.cached} parts=${event.parts} segments=${event.segments} ${event.durationSec}s`)
  }
}
console.log(`clips=${clips}`)
if (clips === 0 && done !== null && done.cached !== true) {
  console.log('note: 单段文本只会有 done 事件')
}
