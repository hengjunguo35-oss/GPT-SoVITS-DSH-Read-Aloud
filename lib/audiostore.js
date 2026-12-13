/**
 * Audio store: one directory for every synthesized clip plus a durable index.
 *
 * The index is keyed by answer (MessageId) and then by a speech signature
 * (voice + reference + speed + gap + text-formatting choices), so one answer can
 * keep one clip per voice: switching A → B → A replays A's existing clip
 * instead of synthesizing it again.
 *
 * Cleanup runs when the plugin activates (i.e. when the app starts): every clip
 * older than the retention window is deleted. Nothing runs while the app is
 * closed, which is exactly the requested behaviour — long gaps simply mean the
 * files stay until the next launch.
 */
import { mkdirSync, readFileSync, writeFileSync, existsSync, readdirSync, statSync, rmSync } from 'node:fs'
import path from 'node:path'

const INDEX_NAME = 'index.json'

function isEntry(value) {
  return value !== null && typeof value === 'object' && typeof value.id === 'string' && typeof value.createdAt === 'number'
}

export function createAudioStore(dir) {
  const indexFile = path.join(dir, INDEX_NAME)

  /** entries: { [messageId]: { [signature]: ClipEntry } } */
  const normalizeItems = (rawItems) => {
    const items = {}
    if (rawItems === null || typeof rawItems !== 'object') return items
    for (const [messageId, value] of Object.entries(rawItems)) {
      if (isEntry(value)) {
        // v1 record: one clip per answer. Re-key it under its signature.
        const signature = typeof value.signature === 'string' ? value.signature : 'legacy'
        items[messageId] = { [signature]: value }
        continue
      }
      if (value === null || typeof value !== 'object') continue
      const kept = {}
      for (const [signature, entry] of Object.entries(value)) {
        if (isEntry(entry)) kept[signature] = entry
      }
      if (Object.keys(kept).length > 0) items[messageId] = kept
    }
    return items
  }

  const readIndex = () => {
    try {
      if (!existsSync(indexFile)) return { version: 2, lastCleanupAt: 0, items: {} }
      const raw = JSON.parse(readFileSync(indexFile, 'utf8'))
      return {
        version: 2,
        lastCleanupAt: Number(raw?.lastCleanupAt ?? 0),
        items: normalizeItems(raw?.items),
      }
    } catch {
      return { version: 2, lastCleanupAt: 0, items: {} }
    }
  }

  const writeIndex = (index) => {
    mkdirSync(dir, { recursive: true })
    writeFileSync(indexFile, `${JSON.stringify(index, null, 2)}\n`, 'utf8')
  }

  const fileOf = (clipId) => path.join(dir, `${clipId}.wav`)

  const countEntries = (items) => Object.values(items).reduce((sum, bySignature) => sum + Object.keys(bySignature).length, 0)

  return {
    dir,
    indexFile,

    /** Clip recorded for this answer + signature, or null when absent / deleted. */
    get(messageId, signature) {
      if (typeof messageId !== 'string' || messageId === '') return null
      const bySignature = readIndex().items[messageId]
      if (bySignature === undefined) return null
      const entry = bySignature[signature]
      if (entry === undefined || entry === null) return null
      if (!existsSync(fileOf(entry.id))) return null
      return entry
    },

    /**
     * Find a clip anywhere in the index by text + voice. Message ids change
     * between sessions/compactions, so an old answer must still replay.
     */
    findByText(textHash, voiceId, signature) {
      let legacy = null
      const index = readIndex()
      for (const bySignature of Object.values(index.items)) {
        for (const [sig, entry] of Object.entries(bySignature)) {
          if (!isEntry(entry)) continue
          if (entry.textHash !== textHash || entry.voice !== voiceId) continue
          if (!existsSync(fileOf(entry.id))) continue
          if (sig === signature) return { entry, signature: sig, exact: true }
          if (entry.params !== 2 && legacy === null) legacy = { entry, signature: sig, exact: false }
        }
      }
      return legacy
    },

    /** Every stored clip for this answer whose file still exists. */
    all(messageId) {
      const bySignature = readIndex().items[messageId]
      if (bySignature === undefined) return []
      const out = []
      for (const [signature, entry] of Object.entries(bySignature)) {
        if (!isEntry(entry)) continue
        if (!existsSync(fileOf(entry.id))) continue
        out.push({ signature, ...entry })
      }
      return out
    },

    set(messageId, entry) {
      if (typeof messageId !== 'string' || messageId === '') return
      if (typeof entry?.signature !== 'string') return
      const index = readIndex()
      const bySignature = index.items[messageId] ?? {}
      bySignature[entry.signature] = entry
      index.items[messageId] = bySignature
      writeIndex(index)
    },

    remove(messageId) {
      const index = readIndex()
      if (index.items[messageId] === undefined) return false
      delete index.items[messageId]
      writeIndex(index)
      return true
    },

    stats() {
      const index = readIndex()
      let files = 0
      let bytes = 0
      try {
        for (const name of readdirSync(dir)) {
          if (!name.endsWith('.wav')) continue
          try {
            bytes += statSync(path.join(dir, name)).size
            files += 1
          } catch {
            // raced with a cleanup
          }
        }
      } catch {
        files = 0
      }
      return {
        dir,
        files,
        bytes,
        indexed: countEntries(index.items),
        lastCleanupAt: index.lastCleanupAt,
      }
    },

    /**
     * Delete clips older than `days`. `enabled === false` keeps everything and
     * only records that cleanup was skipped.
     */
    cleanup({ enabled = true, days = 30 } = {}) {
      const index = readIndex()
      const now = Date.now()
      const daysNum = Math.max(0, Number(days ?? 30) || 0)
      // days = 0 means "everything", used by the manual clear action.
      const cutoff = daysNum === 0 ? now + 1 : now - Math.max(1, daysNum) * 24 * 60 * 60 * 1000
      let removed = 0

      if (enabled) {
        try {
          for (const name of readdirSync(dir)) {
            if (!name.endsWith('.wav')) continue
            const full = path.join(dir, name)
            let mtime = now
            try {
              mtime = statSync(full).mtimeMs
            } catch {
              continue
            }
            if (mtime < cutoff) {
              try {
                rmSync(full, { force: true })
                removed += 1
              } catch {
                // a clip the browser is still holding stays until next launch
              }
            }
          }
        } catch {
          removed = 0
        }
      }

      // Drop entries whose clip no longer exists (cleaned just now, or gone).
      const kept = {}
      for (const [messageId, bySignature] of Object.entries(index.items)) {
        const survivors = {}
        for (const [signature, entry] of Object.entries(bySignature)) {
          if (isEntry(entry) && existsSync(fileOf(entry.id))) survivors[signature] = entry
        }
        if (Object.keys(survivors).length > 0) kept[messageId] = survivors
      }

      index.items = kept
      index.lastCleanupAt = now
      writeIndex(index)
      return { enabled, days, removed, remaining: countEntries(kept) }
    },
  }
}
