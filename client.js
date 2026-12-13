window.__ModuleLoader__.load({
  id: 'dsh-read-aloud-gpt-sovits',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const BORDER = 'var(--dsw-alias-border, rgba(127,127,127,0.28))'
    const SUBTLE = 'var(--dsw-alias-bg-subtle, rgba(127,127,127,0.06))'
    const MUTED = 'var(--dsw-alias-text-secondary, rgba(127,127,127,0.9))'

    // ---- shared state -----------------------------------------------------
    const store = {
      state: { autoRead: false, loaded: false, volume: 1 },
      listeners: new Set(),
      get: () => store.state,
      set(next) {
        store.state = { ...store.state, ...next }
        for (const listener of store.listeners) listener()
      },
      subscribe(listener) {
        store.listeners.add(listener)
        return () => store.listeners.delete(listener)
      },
    }

    // ---- shared streaming player (queue of clips, one owner at a time) ----
    const player = {
      audio: null,
      owner: null,
      queue: [],
      playing: false,
      total: 0,
      played: 0,
      notice: '',
      listeners: new Set(),
      // Bumped on every stop so an in-flight stream cannot resurrect playback.
      epoch: 0,
      controller: null,
    }
    function notifyPlayer() {
      const snapshot = { owner: player.owner, playing: player.playing, total: player.total, played: player.played }
      for (const listener of player.listeners) listener(snapshot)
    }
    function subscribePlayer(listener) {
      player.listeners.add(listener)
      return () => player.listeners.delete(listener)
    }
    function playerSnapshot() {
      return `${player.owner ?? ''}|${player.playing}|${player.played}/${player.total}|${player.notice ?? ''}`
    }
    function usePlayer() {
      const key = React.useSyncExternalStore(subscribePlayer, playerSnapshot)
      const [owner, playing, progress, notice] = key.split('|')
      const [played, total] = progress.split('/').map(Number)
      return { owner: owner === '' ? null : owner, playing, played, total, busy: owner !== '', notice }
    }

    let noticeTimer = null
    function showNotice(text) {
      player.notice = text
      notifyPlayer()
      if (noticeTimer !== null) window.clearTimeout(noticeTimer)
      noticeTimer = window.setTimeout(() => {
        noticeTimer = null
        player.notice = ''
        notifyPlayer()
      }, 5000)
    }

    const CLIENT_VERSION = 'read-aloud-client/5'

    // Minimal bilingual surface: the Web UI language decides between Chinese and
    // English labels. (Conversation-facing tool output stays Chinese.)
    const EN_UI = (() => {
      try {
        return String((typeof navigator !== 'undefined' && navigator.language) || '').toLowerCase().startsWith('en')
      } catch {
        return false
      }
    })()
    const t = (zh, en) => (EN_UI ? en : zh)

    function mediaUrl(url) {
      return url
    }

    let preloadedClip = null

    /** Warm the next clip so back-to-back segments have almost no gap. */
    function preloadHead() {
      const next = player.queue[0]
      if (next === undefined || next === null) {
        preloadedClip = null
        return
      }
      if (preloadedClip !== null && preloadedClip.url === next.url) return
      try {
        const audio = new Audio(mediaUrl(next.url))
        audio.preload = 'auto'
        audio.volume = Math.min(1, Math.max(0, Number(next.volume ?? 1)))
        preloadedClip = { url: next.url, audio }
      } catch {
        preloadedClip = null
      }
    }

    function stopPlayback() {
      player.epoch += 1
      if (player.controller !== null) {
        try { player.controller.abort() } catch { /* already finished */ }
        player.controller = null
      }
      player.queue = []
      preloadedClip = null
      player.playing = false
      player.total = 0
      player.played = 0
      if (player.audio !== null) {
        try { player.audio.pause() } catch { /* already detached */ }
        player.audio = null
      }
      player.owner = null
      unlockPending = false
      notifyPlayer()
    }

    let unlockPending = false
    let unlockInstalled = false
    function installUnlock() {
      if (unlockInstalled || typeof document === 'undefined') return
      unlockInstalled = true
      const retry = () => {
        if (unlockPending !== true || player.audio === null) return
        unlockPending = false
        void player.audio.play().catch(() => {})
      }
      document.addEventListener('pointerdown', retry, true)
      document.addEventListener('keydown', retry, true)
    }

    function playNext() {
      const item = player.queue.shift()
      if (item === undefined) {
        player.playing = false
        player.audio = null
        player.owner = null
        player.total = 0
        player.played = 0
        notifyPlayer()
        return
      }
      try {
        const preloaded = preloadedClip !== null && preloadedClip.url === item.url ? preloadedClip.audio : null
        const audio = preloaded ?? new Audio(mediaUrl(item.url))
        preloadedClip = null
        audio.volume = Math.min(1, Math.max(0, Number(item.volume ?? 1)))
        const advance = () => {
          if (player.audio !== audio) return
          player.audio = null
          player.played += 1
          notifyPlayer()
          playNext()
        }
        audio.onended = advance
        audio.onerror = advance
        player.audio = audio
        player.playing = true
        notifyPlayer()
        void audio.play().catch(() => {
          unlockPending = true
          installUnlock()
        })
        preloadHead()
      } catch {
        playNext()
      }
    }

    function enqueueClip(url, owner, volume, info = {}) {
      if (url === undefined || url === null || url === '') return
      // A clip from a stream that was stopped must never start playing again.
      if (info.epoch !== undefined && info.epoch !== player.epoch) return
      if (player.owner !== owner) {
        player.queue = []
        player.played = 0
        player.owner = owner
      }
      if (typeof info.total === 'number') player.total = info.total
      player.queue.push({ url, volume })
      if (info.total === 0) player.total = 0
      preloadHead()
      notifyPlayer()
      if (!player.playing) playNext()
    }

    function enqueueCached(url, owner, volume) {
      stopPlayback()
      player.owner = owner
      player.total = 1
      player.queue.push({ url, volume })
      notifyPlayer()
      playNext()
    }

    async function api(pathname, options) {
      const headers = options?.raw === undefined ? { 'Content-Type': 'application/json' } : {}
      headers['x-read-aloud-client'] = CLIENT_VERSION
      const response = await fetch(`/dsh-read-aloud-gpt-sovits${pathname}`, {
        method: options?.method ?? 'GET',
        headers,
        body: options?.raw !== undefined ? options.raw : options?.body === undefined ? undefined : JSON.stringify(options.body),
        credentials: 'same-origin',
        signal: options?.timeoutMs === undefined ? undefined : AbortSignal.timeout(options.timeoutMs),
      })
      const payload = await response.json().catch(() => ({ ok: false, error: `HTTP ${response.status}` }))
      if (!response.ok || payload.ok === false) throw new Error(payload.error ?? `HTTP ${response.status}`)
      return payload
    }

    /**
     * Stream one answer: play each synthesized segment as it arrives.
     * Resolves with the final `done` event.
     */
    async function readAnswerStream(sessionId, messageId, owner) {
      const headers = { 'Content-Type': 'application/json', 'x-read-aloud-client': CLIENT_VERSION }
      // Bind this stream to a playback epoch: pressing 停止 bumps the epoch,
      // aborts the request, and every later clip is ignored instead of playing.
      const epoch = player.epoch
      const controller = new AbortController()
      player.controller = controller
      const stale = () => epoch !== player.epoch
      try {
        const response = await fetch('/dsh-read-aloud-gpt-sovits/read-message-stream', {
          method: 'POST',
          headers,
          credentials: 'same-origin',
          body: JSON.stringify({ sessionId, messageId }),
          signal: controller.signal,
        })
        if (stale()) return null
        if (!response.ok || response.body === null) {
          const payload = await response.json().catch(() => ({ ok: false, error: `HTTP ${response.status}` }))
          throw new Error(payload.error ?? `HTTP ${response.status}`)
        }
        const reader = response.body.getReader()
        const decoder = new TextDecoder()
        let buffer = ''
        let final = null
        for (;;) {
          const { value, done } = await reader.read()
          if (done) break
          if (stale()) {
            try { await reader.cancel() } catch { /* already closed */ }
            return null
          }
          buffer += decoder.decode(value, { stream: true })
          let index = buffer.indexOf('\n')
          while (index >= 0) {
            const line = buffer.slice(0, index).trim()
            buffer = buffer.slice(index + 1)
            index = buffer.indexOf('\n')
            if (line === '') continue
            let event
            try {
              event = JSON.parse(line)
            } catch {
              continue
            }
            if (stale()) return null
            if (event.type === 'clip') {
              enqueueClip(event.url, owner, store.get().volume, { total: event.total, epoch })
            } else if (event.type === 'done') {
              final = event
              if (event.cached === true || event.replayed === true) {
                enqueueCached(event.url, owner, store.get().volume)
              }
            } else if (event.type === 'error') {
              throw new Error(event.error)
            }
          }
        }
        return final
      } catch (error) {
        if (stale() || error?.name === 'AbortError') return null
        throw error
      } finally {
        if (player.controller === controller) player.controller = null
      }
    }

    let refreshPromise = null
    function refreshConfig() {
      if (refreshPromise !== null) return refreshPromise
      refreshPromise = api('/config')
        .then((payload) => {
          store.set({ autoRead: Boolean(payload.settings?.autoRead), volume: Number(payload.settings?.volume ?? 1), loaded: true })
          return payload
        })
        .catch(() => null)
        .finally(() => { refreshPromise = null })
      return refreshPromise
    }

    const icon = (paths, size) => h('svg', {
      width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
      strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true,
    }, ...paths.map((d, index) => h('path', { key: index, d })))

    const SPEAKER_ON = ['M11 5 6 9H3v6h3l5 4V5z', 'M15.5 8.5a5 5 0 0 1 0 7', 'M18.5 5.5a9 9 0 0 1 0 13']
    const SPEAKER_OFF = ['M11 5 6 9H3v6h3l5 4V5z', 'M22 9l-6 6', 'M16 9l6 6']

    // ---- sidebar footer: 自动朗读开关 -------------------------------------
    function AutoReadToggle(props) {
      const state = React.useSyncExternalStore(store.subscribe, store.get)
      const wide = props?.wide === true
      React.useEffect(() => { void refreshConfig() }, [])
      const toggle = async () => {
        const next = !store.get().autoRead
        store.set({ autoRead: next })
        if (!next) stopPlayback()
        try {
          await api('/config', { method: 'POST', body: { autoRead: next } })
        } catch {
          store.set({ autoRead: !next })
        }
      }
      return h('button', {
        type: 'button',
        title: state.autoRead ? '自动朗读：开（点击关闭）' : '自动朗读：关（点击开启）',
        'aria-label': state.autoRead ? '关闭自动朗读' : '开启自动朗读',
        'aria-pressed': state.autoRead,
        onClick: toggle,
        style: {
          cursor: 'pointer', background: 'transparent', border: 'none', color: 'inherit', font: 'inherit',
          display: 'flex', alignItems: 'center', justifyContent: wide ? 'flex-start' : 'center',
          gap: wide ? 8 : 0, boxSizing: 'border-box',
          width: wide ? 'calc(100% + 4px)' : 36, height: wide ? 42 : 36,
          margin: wide ? '4px -2px' : '3px 0', padding: wide ? '0 10px 0 8px' : 0,
          opacity: state.autoRead ? 1 : 0.62,
        },
      },
      icon(state.autoRead ? SPEAKER_ON : SPEAKER_OFF, wide ? 16 : 18),
      wide ? h('span', null, t('自动朗读', 'Auto-read')) : null)
    }

    // ---- per-answer action: 朗读 / 停止 -----------------------------------
    function ReadAnswerAction(props) {
      const [phase, setPhase] = React.useState('idle')
      const state = usePlayer()
      const messageId = props?.messageId
      const sessionId = props?.sessionId
      const playing = state.owner !== null && state.owner === `message:${messageId}`

      React.useEffect(() => {
        if (phase !== 'done' && phase !== 'error') return undefined
        const timer = window.setTimeout(() => setPhase('idle'), 2000)
        return () => window.clearTimeout(timer)
      }, [phase])

      const onClick = async () => {
        // Stop whatever is playing immediately, before this answer is even
        // synthesized — the human expects A to go quiet the moment B is clicked.
        stopPlayback()
        if (playing) return // this clip was playing: the click meant "stop"
        if (phase === 'busy') return
        setPhase('busy')
        try {
          await readAnswerStream(sessionId, messageId, `message:${messageId}`)
          rememberSpoken(messageId)
          setPhase('done')
        } catch (error) {
          setPhase('error')
          void error
        }
      }

      const label = playing
        ? (state.total > 0 ? `${t('停止', 'Stop')} ${state.played}/${state.total}` : t('停止', 'Stop'))
        : phase === 'busy' ? t('生成中…', 'Generating…') : phase === 'done' ? t('已朗读', 'Played') : phase === 'error' ? t('朗读失败', 'Failed') : t('朗读', 'Read')
      return h('button', {
        type: 'button',
        title: playing ? '停止播放' : '朗读这条回答',
        'aria-label': playing ? '停止播放' : '朗读这条回答',
        'aria-pressed': playing,
        'aria-busy': phase === 'busy',
        onClick,
        style: {
          cursor: 'pointer', background: 'transparent', border: 'none', color: 'inherit', font: 'inherit',
          display: 'inline-flex', alignItems: 'center', gap: 5, padding: '2px 6px', borderRadius: 6,
          opacity: phase === 'busy' ? 0.6 : 0.85,
        },
      },
      icon(playing ? ['M6 5h4v14H6z', 'M14 5h4v14h-4z'] : SPEAKER_ON, 15),
      h('span', null, label))
    }

    // ---- session watcher: 新回答自动朗读 ----------------------------------
    const spokenMessages = new Set()
    const rememberSpoken = (messageId) => {
      spokenMessages.add(messageId)
      if (spokenMessages.size > 400) {
        const oldest = spokenMessages.values().next().value
        spokenMessages.delete(oldest)
      }
    }

    async function autoReadLast(sessionId) {
      if (!store.get().autoRead) return
      try {
        const query = sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : ''
        const last = await api(`/last-answer${query}`)
        if (!last.ok || !last.messageId || !last.text) return
        if (last.text.length < 20) return
        if (spokenMessages.has(last.messageId)) return
        rememberSpoken(last.messageId)
        await readAnswerStream(sessionId, last.messageId, `message:${last.messageId}`)
      } catch (error) {
        showNotice(`自动朗读失败：${error instanceof Error ? error.message : String(error)}`)
        throw error
      }
    }

    /** Extracts "is this session currently running" from whatever the hook returns. */
    function readRunning(status) {
      if (typeof status === 'boolean') return status
      if (status !== null && typeof status === 'object') {
        if (typeof status.running === 'boolean') return status.running
        if (typeof status.state === 'string') return status.state === 'running' || status.state === 'active'
        if (typeof status.status === 'string') return status.status === 'running'
      }
      return null
    }

    function AutoReadWatcher(props) {
      const sessionId = props?.sessionId
      const useSessionStatus = props?.useSessionStatus
      // useSessionStatus is a selector hook over Map<SessionId, SessionStatus>;
      // calling it without a selector throws "selector is not a function".
      const running = typeof useSessionStatus === 'function'
        ? useSessionStatus((snapshot) => (sessionId === undefined ? undefined : snapshot.get(sessionId)?.running)) === true
        : null

      // A new request means the human wants to type, not listen.
      React.useEffect(() => {
        if (running === true) stopPlayback()
      }, [running])

      React.useEffect(() => {
        void refreshConfig()
        let baseline = null
        let busy = false
        const tick = async () => {
          if (busy || !store.get().autoRead) return
          busy = true
          try {
            const query = sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : ''
            const last = await api(`/last-answer${query}`)
            if (!last.ok || !last.messageId) return
            baseline = baseline ?? last.messageId
            if (baseline === last.messageId) return
            baseline = last.messageId
            await autoReadLast(sessionId)
          } catch {
            // engine asleep or the turn is still running; next tick retries
          } finally {
            busy = false
          }
        }
        const timer = window.setInterval(tick, 2500)
        void tick()
        return () => {
          window.clearInterval(timer)
          // Leaving this session silences whatever it was reading.
          stopPlayback()
        }
      }, [sessionId])
      return null
    }

    /** Fires the moment a turn completes, so auto-read does not wait for a poll. */
    function TurnTailAutoRead(props) {
      const sessionId = props?.sessionId
      React.useEffect(() => {
        let cancelled = false
        const run = async () => {
          try {
            await refreshConfig()
            if (cancelled) return
            await autoReadLast(sessionId)
          } catch {
            // transient failure: the polling watcher will retry
          }
        }
        const timer = window.setTimeout(run, 800)
        return () => {
          cancelled = true
          window.clearTimeout(timer)
        }
      }, [sessionId])
      return null
    }

    // ---- settings page ----------------------------------------------------
    const styles = {
      page: { maxWidth: 720, display: 'grid', gap: 16, paddingBottom: 24 },
      intro: { margin: 0, fontSize: 13, lineHeight: 1.7, color: MUTED },
      notice: {
        margin: 0, padding: '10px 12px', borderRadius: 8, fontSize: 12.5, lineHeight: 1.7,
        border: '1px solid var(--dsw-alias-warning-border, #c9a227)',
        background: 'var(--dsw-alias-warning-bg, rgba(201, 162, 39, 0.1))',
      },
      noticeTitle: { fontSize: 13, fontWeight: 600 },
      noticeLink: { fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', fontSize: 12 },
      card: { border: `1px solid ${BORDER}`, borderRadius: 10, padding: '14px 16px', display: 'grid', gap: 12, background: SUBTLE },
      cardTitle: { margin: 0, fontSize: 13, fontWeight: 600, letterSpacing: '0.02em' },
      row: { display: 'grid', gap: 6 },
      label: { fontSize: 12, color: MUTED },
      input: {
        width: '100%', boxSizing: 'border-box', padding: '6px 9px', fontSize: 13,
        color: 'inherit', background: 'transparent', border: `1px solid ${BORDER}`, borderRadius: 6, fontFamily: 'inherit',
      },
      // Native dropdown popups paint their own surface: without explicit
      // option colours the list renders white text on white background.
      select: {
        width: '100%', boxSizing: 'border-box', padding: '6px 9px', fontSize: 13,
        color: 'inherit', background: 'var(--dsw-alias-bg-elevated, transparent)',
        border: `1px solid ${BORDER}`, borderRadius: 6, fontFamily: 'inherit', colorScheme: 'light dark',
      },
      option: { background: 'Canvas', color: 'CanvasText' },
      textarea: {
        width: '100%', boxSizing: 'border-box', padding: '6px 9px', fontSize: 13, minHeight: 58,
        color: 'inherit', background: 'transparent', border: `1px solid ${BORDER}`, borderRadius: 6, fontFamily: 'inherit', resize: 'vertical',
      },
      sliderRow: { display: 'grid', gridTemplateColumns: '1fr auto', gap: 10, alignItems: 'center' },
      value: { fontSize: 12, minWidth: 52, textAlign: 'right', color: MUTED, fontVariantNumeric: 'tabular-nums' },
      actions: { display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' },
      primary: { padding: '6px 14px', fontSize: 13, borderRadius: 6, border: '1px solid transparent', cursor: 'pointer', background: 'var(--dsw-alias-accent, #2f6fed)', color: '#fff' },
      ghost: { padding: '6px 14px', fontSize: 13, borderRadius: 6, cursor: 'pointer', background: 'transparent', color: 'inherit', border: `1px solid ${BORDER}` },
      status: { fontSize: 12, color: MUTED, minHeight: 18 },
      error: { fontSize: 12, color: 'var(--dsw-alias-danger, #d33)', minHeight: 18 },
      checkRow: { display: 'flex', gap: 8, alignItems: 'center', fontSize: 13 },
      audio: { width: '100%' },
      mono: { fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', fontSize: 11, wordBreak: 'break-all', color: MUTED },
    }

    function Field(props) {
      return h('label', { style: styles.row }, h('span', { style: styles.label }, props.label), props.children)
    }

    function Slider(props) {
      return h('div', { style: styles.row },
        h('span', { style: styles.label }, props.label),
        h('div', { style: styles.sliderRow },
          h('input', {
            type: 'range', min: props.min, max: props.max, step: props.step, value: props.value, style: { width: '100%' },
            onChange: (event) => props.onChange(Number(event.target.value)),
          }),
          h('span', { style: styles.value }, props.format ? props.format(props.value) : String(props.value))))
    }

    function formatBytes(bytes) {
      if (!Number.isFinite(bytes) || bytes <= 0) return '0 MB'
      return `${(bytes / 1024 / 1024).toFixed(1)} MB`
    }

    function formatTime(millis) {
      try {
        return new Date(Number(millis)).toLocaleString()
      } catch {
        return '—'
      }
    }

    function ReadAloudPanel() {
      const [draft, setDraft] = React.useState(null)
      const [saved, setSaved] = React.useState(null)
      const [engine, setEngine] = React.useState(null)
      const [engineInfo, setEngineInfo] = React.useState(null)
      const [voices, setVoices] = React.useState([])
      const [audio, setAudio] = React.useState({ files: 0, bytes: 0, dir: '' })
      const [status, setStatus] = React.useState('正在读取设置…')
      const [error, setError] = React.useState('')
      const [busy, setBusy] = React.useState(false)
      const [audioUrl, setAudioUrl] = React.useState('')
      const [spoken, setSpoken] = React.useState('')
      const [importName, setImportName] = React.useState('')
      const [importPrompt, setImportPrompt] = React.useState('')
      const [staged, setStaged] = React.useState({ gpt: null, sovits: null, ref: null })
      const gptFile = React.useRef(null)
      const sovitsFile = React.useRef(null)
      const refFile = React.useRef(null)

      const apply = React.useCallback((payload) => {
        setDraft(payload.settings)
        setSaved(payload.settings)
        setEngine(payload.engine)
        setEngineInfo({ dir: payload.engineDir, port: payload.enginePort, pid: payload.childPid })
        setVoices(payload.voices ?? [])
        if (payload.audio) setAudio(payload.audio)
        store.set({ autoRead: Boolean(payload.settings.autoRead), volume: Number(payload.settings.volume ?? 1), loaded: true })
      }, [])

      const load = React.useCallback(async () => {
        try {
          const payload = await api('/config')
          apply(payload)
          setStatus(payload.engine?.ok ? '引擎可用' : '引擎待启动（首次朗读会自动启动）')
          setError('')
        } catch (cause) {
          setError(cause.message)
          setStatus('')
        }
      }, [apply])

      React.useEffect(() => { void load() }, [load])

      const patch = (values) => setDraft((current) => ({ ...current, ...values }))

      const save = async () => {
        setBusy(true)
        setError('')
        try {
          const payload = await api('/config', { method: 'POST', body: draft })
          setDraft(payload.settings)
          setSaved(payload.settings)
          store.set({ autoRead: Boolean(payload.settings.autoRead), volume: Number(payload.settings.volume ?? 1) })
          setStatus('设置已保存')
        } catch (cause) {
          setError(cause.message)
        } finally {
          setBusy(false)
        }
      }

      const tryListen = async () => {
        setBusy(true)
        setError('')
        setStatus('正在生成试听音频…')
        try {
          const payload = await api('/speak', {
            method: 'POST',
            body: { text: '朗读测试。现在是三点三秒，端口九八八零，成本约百分之十二点五。', useCache: false },
          })
          setAudioUrl(`${payload.url}?t=${Date.now()}`)
          setSpoken(payload.spoken)
          setStatus(`试听已生成：${payload.durationSec} 秒，${payload.segments.length} 段，${payload.voice?.name ?? ''}`)
        } catch (cause) {
          setError(cause.message)
          setStatus('')
        } finally {
          setBusy(false)
        }
      }

      const engineAction = async (action) => {
        setBusy(true)
        setError('')
        setStatus(action === 'start' ? '正在启动引擎（首次约 40–90 秒）…' : '正在停止引擎…')
        try {
          const result = await api(`/engine/${action}`, { method: 'POST' })
          const payload = await api('/engine/status')
          setEngine(payload.engine)
          setEngineInfo((current) => ({ ...current, pid: payload.pid }))
          if (action === 'stop' && result.external === true) {
            setStatus(result.message ?? '引擎由外部进程提供，插件无法停止它')
          } else {
            setStatus(payload.engine?.ok ? '引擎可用' : action === 'start' ? '引擎启动中，稍后点「检测连接」' : '引擎已停止')
          }
        } catch (cause) {
          setError(cause.message)
        } finally {
          setBusy(false)
        }
      }

      const refreshEngine = async () => {
        try {
          const payload = await api('/health')
          setEngine(payload.engine)
          setStatus(payload.engine?.ok ? '引擎可用' : '引擎不可达')
        } catch (cause) {
          setError(cause.message)
        }
      }

      const selectVoice = async (id) => {
        setBusy(true)
        setError('')
        try {
          const payload = await api('/voices/select', { method: 'POST', body: { id } })
          patch({ voiceId: id })
          setSaved(payload.settings)
          setStatus(`已切换音色：${payload.selectedVoice.name}`)
        } catch (cause) {
          setError(cause.message)
        } finally {
          setBusy(false)
        }
      }

      const deleteVoice = async () => {
        if (!draft || voices.find((voice) => voice.id === draft.voiceId)?.builtin === true) return
        setBusy(true)
        setError('')
        try {
          const payload = await api('/voices/delete', { method: 'POST', body: { id: draft.voiceId } })
          setVoices(payload.voices)
          patch({ voiceId: 'default' })
          setSaved(payload.settings)
          setStatus('音色已删除')
          await load()
        } catch (cause) {
          setError(cause.message)
        } finally {
          setBusy(false)
        }
      }

      const importVoice = async () => {
        const gpt = gptFile.current?.files?.[0]
        const sovits = sovitsFile.current?.files?.[0]
        const ref = refFile.current?.files?.[0]
        if (!gpt && staged.gpt === null && !sovits && staged.sovits === null) {
          setError('请选择 GPT 模型（.ckpt）与 SoVITS 模型（.pth），或至少选择缺少的那一个')
          return
        }
        setBusy(true)
        setError('')
        const upload = async (file, kind, label) => {
          const query = new URLSearchParams({ kind, name: file.name }).toString()
          try {
            setStatus(`正在上传${label}（${(file.size / 1048576).toFixed(1)} MB）…`)
            const result = await api(`/voices/upload?${query}`, { method: 'POST', raw: file, timeoutMs: 600000 })
            return result.path
          } catch (cause) {
            const reason = cause?.name === 'TimeoutError' ? '上传超时（10 分钟）' : cause.message
            throw new Error(`${label}上传失败：${reason}`)
          }
        }
        try {
          // Staged uploads survive a retry: only the missing half is re-sent.
          const next = { ...staged }
          if (gpt) next.gpt = { path: await upload(gpt, 'gpt', 'GPT 模型'), name: gpt.name }
          if (sovits) next.sovits = { path: await upload(sovits, 'sovits', 'SoVITS 模型'), name: sovits.name }
          if (ref) next.ref = { path: await upload(ref, 'ref', '参考音频'), name: ref.name }
          setStaged(next)

          if (next.gpt === null || next.sovits === null) {
            const missing = next.gpt === null ? 'GPT 模型（.ckpt）' : 'SoVITS 模型（.pth）'
            setStatus(`已上传一部分，还缺 ${missing}：选好后再点一次「导入音色」`)
            return
          }

          setStatus('正在注册音色…')
          const created = await api('/voices', {
            method: 'POST',
            body: {
              name: importName.trim() === '' ? next.gpt.name.replace(/\.[^.]+$/, '') : importName.trim(),
              gpt: next.gpt.path,
              sovits: next.sovits.path,
              refAudio: next.ref?.path,
              promptText: importPrompt,
            },
          })
          setVoices(created.voices)
          setStaged({ gpt: null, sovits: null, ref: null })
          setStatus(
            next.ref === null || next.ref === undefined
              ? `音色「${created.voice.name}」已导入（未提供参考音频，沿用内置参考）`
              : `音色「${created.voice.name}」已导入`,
          )
          setImportName('')
          setImportPrompt('')
          if (gptFile.current) gptFile.current.value = ''
          if (sovitsFile.current) sovitsFile.current.value = ''
          if (refFile.current) refFile.current.value = ''
          await selectVoice(created.voice.id)
        } catch (cause) {
          setError(cause.message)
          setStatus('')
        } finally {
          setBusy(false)
        }
      }

      const clearAudio = async () => {
        setBusy(true)
        try {
          const payload = await api('/audio/clear', { method: 'POST' })
          setAudio({ files: payload.files, bytes: payload.bytes, dir: payload.dir, indexed: payload.indexed, lastCleanupAt: payload.lastCleanupAt })
          setStatus(`已清理 ${payload.removed} 个音频文件`)
        } catch (cause) {
          setError(cause.message)
        } finally {
          setBusy(false)
        }
      }

      const cleanupNow = async () => {
        setBusy(true)
        setError('')
        try {
          const payload = await api('/audio/cleanup', {
            method: 'POST',
            body: { enabled: draft.autoCleanEnabled, days: draft.autoCleanDays },
          })
          setAudio({ files: payload.files, bytes: payload.bytes, dir: payload.dir, indexed: payload.indexed, lastCleanupAt: payload.lastCleanupAt })
          setStatus(`已删除 ${payload.removed} 个超过 ${draft.autoCleanDays} 天的音频`)
        } catch (cause) {
          setError(cause.message)
        } finally {
          setBusy(false)
        }
      }

      if (draft === null) {
        return h('div', { style: styles.page },
          h('p', { style: styles.status, role: 'status' }, status),
          error === '' ? null : h('p', { style: styles.error, role: 'alert' }, error))
      }

      const dirty = saved !== null && JSON.stringify(draft) !== JSON.stringify(saved)
      const selected = voices.find((voice) => voice.id === draft.voiceId)

      return h('div', { style: styles.page },
        h('div', { style: styles.notice, role: 'note' },
          h('div', { style: styles.noticeTitle },
            t('非官方封装 · 不联网 · 使用自负责任', 'Unofficial build · offline · use at your own risk')),
          h('div', { style: { marginTop: 6 } },
            t('基于 GPT-SoVITS 重新封装。原项目与技术支持：', 'Repackaged on top of GPT-SoVITS. Official project and support: '),
            h('span', { style: styles.noticeLink }, 'github.com/RVC-Boss/GPT-SoVITS'),
            t('　教程：', '  Tutorial: '),
            h('span', { style: styles.noticeLink }, 'yuque.com/baicaigongchang1145haoyuangong/ib3g1e'),
            t('　视频：', '  Video: '),
            h('span', { style: styles.noticeLink }, 'bilibili.com/video/av836354039')),
          h('div', { style: { marginTop: 6, opacity: 0.85 } },
            t('以上地址由原项目作者官方提供、所有权归原作者，本仓库仅推荐、不对内容负责。使用前请阅读包内 DISCLAIMER.txt 与 RESOURCES.txt。',
              'Those links are provided by the upstream authors; all rights belong to them. This repo only recommends them. Read DISCLAIMER.txt and RESOURCES.txt before use.'))),

        h('p', { style: styles.intro },
          t('让 AI 用本地音色朗读。插件会先把符号、路径、网址和数字改写成中文读音，去掉排版用的空格与标记，'
            + '再把中文段和英文段分别合成，避免引擎把英文读成日语或韩语。引擎随插件自带，首次朗读会自动启动。',
            'Speak with a local voice. Symbols, paths, URLs and numbers are rewritten into Chinese readings, layout '
            + 'spaces and Markdown marks are stripped, and Chinese/English runs are synthesized separately so the '
            + 'engine never misreads English as Japanese or Korean. The engine ships with the plugin and starts on first use.')),

        h('section', { style: styles.card },
          h('h3', { style: styles.cardTitle }, t('音色', 'Voice')),
          h(Field, { label: t('当前音色（点击下拉选择已导入的音色）', 'Current voice (pick an imported voice)') },
            h('select', {
              style: styles.select, value: draft.voiceId, disabled: busy,
              onChange: (event) => void selectVoice(event.target.value),
            }, ...voices.map((voice) => h('option', { key: voice.id, value: voice.id, style: styles.option }, voice.name)))),
          selected === undefined ? null : h('div', { style: styles.row },
            h('span', { style: styles.mono }, `GPT: ${selected.gpt}`),
            h('span', { style: styles.mono }, `SoVITS: ${selected.sovits}`),
            h('span', { style: styles.mono }, `${t('参考音频', 'Reference')}: ${selected.refAudio}`),
            h('span', { style: styles.mono },
              `${t('版本', 'Version')}: SoVITS ${selected.sovitsVersion ?? '—'} / GPT ${selected.gptVersion ?? '—'}`)),
          selected?.builtin === true ? null : h('div', { style: styles.actions },
            h('button', { type: 'button', style: styles.ghost, disabled: busy, onClick: deleteVoice }, t('删除这个音色', 'Delete this voice'))),

          h('h3', { style: { ...styles.cardTitle, marginTop: 4 } }, t('导入模型', 'Import models')),
          h('p', { style: { ...styles.label, margin: 0 } },
            t('选择一个 GPT 模型（.ckpt）和一个 SoVITS 模型（.pth），成对导入后即可在上面的下拉框里选择。导入时会自动校验两者的版本与所需底模。',
              'Pick one GPT (.ckpt) and one SoVITS (.pth) model. The pair is validated for version and base model before it is registered.')),
          h(Field, { label: t('GPT 模型（.ckpt）', 'GPT model (.ckpt)') }, h('input', { type: 'file', accept: '.ckpt', ref: gptFile, style: styles.input })),
          h(Field, { label: t('SoVITS 模型（.pth）', 'SoVITS model (.pth)') }, h('input', { type: 'file', accept: '.pth', ref: sovitsFile, style: styles.input })),
          h(Field, { label: t('参考音频（.wav / .mp3，3–10 秒，可选）', 'Reference audio (.wav / .mp3, 3–10 s, optional)') },
            h('input', { type: 'file', accept: '.wav,.mp3,.flac,.ogg', ref: refFile, style: styles.input })),
          h('p', { style: { ...styles.label, margin: 0 } },
            '建议提供：音色由参考音频决定；缺省时会沿用默认音色的参考音频，导入别的角色就会串味。'),
          h('div', { style: { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 } },
            h(Field, { label: t('音色名称（可留空）', 'Voice name (optional)') },
              h('input', { style: styles.input, value: importName, onChange: (event) => setImportName(event.target.value) })),
            h(Field, { label: t('参考文本（可留空）', 'Reference transcript (optional)') },
              h('input', { style: styles.input, value: importPrompt, onChange: (event) => setImportPrompt(event.target.value) }))),
          h('div', { style: styles.actions },
            h('button', { type: 'button', style: styles.ghost, disabled: busy, onClick: importVoice }, t('导入音色', 'Import voice'))),
          staged.gpt === null && staged.sovits === null && staged.ref === null ? null : h('div', { style: styles.row },
            staged.gpt === null ? null : h('span', { style: styles.mono }, `${t('已就绪', 'Ready')}: GPT ${staged.gpt.name}`),
            staged.sovits === null ? null : h('span', { style: styles.mono }, `${t('已就绪', 'Ready')}: SoVITS ${staged.sovits.name}`),
            staged.ref === null ? null : h('span', { style: styles.mono }, `${t('已就绪', 'Ready')}: ${t('参考音频', 'reference audio')} ${staged.ref.name}`)),
          h('p', { style: error === '' ? styles.status : styles.error, role: 'status' },
            error !== '' ? error : status)),

        h('section', { style: styles.card },
          h('h3', { style: styles.cardTitle }, t('引擎', 'Engine')),
          h('p', { style: styles.mono }, `目录：${engineInfo?.dir ?? '—'}`),
          h('div', { style: styles.actions },
            h('button', { type: 'button', style: styles.ghost, onClick: refreshEngine }, t('检测连接', 'Check')),
            h('button', { type: 'button', style: styles.ghost, disabled: busy, onClick: () => engineAction('start') }, t('启动引擎', 'Start engine')),
            h('button', { type: 'button', style: styles.ghost, disabled: busy, onClick: () => engineAction('stop') }, t('停止引擎', 'Stop engine')),
            engine === null
              ? null
              : h('span', { style: engine.ok ? styles.status : styles.error },
                engine.ok
                  ? `连接正常（HTTP ${engine.status}）`
                  : engineInfo?.pid ? '引擎启动中…（首次加载模型约 40–90 秒）' : '未启动，首次朗读时自动拉起'),
            engineInfo?.pid ? h('span', { style: styles.status }, `PID ${engineInfo.pid}`) : null),
          h('details', { style: { marginTop: 4 } },
            h('summary', { style: { ...styles.label, cursor: 'pointer' } }, t('高级（引擎目录 / 端口）', 'Advanced (engine dir / port)')),
            h('div', { style: { display: 'grid', gap: 10, marginTop: 8 } },
              h(Field, { label: t('引擎目录（留空 = 使用插件自带副本）', 'Engine directory (empty = bundled copy)') },
                h('input', {
                  style: styles.input, value: draft.engineDir ?? '', spellCheck: false, placeholder: engineInfo?.dir ?? '',
                  onChange: (event) => patch({ engineDir: event.target.value }),
                })),
              h(Field, { label: t('引擎端口', 'Engine port') },
                h('input', {
                  type: 'number', style: styles.input, value: draft.enginePort, min: 1024, max: 65535,
                  onChange: (event) => patch({ enginePort: Number(event.target.value) }),
                })),
              h('p', { style: styles.label },
                t('改目录或端口后需要重新启用插件才生效；想接管已经在跑的外部引擎，请把端口改成它的端口。',
                  'Directory/port changes apply after re-enabling the plugin. To adopt an engine that is already running, set this port to its port.'))))),

        h('section', { style: styles.card },
          h('h3', { style: styles.cardTitle }, t('音频与缓存', 'Audio and cache')),
          h('p', { style: styles.mono }, `目录：${audio.dir}`),
          h('p', { style: styles.status },
            `${audio.files} 个音频，共 ${formatBytes(audio.bytes)}；已索引 ${audio.indexed ?? 0} 条回答`
            + (audio.lastCleanupAt ? `；上次清理 ${formatTime(audio.lastCleanupAt)}` : '')),
          h('label', { style: styles.checkRow },
            h('input', {
              type: 'checkbox', checked: draft.autoCleanEnabled,
              onChange: (event) => patch({ autoCleanEnabled: event.target.checked }),
            }),
            t('启动时自动清除超期音频', 'Delete expired audio on start')),
          h(Field, { label: t('保留天数（超过则删除）', 'Keep for (days)') },
            h('input', {
              type: 'number', style: styles.input, value: draft.autoCleanDays, min: 1, max: 3650, step: 1,
              onChange: (event) => patch({ autoCleanDays: Number(event.target.value) }),
            })),
            h('p', { style: styles.label },
              t('清理只在插件启动时执行一次：关闭软件期间不会删除任何文件，下次打开时才按上面的天数回收。',
                'Cleanup runs once per plugin start: nothing is deleted while the app is closed; the next launch reclaims it.')),
            h('div', { style: styles.actions },
              h('button', {
                type: 'button', style: styles.ghost, disabled: busy,
                onClick: cleanupNow,
              }, t('立即按当前设置清理', 'Clean now')),
              h('button', { type: 'button', style: styles.ghost, disabled: busy, onClick: clearAudio }, t('清空全部音频', 'Clear all audio')))),

        h('section', { style: styles.card },
          h('h3', { style: styles.cardTitle }, t('音色参数', 'Speech settings')),
          h('p', { style: { ...styles.label, margin: 0 } },
            t('改动语速、停顿或读法后，同一条回答会按新设置重新生成音频（旧音色的缓存仍保留，切回即复用）。',
              'Changing speed, pause or formatting regenerates the audio for that answer; other voices’ clips stay cached.')),
          h(Slider, {
            label: t('语速', 'Speed'), min: 0.7, max: 1.4, step: 0.05, value: draft.speed,
            onChange: (value) => patch({ speed: value }), format: (value) => `${value.toFixed(2)}×`,
          }),
          h(Slider, {
            label: t('分段之间的停顿', 'Pause between segments'), min: 0, max: 500, step: 20, value: draft.gapMs,
            onChange: (value) => patch({ gapMs: value }), format: (value) => `${value} ms`,
          }),
          h(Field, { label: t('连字符与下划线的读法', 'Hyphen / underscore reading') },
            h('select', {
              style: styles.select, value: draft.joinStyle,
              onChange: (event) => patch({ joinStyle: event.target.value }),
            },
            h('option', { value: 'word', style: styles.option }, t('逐一念出：横杠 / 下划线', 'Spell out: 横杠 / 下划线')),
            h('option', { value: 'natural', style: styles.option }, t('连读：GPT-SoVITS 念成 GPT SoVITS（合成更快）', 'Join words: GPT-SoVITS → "GPT SoVITS" (faster)'))),
          h(Slider, {
            label: t('温度（越低越稳，减少莫名换气/叹气）', 'Temperature (lower = steadier)'),
            min: 0.1, max: 1.5, step: 0.05, value: draft.temperature,
            onChange: (value) => patch({ temperature: value }), format: (value) => value.toFixed(2),
          }),
          h(Slider, {
            label: t('Top-K', 'Top-K'), min: 1, max: 30, step: 1, value: draft.topK,
            onChange: (value) => patch({ topK: value }), format: (value) => String(value),
          }),
          h(Slider, {
            label: t('Top-P', 'Top-P'), min: 0.1, max: 1, step: 0.05, value: draft.topP,
            onChange: (value) => patch({ topP: value }), format: (value) => value.toFixed(2),
          }),
          h(Slider, {
            label: t('重复惩罚', 'Repetition penalty'), min: 0.8, max: 2, step: 0.05, value: draft.repetitionPenalty,
            onChange: (value) => patch({ repetitionPenalty: value }), format: (value) => value.toFixed(2),
          }),
          h(Slider, {
            label: t('合并短句阈值（字数，0 = 不合并）', 'Merge shorts below (chars, 0 = off)'),
            min: 0, max: 60, step: 2, value: draft.mergeShortChars,
            onChange: (value) => patch({ mergeShortChars: value }),
            format: (value) => (value === 0 ? t('不合并', 'off') : String(value)),
          }),          h(Field, { label: t('文件路径的读法', 'File path reading') },
            h('select', {
              style: styles.select, value: draft.pathStyle,
              onChange: (event) => patch({ pathStyle: event.target.value }),
            },
            h('option', { value: 'summary', style: styles.option }, t('摘要：只念盘符与文件名', 'Summary: drive + file name only')),
            h('option', { value: 'literal', style: styles.option }, t('逐段念出：每个反斜杠都念', 'Literal: say every backslash')))))),

        h('section', { style: styles.card },
          h('h3', { style: styles.cardTitle }, t('行为', 'Behaviour')),
          h('label', { style: styles.checkRow },
            h('input', {
              type: 'checkbox', checked: draft.enabled,
              onChange: (event) => patch({ enabled: event.target.checked }),
            }),
            t('启用朗读（关闭后 speak 工具与试听都会拒绝执行）', 'Enable speech (the speak tool and preview refuse while off)')),
          h('label', { style: styles.checkRow },
            h('input', {
              type: 'checkbox', checked: draft.autoRead,
              onChange: (event) => { patch({ autoRead: event.target.checked }); store.set({ autoRead: event.target.checked }) },
            }),
            t('新回答自动朗读（也可用左下角的快捷按钮切换）', 'Read new answers automatically (or use the sidebar toggle)')),
          h('label', { style: styles.checkRow },
            h('input', {
              type: 'checkbox', checked: draft.preloadEngine,
              onChange: (event) => patch({ preloadEngine: event.target.checked }),
            }),
            t('启动软件时自动启动引擎（不勾选则点朗读时才启动）', 'Start the engine with the app (otherwise the first read starts it)')),
          h('label', { style: styles.checkRow },
            h('input', {
              type: 'checkbox', checked: draft.parallelInfer,
              onChange: (event) => patch({ parallelInfer: event.target.checked }),
            }),
            t('引擎内并行合成（更快，更占显存）', 'Parallel synthesis inside the engine (faster, more VRAM)')),
          h('label', { style: styles.checkRow },
            h('input', {
              type: 'checkbox', checked: draft.readTables,
              onChange: (event) => patch({ readTables: event.target.checked }),
            }),
            t('朗读表格内容（关闭后长表格不念，速度明显更快）', 'Read table rows (off = much faster on table-heavy answers)')),
          h('label', { style: styles.checkRow },
            h('input', {
              type: 'checkbox', checked: draft.idleUnloadEnabled,
              onChange: (event) => patch({ idleUnloadEnabled: event.target.checked }),
            }),
            t('空闲时自动卸载引擎（释放约 3 GB 显存）', 'Unload the engine when idle (frees ~3 GB of VRAM)')),
          draft.idleUnloadEnabled === true ? h(Slider, {
            label: t('空闲多少分钟后卸载', 'Unload after idle minutes'),
            min: 1, max: 180, step: 1, value: draft.idleUnloadMinutes,
            onChange: (value) => patch({ idleUnloadMinutes: value }),
            format: (value) => `${value} 分钟`,
          }) : null,
          h('label', { style: styles.checkRow },
            h('input', {
              type: 'checkbox', checked: draft.streamChunks,
              onChange: (event) => patch({ streamChunks: event.target.checked }),
            }),
            t('流式分块播放（实验性：首声更快，可能不稳定）', 'Chunked streaming playback (experimental)')),
          h(Slider, {
            label: t('音量', 'Volume'), min: 0, max: 1, step: 0.05, value: draft.volume,
            onChange: (value) => patch({ volume: value }), format: (value) => `${Math.round(value * 100)}%`,
          }),
          h(Field, { label: t('单次朗读的最大字数', 'Max characters per clip') },
            h('input', {
              type: 'number', style: styles.input, value: draft.maxChars, min: 80, max: 2000, step: 20,
              onChange: (event) => patch({ maxChars: Number(event.target.value) }),
            }))),

        h('div', { style: styles.actions },
          h('button', { type: 'button', style: styles.primary, disabled: busy, onClick: save },
            busy ? t('处理中…', 'Working…') : dirty ? t('保存设置', 'Save') : t('设置已保存', 'Saved')),
          h('button', { type: 'button', style: styles.ghost, disabled: busy, onClick: tryListen }, t('试听', 'Preview')),
          h('button', { type: 'button', style: styles.ghost, disabled: busy || !dirty, onClick: () => setDraft(saved) }, t('还原', 'Revert'))),

        status === '' ? null : h('p', { style: styles.status, role: 'status' }, status),
        error === '' ? null : h('p', { style: styles.error, role: 'alert' }, error),

        audioUrl === '' ? null : h('div', { style: styles.row },
          h('audio', { controls: true, src: audioUrl, style: styles.audio, autoPlay: true }),
          spoken === '' ? null : h('span', { style: styles.label }, `朗读文本：${spoken}`)))
    }

    /** Floating indicator so auto-read is visible and stoppable from anywhere. */
    function PlayerIndicator() {
      const state = usePlayer()
      if (state.owner === null && (state.notice === undefined || state.notice === '')) return null
      const isPlaying = state.owner !== null
      return h('div', {
        role: 'status',
        'aria-live': 'polite',
        style: {
          position: 'fixed', right: 24, bottom: 96, zIndex: 60,
          display: 'flex', alignItems: 'center', gap: 8,
          padding: '8px 12px', borderRadius: 999, fontSize: 12,
          pointerEvents: 'auto', // the overlay layer itself is click-through
          color: isPlaying ? 'var(--dsw-alias-text-primary, inherit)' : 'var(--dsw-alias-danger, #d33)',
          background: 'var(--dsw-alias-bg-elevated, rgba(30,30,30,0.92))',
          border: `1px solid ${BORDER}`,
          boxShadow: '0 6px 24px rgba(0,0,0,0.18)',
        },
      },
      icon(isPlaying ? SPEAKER_ON : SPEAKER_OFF, 16),
      h('span', null, isPlaying ? t('正在朗读', 'Reading aloud') : (state.notice ?? '')),
      isPlaying && state.total > 0
        ? h('span', { style: { opacity: 0.7, fontVariantNumeric: 'tabular-nums' } }, `${state.played}/${state.total}`)
        : null,
      isPlaying
        ? h('button', {
          type: 'button',
          onClick: stopPlayback,
          style: { cursor: 'pointer', border: 'none', background: 'transparent', color: 'inherit', font: 'inherit', padding: '0 2px', textDecoration: 'underline' },
        }, t('停止', 'Stop'))
        : h('button', {
          type: 'button',
          onClick: () => { player.notice = ''; notifyPlayer() },
          style: { cursor: 'pointer', border: 'none', background: 'transparent', color: 'inherit', font: 'inherit', padding: '0 2px', textDecoration: 'underline' },
        }, t('关闭', 'Dismiss')))
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('settings.section', () => ctx.slots.register(
          { name: 'settings.section', id: 'dsh-read-aloud-gpt-sovits', order: 25, label: () => '朗读' },
          ReadAloudPanel,
        ))
        ctx.slots.inject('sidebar.footer.action', () => ctx.slots.register(
          { name: 'sidebar.footer.action', id: 'dsh-read-aloud-gpt-sovits-auto', order: 45, label: () => '自动朗读' },
          AutoReadToggle,
        ))
        ctx.slots.inject('conversation.chat.assistant-actions', () => ctx.slots.register(
          { name: 'conversation.chat.assistant-actions', id: 'dsh-read-aloud-gpt-sovits-read', order: 20 },
          ReadAnswerAction,
        ))
        ctx.slots.inject('conversation.input.right', () => ctx.slots.register(
          { name: 'conversation.input.right', id: 'dsh-read-aloud-gpt-sovits-watch', order: 200 },
          AutoReadWatcher,
        ))
        ctx.slots.inject('conversation.chat.turnTail', () => ctx.slots.register(
          { name: 'conversation.chat.turnTail', id: 'dsh-read-aloud-gpt-sovits-turn-tail', order: 30 },
          TurnTailAutoRead,
        ))
        ctx.slots.inject('shell.overlay', () => ctx.slots.register(
          { name: 'shell.overlay', id: 'dsh-read-aloud-gpt-sovits-player', order: 110 },
          PlayerIndicator,
        ))
      },
    }
  },
})
