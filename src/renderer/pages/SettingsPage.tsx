import React, { useEffect, useRef, useState } from 'react'
import type { AppSettings } from '@shared/types'
import { DEFAULT_SETTINGS } from '@shared/types'
import type { DownloadProgress } from '../../main/services/modelManager'
import PersonaEditor from '../components/PersonaEditor'
import WakeWordSettings from '../components/WakeWordSettings'

export default function SettingsPage() {
  const [settings, setSettings] = useState<AppSettings>(DEFAULT_SETTINGS)
  const [voices, setVoices] = useState<string[]>([])
  const [saved, setSaved] = useState(false)
  const [ollamaOk, setOllamaOk] = useState<boolean | null>(null)
  const [ollamaModels, setOllamaModels] = useState<string[]>([])
  const [brainModels, setBrainModels] = useState<string[]>([])
  const [remote, setRemote] = useState<Awaited<ReturnType<typeof window.goga.invoke<'remote:status'>>> | null>(null)
  const [pairCode, setPairCode] = useState<string | null>(null)
  const [flux, setFlux] = useState<Awaited<ReturnType<typeof window.goga.invoke<'flux:status'>>> | null>(null)
  const [trading, setTrading] = useState<Awaited<ReturnType<typeof window.goga.invoke<'trading:status'>>> | null>(null)
  const [alpacaId, setAlpacaId] = useState('')
  const [alpacaSecret, setAlpacaSecret] = useState('')
  const [brainStatus, setBrainStatus] = useState<Awaited<ReturnType<typeof window.goga.invoke<'localModel:status'>>> | null>(null)

  // Kokoro install state
  type KokoroPhase = 'idle' | 'preflight' | 'confirming' | 'downloading' | 'done' | 'error'
  const [kokoroInstalled, setKokoroInstalled] = useState(false)
  const [kokoroPhase, setKokoroPhase] = useState<KokoroPhase>('idle')
  const [preflight, setPreflight] = useState<Awaited<ReturnType<typeof window.goga.invoke<'model:kokoro-preflight'>>> | null>(null)
  const [progress, setProgress] = useState<DownloadProgress | null>(null)
  const [browserReady, setBrowserReady] = useState<Awaited<ReturnType<typeof window.goga.invoke<'browser:readiness'>>> | null>(null)
  const unsubRef = useRef<(() => void) | null>(null)

  useEffect(() => {
    window.goga.invoke('settings:get').then(setSettings)
    window.goga.invoke('browser:readiness').then(setBrowserReady).catch(() => {})
    window.goga.invoke('tts:voices').then(setVoices)
    checkOllama()
    window.goga.invoke('model:kokoro-status').then(s => setKokoroInstalled(s.installed))
    window.goga.invoke('localModel:list').then(setBrainModels).catch(() => {})
    checkBrain()
    checkRemote()
    window.goga.invoke('flux:status').then(setFlux).catch(() => {})
    window.goga.invoke('trading:status').then(setTrading).catch(() => {})
    // Cleanup: remove progress listener if Settings unmounts mid-download
    return () => { unsubRef.current?.() }
  }, [])

  const checkOllama = async () => {
    setOllamaOk(null)
    const ok = await window.goga.invoke('ollama:status')
    setOllamaOk(ok)
    if (ok) {
      try {
        const models = await window.goga.invoke('ollama:models')
        setOllamaModels(models)
      } catch { /* older backend without ollama:models */ }
    }
  }

  const checkRemote = async () => {
    try { setRemote(await window.goga.invoke('remote:status')) } catch { /* older backend */ }
  }

  const startPairing = async () => {
    setPairCode(await window.goga.invoke('remote:pair'))
    // Show the new device as soon as it pairs; the code is valid for 5 minutes.
    const poll = setInterval(async () => {
      const status = await window.goga.invoke('remote:status')
      setRemote(prev => {
        if (prev && status.devices.length > prev.devices.length) { setPairCode(null); clearInterval(poll) }
        return status
      })
    }, 2000)
    setTimeout(() => { clearInterval(poll); setPairCode(null) }, 5 * 60_000)
  }

  const checkBrain = async () => {
    try { setBrainStatus(await window.goga.invoke('localModel:status')) } catch { /* older backend */ }
  }

  const [ttsReloadError, setTtsReloadError] = useState<string | null>(null)

  const update = (patch: Partial<AppSettings>) => setSettings(s => ({ ...s, ...patch }))

  // Only embedding models belong in the memory picker; a chat model there would load a second
  // LLM onto the GPU. The saved name may omit Ollama's ':latest' tag, so list it under that name.
  const embeddingModels = ollamaModels
    .filter(m => m.includes('embed'))
    .map(m => sameModel(m, settings.embeddingModelName) ? settings.embeddingModelName : m)

  const updateTtsProvider = async (provider: AppSettings['ttsProvider']) => {
    update({ ttsProvider: provider })
    setTtsReloadError(null)
    // Save immediately so the main process reloads the provider.
    const updated = { ...settings, ttsProvider: provider }
    await window.goga.invoke('settings:set', updated)
    const err = await window.goga.invoke('voice:reload-tts')
    if (err) setTtsReloadError(err)
  }

  /**
   * The wake switch acts immediately and saves itself: the main process opens the
   * microphone, records the setting, and reports back whether it really is
   * listening. This only mirrors the outcome into the form, so a later Save
   * cannot quietly turn the listener back on or off.
   */
  const setWakeEnabled = (on: boolean) => {
    update({ wakeWordEnabled: on, ...(on ? { voiceEnabled: true } : {}) })
  }

  const save = async () => {
    // Personality is saved by the persona editor on its own, so this form must not carry a
    // stale copy back over it.
    const { personality: _personality, ...rest } = settings
    await window.goga.invoke('settings:set', rest)
    // A changed brain model reloads in the background; refresh its status shortly after.
    setTimeout(checkBrain, 500)
    checkRemote()
    setSaved(true)
    setTimeout(() => setSaved(false), 2000)
  }

  const runPreflight = async () => {
    setKokoroPhase('preflight')
    try {
      const info = await window.goga.invoke('model:kokoro-preflight')
      setPreflight(info)
      setKokoroPhase('confirming')
    } catch (e) {
      setProgress({ phase: 'error', message: String(e) })
      setKokoroPhase('error')
    }
  }

  const startDownload = async () => {
    setKokoroPhase('downloading')
    // Subscribe to progress events; store unsub so we can clean up.
    unsubRef.current = window.goga.on('model:kokoro-progress', (p) => {
      setProgress(p)
      if (p.phase === 'done') {
        setKokoroInstalled(true)
        setKokoroPhase('done')
        unsubRef.current?.()
      }
      if (p.phase === 'error') {
        setKokoroPhase('error')
        unsubRef.current?.()
      }
    })
    try {
      await window.goga.invoke('model:kokoro-download')
    } catch (e) {
      setProgress({ phase: 'error', message: String(e) })
      setKokoroPhase('error')
      unsubRef.current?.()
    }
  }

  const resetKokoro = () => {
    unsubRef.current?.()
    setKokoroPhase('idle')
    setPreflight(null)
    setProgress(null)
  }

  return (
    <div className="g-page">
      <div className="g-page-inner">
      <div className="g-page-head">
        <div className="g-page-head-main">
          <h1 className="g-title">Settings</h1>
          <p className="g-purpose">Identity, models, voice, remote access and trading keys. Changes apply when you press Save.</p>
        </div>
        <div className="g-page-actions">
          <button onClick={save} className="g-btn g-btn--primary">{saved ? 'Saved' : 'Save'}</button>
        </div>
      </div>
      <div style={styles.form}>

        <Section label="Identity" />
        <Field label="Your name (Goga calls you this)">
          <input value={settings.userName} onChange={e => update({ userName: e.target.value })} style={{ width: 200 }} placeholder="Boss" />
        </Field>
        <p style={{ fontSize: 12, color: 'var(--text-muted)', margin: '4px 0 12px' }}>
          Personality and memory are edited in the two cards just below. They save on their own, so pressing Save up here does not undo them.
        </p>

        <PersonaEditor />

        <Section label="AI Model" />
        <Field label="Primary model">
          <select value={settings.primaryModel ?? 'local'} onChange={e => update({ primaryModel: e.target.value as AppSettings['primaryModel'] })} style={styles.select}>
            <option value="local">Local (node-llama-cpp)</option>
            <option value="ollama">Ollama</option>
          </select>
        </Field>
        <Field label="Brain model (local)">
          {brainModels.length > 0
            ? <select value={settings.localModelPath} onChange={e => update({ localModelPath: e.target.value })} style={styles.select}>
                {!brainModels.includes(settings.localModelPath) && <option value={settings.localModelPath}>{fileName(settings.localModelPath)}</option>}
                {brainModels.map(m => <option key={m} value={m}>{fileName(m)}</option>)}
              </select>
            : <input value={settings.localModelPath} onChange={e => update({ localModelPath: e.target.value })} style={{ width: 380 }} />}
        </Field>
        <Field label="Brain memory window">
          <select value={settings.localModelContextSize} onChange={e => update({ localModelContextSize: Number(e.target.value) })} style={styles.select}>
            <option value={4096}>4K tokens (fastest)</option>
            <option value={8192}>8K tokens (recommended)</option>
            <option value={16384}>16K tokens (needs more VRAM)</option>
          </select>
        </Field>
        <Field label="Brain status">
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <span style={{ color: brainStatus?.status === 'ready' ? 'var(--success)' : brainStatus?.status === 'error' ? 'var(--danger)' : 'var(--text-muted)' }}>
              {brainStatus === null ? 'Checking…'
                : brainStatus.status === 'ready' ? `Ready — ${fileName(brainStatus.modelPath)}`
                : brainStatus.status === 'error' ? `Error — ${brainStatus.error ?? 'failed to load'}`
                : brainStatus.status === 'loading' ? `Loading ${fileName(brainStatus.modelPath)}…`
                : 'Not loaded'}
            </span>
            <button onClick={checkBrain} style={styles.smallBtn}>Recheck</button>
          </div>
        </Field>
        <Field label="Vision model (Ollama)">
          {ollamaModels.length > 0
            ? <select value={settings.visionModelName} onChange={e => update({ visionModelName: e.target.value })} style={styles.select}>
                {!ollamaModels.some(m => sameModel(m, settings.visionModelName)) && <option value={settings.visionModelName}>{settings.visionModelName} (not installed)</option>}
                {/* Vision-capable models only (Qwen-VL, LLaVA, …); the saved name may omit ':latest'. */}
                {ollamaModels.filter(m => /vl|llava|vision/i.test(m))
                  .map(m => sameModel(m, settings.visionModelName) ? settings.visionModelName : m)
                  .map(m => <option key={m} value={m}>{m}</option>)}
              </select>
            : <input value={settings.visionModelName} onChange={e => update({ visionModelName: e.target.value })} style={{ width: 200 }} placeholder="qwen3-vl:4b" />}
        </Field>
        <Field label="Memory model (Ollama)">
          {ollamaModels.length > 0
            ? <select value={settings.embeddingModelName} onChange={e => update({ embeddingModelName: e.target.value })} style={styles.select}>
                <option value="">Off — keyword match only</option>
                {settings.embeddingModelName && !embeddingModels.includes(settings.embeddingModelName) && (
                  <option value={settings.embeddingModelName}>
                    {settings.embeddingModelName} {ollamaModels.some(m => sameModel(m, settings.embeddingModelName)) ? '(not a memory model)' : '(not installed)'}
                  </option>
                )}
                {embeddingModels.map(m => <option key={m} value={m}>{m}</option>)}
              </select>
            : <input value={settings.embeddingModelName} onChange={e => update({ embeddingModelName: e.target.value })} style={{ width: 200 }} placeholder="nomic-embed-text" />}
        </Field>
        <Field label="Ollama status">
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <span style={{
              width: 10, height: 10, borderRadius: '50%', flexShrink: 0,
              background: ollamaOk === null ? 'var(--text-muted)' : ollamaOk ? 'var(--success)' : 'var(--danger)'
            }} />
            <span style={{ color: ollamaOk === null ? 'var(--text-muted)' : ollamaOk ? 'var(--success)' : 'var(--danger)' }}>
              {ollamaOk === null ? 'Checking…' : ollamaOk ? 'Connected — Goga is fully alive' : 'Not running — download from ollama.ai'}
            </span>
            <button onClick={checkOllama} style={styles.smallBtn}>Recheck</button>
          </div>
        </Field>
        {!ollamaOk && ollamaOk !== null && (
          <div style={styles.ollamaGuide}>
            <strong>To activate Goga's full brain:</strong>
            <ol style={{ margin: '8px 0 0 16px', lineHeight: 2 }}>
              <li>Download Ollama from <strong>ollama.ai</strong></li>
              <li>Install and open it</li>
              <li>Open a terminal and run: <code style={styles.code}>ollama pull llama3</code></li>
              <li>Come back and click Recheck — Goga will be fully alive</li>
            </ol>
          </div>
        )}
        <Field label="Model Endpoint">
          <input value={settings.modelEndpoint} onChange={e => update({ modelEndpoint: e.target.value })} style={{ width: 280 }} />
        </Field>
        <Field label="Model Name">
          {ollamaModels.length > 0
            ? <select value={settings.modelName} onChange={e => update({ modelName: e.target.value })} style={styles.select}>
                {/* Without this a missing model shows as the first listed one, misreporting what is saved. */}
                {!ollamaModels.includes(settings.modelName) && <option value={settings.modelName}>{settings.modelName} (not installed)</option>}
                {/* Embedding models cannot chat. */}
                {ollamaModels.filter(m => !m.includes('embed')).map(m => <option key={m} value={m}>{m}</option>)}
              </select>
            : <input value={settings.modelName} onChange={e => update({ modelName: e.target.value })} style={{ width: 200 }} placeholder="llama3" />}
        </Field>

        <Section label="Devices (Rabbit R1)" />
        <Field label="Let my devices talk to Goga (home Wi-Fi only)">
          <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
            <input type="checkbox" checked={settings.remoteEnabled ?? false} onChange={e => update({ remoteEnabled: e.target.checked })} />
            <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>
              Save to apply. Only paired devices on your home network can connect; risky actions still wait for your approval here.
            </span>
          </div>
        </Field>
        {settings.remoteEnabled && (
          <>
            <Field label="Connection">
              <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                <span style={{ color: remote?.listening ? 'var(--success)' : remote?.error ? 'var(--danger)' : 'var(--text-muted)' }}>
                  {remote === null ? 'Checking…'
                    : remote.listening ? `Ready at ${remote.addresses.map(a => `${a}:${remote.port}`).join(', ') || `port ${remote.port}`}`
                    : remote.error ? `Not available — ${remote.error}` : 'Off — press Save'}
                </span>
                <button onClick={checkRemote} style={styles.smallBtn}>Recheck</button>
              </div>
            </Field>
            <Field label="Port">
              <input type="number" min={1024} max={65535} value={settings.remotePort ?? 8765} onChange={e => update({ remotePort: Number(e.target.value) })} style={{ width: 100 }} />
            </Field>
            <Field label="Pair a device">
              <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                <button onClick={startPairing} disabled={!remote?.listening} style={styles.smallBtn}>Pair a device</button>
                {pairCode && <span>Enter code <strong style={{ fontSize: 18, letterSpacing: 2 }}>{pairCode}</strong> on the device (valid 5 minutes)</span>}
              </div>
            </Field>
            <Field label="Paired devices">
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                {(remote?.devices ?? []).length === 0 && <span style={{ color: 'var(--text-muted)' }}>None yet</span>}
                {(remote?.devices ?? []).map(d => (
                  <div key={d.id} style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                    <span>{d.name}</span>
                    <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                      {d.lastSeen ? `last seen ${new Date(d.lastSeen).toLocaleString()}` : `paired ${new Date(d.pairedAt).toLocaleDateString()}`}
                    </span>
                    <button onClick={async () => { await window.goga.invoke('remote:forget', d.id); checkRemote() }} style={styles.smallBtn}>Forget</button>
                  </div>
                ))}
              </div>
            </Field>
          </>
        )}

        <Section label="Flux (circuit-board design)" />
        <Field label="Flux account">
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
            <span style={{ color: flux?.connected ? 'var(--success)' : flux?.error ? 'var(--danger)' : 'var(--text-muted)' }}>
              {flux === null ? 'Checking…'
                : flux.connected ? `Connected — ${flux.tools.length} Flux tools`
                : flux.signingIn ? 'Finish signing in to Flux in your browser…'
                : flux.error ? `Not connected — ${flux.error}` : 'Not connected'}
            </span>
            {flux?.connected
              ? <button onClick={async () => setFlux(await window.goga.invoke('flux:disconnect'))} style={styles.smallBtn}>Disconnect</button>
              : <button disabled={flux?.signingIn} onClick={async () => {
                  setFlux(f => f && { ...f, signingIn: true, error: null })
                  setFlux(await window.goga.invoke('flux:connect'))
                }} style={styles.smallBtn}>Connect Flux</button>}
          </div>
        </Field>

        <Section label="Trading (practice, fake money)" />
        <Field label="Alpaca paper keys">
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <span style={{ color: trading?.paperValue != null ? 'var(--success)' : trading?.error ? 'var(--danger)' : 'var(--text-muted)' }}>
              {trading === null ? 'Checking…'
                : trading.paperValue != null ? `Connected — practice account value $${trading.paperValue.toLocaleString(undefined, { maximumFractionDigits: 2 })}`
                : trading.error ? `Not connected — ${trading.error}`
                : 'Not connected. Crypto and forex prices work without keys; US stocks, news and the practice account need free Alpaca paper keys (alpaca.markets → Paper Trading → API keys).'}
            </span>
            {trading?.hasKeys && trading.paperValue != null
              ? <div><button onClick={async () => setTrading(await window.goga.invoke('trading:forgetKeys'))} style={styles.smallBtn}>Remove keys</button></div>
              : <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                  <input placeholder="Key ID (starts with PK)" value={alpacaId} onChange={e => setAlpacaId(e.target.value)} style={{ width: 200 }} />
                  <input placeholder="Secret key" type="password" value={alpacaSecret} onChange={e => setAlpacaSecret(e.target.value)} style={{ width: 260 }} />
                  <button disabled={!alpacaId || !alpacaSecret} onClick={async () => {
                    setTrading(await window.goga.invoke('trading:saveKeys', alpacaId, alpacaSecret))
                    setAlpacaSecret('')
                  }} style={styles.smallBtn}>Save keys</button>
                </div>}
          </div>
        </Field>
        <Field label="Biggest position (% of account)">
          <input type="number" min={1} max={100} value={settings.tradingMaxPositionPct ?? 10} onChange={e => update({ tradingMaxPositionPct: Number(e.target.value) })} style={{ width: 80 }} />
        </Field>
        <Field label="Stop trading for the day after losing (%)">
          <input type="number" min={0.5} max={50} step={0.5} value={settings.tradingDailyLossPct ?? 3} onChange={e => update({ tradingDailyLossPct: Number(e.target.value) })} style={{ width: 80 }} />
        </Field>
        <Field label="Every new trade needs a stop">
          <input type="checkbox" checked={settings.tradingRequireStop ?? true} onChange={e => update({ tradingRequireStop: e.target.checked })} />
        </Field>

        <Section label="Alpaca broker limits (enforced on every order, paper and live)" />
        <Field label="Biggest position (% of account)">
          <input type="number" min={1} max={100} value={settings.brokerMaxPositionPct ?? 10} onChange={e => update({ brokerMaxPositionPct: Number(e.target.value) })} style={{ width: 80 }} />
        </Field>
        <Field label="Most positions held at once">
          <input type="number" min={1} max={50} value={settings.brokerMaxOpenPositions ?? 5} onChange={e => update({ brokerMaxOpenPositions: Number(e.target.value) })} style={{ width: 80 }} />
        </Field>
        <Field label="Largest single order ($)">
          <input type="number" min={1} step={1} value={settings.brokerMaxOrderNotional ?? 2000} onChange={e => update({ brokerMaxOrderNotional: Number(e.target.value) })} style={{ width: 100 }} />
        </Field>
        <Field label="Halt trading for the day after losing (%)">
          <input type="number" min={0.5} max={50} step={0.5} value={settings.brokerDailyLossPct ?? 3} onChange={e => update({ brokerDailyLossPct: Number(e.target.value) })} style={{ width: 80 }} />
        </Field>
        <Field label="Datasheet folder (Engineering)">
          <input value={settings.eeDatasheetDir ?? ''} placeholder="Optional: a folder of datasheet PDFs" onChange={e => update({ eeDatasheetDir: e.target.value })} style={{ width: 320 }} />
        </Field>

        <Section label="Voice & Speech" />
        <Field label="TTS provider">
          <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
            <select
              value={settings.ttsProvider ?? 'sapi'}
              onChange={e => updateTtsProvider(e.target.value as AppSettings['ttsProvider'])}
              style={styles.select}
            >
              <option value="sapi">Windows SAPI (built-in, offline)</option>
              <option value="kokoro">Kokoro (local neural TTS){kokoroInstalled ? ' ✓' : ' — not installed'}</option>
              <option value="elevenlabs">ElevenLabs (cloud)</option>
            </select>
            {ttsReloadError && (
              <span style={{ fontSize: 11, color: 'var(--danger)' }}>Provider error: {ttsReloadError}</span>
            )}
          </div>
        </Field>

        {/* ── Kokoro install section ─────────────────────────────────── */}
        {(settings.ttsProvider ?? 'sapi') === 'kokoro' && (
          <div style={styles.kokoroBox}>
            {kokoroInstalled && kokoroPhase === 'idle' && (
              <span style={{ color: 'var(--success)' }}>✓ Kokoro model installed and verified.</span>
            )}

            {!kokoroInstalled && kokoroPhase === 'idle' && (
              <>
                <span style={{ color: 'var(--text-muted)' }}>Kokoro model not installed.</span>
                <button onClick={runPreflight} style={{ ...styles.smallBtn, marginLeft: 12 }}>Show download info…</button>
              </>
            )}

            {kokoroPhase === 'preflight' && (
              <span style={{ color: 'var(--text-muted)' }}>Loading manifest…</span>
            )}

            {kokoroPhase === 'confirming' && preflight && (
              <div style={{ width: '100%' }}>
                <div style={styles.preflightGrid}>
                  <Row label="Source commit" value={preflight.commit} mono />
                  <Row label="Manifest" value={`v${preflight.manifestVersion}`} />
                  <Row label="Total size" value={preflight.totalSize} />
                  <Row label="Destination" value={preflight.destination} mono />
                </div>
                <div style={{ marginTop: 10, fontSize: 12, color: 'var(--text-muted)' }}>Artifacts:</div>
                <table style={styles.artifactTable}>
                  <thead>
                    <tr>
                      <th style={styles.th}>File</th>
                      <th style={styles.th}>Size</th>
                      <th style={styles.th}>SHA-256</th>
                    </tr>
                  </thead>
                  <tbody>
                    {preflight.artifacts.map(a => (
                      <tr key={a.filename}>
                        <td style={styles.td}><code style={styles.mono}>{a.filename}</code></td>
                        <td style={styles.td}>{a.sizeMB} MB</td>
                        <td style={styles.td}><code style={{ ...styles.mono, fontSize: 10 }}>{a.sha256}</code></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                <div style={{ display: 'flex', gap: 10, marginTop: 14 }}>
                  <button onClick={startDownload} style={styles.confirmBtn}>Confirm — Download {preflight.totalSize}</button>
                  <button onClick={resetKokoro} style={styles.smallBtn}>Cancel</button>
                </div>
              </div>
            )}

            {kokoroPhase === 'downloading' && progress && (
              <div style={{ width: '100%' }}>
                <div style={{ marginBottom: 6, fontSize: 12 }}>{progress.message}</div>
                {progress.percent !== undefined && (
                  <div style={styles.progressTrack}>
                    <div style={{ ...styles.progressBar, width: `${progress.percent}%` }} />
                  </div>
                )}
              </div>
            )}

            {kokoroPhase === 'done' && (
              <span style={{ color: 'var(--success)' }}>✓ Kokoro installed and verified. Save settings to activate.</span>
            )}

            {kokoroPhase === 'error' && (
              <div style={{ width: '100%' }}>
                <span style={{ color: 'var(--danger)' }}>{progress?.message ?? 'Unknown error'}</span>
                <button onClick={resetKokoro} style={{ ...styles.smallBtn, marginLeft: 12 }}>Retry</button>
              </div>
            )}
          </div>
        )}

        <Field label="STT provider">
          <select value={settings.sttProvider ?? 'windows'} onChange={e => update({ sttProvider: e.target.value as AppSettings['sttProvider'] })} style={styles.select} disabled={!settings.voiceEnabled}>
            <option value="windows">Windows Speech (offline, fast)</option>
            <option value="whisper">Whisper (accurate, local)</option>
          </select>
        </Field>
        {(settings.sttProvider ?? 'windows') === 'whisper' && (
          <>
            <Field label="Whisper model">
              <select value={settings.whisperModel ?? 'base'} onChange={e => update({ whisperModel: e.target.value as AppSettings['whisperModel'] })} style={styles.select} disabled={!settings.voiceEnabled}>
                <option value="tiny">tiny (fastest, lowest accuracy)</option>
                <option value="base">base (recommended)</option>
                <option value="small">small (better accuracy)</option>
                <option value="medium">medium (high accuracy)</option>
                <option value="large-v2">large-v2 (best accuracy)</option>
                <option value="large-v3">large-v3 (best accuracy, newest)</option>
              </select>
            </Field>
            <Field label="Whisper device">
              <select value={settings.whisperDevice ?? 'cpu'} onChange={e => update({ whisperDevice: e.target.value as AppSettings['whisperDevice'] })} style={styles.select} disabled={!settings.voiceEnabled}>
                <option value="cpu">CPU (works everywhere)</option>
                <option value="cuda">CUDA (RTX GPU — requires CUDA toolkit)</option>
                <option value="auto">Auto</option>
              </select>
            </Field>
            <Field label="Language (blank = auto-detect)">
              <input value={settings.whisperLanguage ?? ''} onChange={e => update({ whisperLanguage: e.target.value })} style={{ width: 120 }} placeholder="en, fr, de…" disabled={!settings.voiceEnabled} />
            </Field>
          </>
        )}
        <Field label="Sleep in the tray when the window is closed">
          <input type="checkbox" checked={settings.sleepOnClose ?? true} onChange={e => update({ sleepOnClose: e.target.checked })} />
        </Field>
        <Field label="Start with Windows (asleep in the tray)">
          <input type="checkbox" checked={settings.startWithWindows ?? true} onChange={e => update({ startWithWindows: e.target.checked })} />
        </Field>
        <Field label="Watch and protect the PC (startup programs, new apps, Defender, USB, home network)">
          <input type="checkbox" checked={settings.guardianEnabled ?? true} onChange={e => update({ guardianEnabled: e.target.checked })} />
        </Field>
        <Field label="Learn my routine (which apps I use and when; titles only, never typing)">
          <input type="checkbox" checked={settings.routineLearning ?? true} onChange={e => update({ routineLearning: e.target.checked })} />
        </Field>
        <Field label="Voice conversation">
          <input type="checkbox" checked={settings.voiceEnabled} onChange={e => update({ voiceEnabled: e.target.checked })} />
        </Field>
        <WakeWordSettings
          voiceEnabled={settings.voiceEnabled}
          wakeEnabled={settings.wakeWordEnabled ?? false}
          phrase={settings.wakePhrase || 'hey goga'}
          onEnable={setWakeEnabled}
        />
        <Field label="Wake phrase">
          <input value={settings.wakePhrase ?? 'hey goga'} onChange={e => update({ wakePhrase: e.target.value })} style={{ width: 180 }} disabled={!settings.voiceEnabled || !settings.wakeWordEnabled} />
        </Field>
        <Field label="Automatically speak responses">
          <input type="checkbox" checked={settings.autoSpeakResponses ?? true} onChange={e => update({ autoSpeakResponses: e.target.checked })} disabled={!settings.voiceEnabled} />
        </Field>
        <Field label="Allow barge-in (interrupt Goga while speaking)">
          <input type="checkbox" checked={settings.allowBargeIn ?? true} onChange={e => update({ allowBargeIn: e.target.checked })} disabled={!settings.voiceEnabled} />
        </Field>
        <Field label={`Conversation window (${settings.conversationWindowSecs ?? 45}s after last interaction)`}>
          <input type="range" min="10" max="120" step="5" value={settings.conversationWindowSecs ?? 45} onChange={e => update({ conversationWindowSecs: Number(e.target.value) })} disabled={!settings.voiceEnabled || !settings.wakeWordEnabled} style={{ width: 180 }} />
        </Field>
        <Field label="Goga voice">
          <select value={settings.voiceName} onChange={e => update({ voiceName: e.target.value })} style={styles.select} disabled={!settings.voiceEnabled}>
            <option value="">System default</option>
            {voices.map(v => <option key={v} value={v}>{v}</option>)}
          </select>
          <button onClick={() => window.goga.invoke('tts:speak', 'Hey, I am Goga. Good to meet you.')} disabled={!settings.voiceEnabled} style={{ ...styles.smallBtn, marginLeft: 8 }}>Test</button>
        </Field>
        <Field label={`Speech rate (${settings.voiceRate.toFixed(1)}x)`}>
          <input type="range" min="0.5" max="2" step="0.1" value={settings.voiceRate} onChange={e => update({ voiceRate: parseFloat(e.target.value) })} disabled={!settings.voiceEnabled} style={{ width: 180 }} />
        </Field>
        <Field label={`Volume (${Math.round(settings.voiceVolume * 100)}%)`}>
          <input type="range" min="0" max="1" step="0.05" value={settings.voiceVolume} onChange={e => update({ voiceVolume: parseFloat(e.target.value) })} disabled={!settings.voiceEnabled} style={{ width: 180 }} />
        </Field>

        <Section label="Learning from video & audio" />
        <Field label="Read a video's slides and on-screen text (vision model), not just the audio">
          <input type="checkbox" checked={settings.videoReadFrames ?? true} onChange={e => update({ videoReadFrames: e.target.checked })} />
        </Field>
        <Field label="Model for long recordings (over ~40 min, where the accurate model would take hours)">
          <select value={settings.mediaFastModel ?? 'medium'} onChange={e => update({ mediaFastModel: e.target.value as AppSettings['mediaFastModel'] })} style={styles.select}>
            <option value="tiny">tiny (fastest, lowest accuracy)</option>
            <option value="base">base</option>
            <option value="small">small</option>
            <option value="medium">medium (recommended)</option>
          </select>
        </Field>
        <Field label="Learn from the web when asked ('research X online' — searches, reads, and summarizes pages locally; never browses on its own)">
          <input type="checkbox" checked={settings.webLearnEnabled ?? true} onChange={e => update({ webLearnEnabled: e.target.checked })} />
        </Field>
        <Field label="Kill switch — allow web research to SAVE notes to memory (off = it can still read pages but nothing is written)">
          <input type="checkbox" checked={settings.webLearnSavesEnabled ?? true} onChange={e => update({ webLearnSavesEnabled: e.target.checked })} />
        </Field>
        <Field label={`Web-note save limit per hour (${settings.webLearnMaxSavesPerHour ?? 20})`}>
          <input type="number" min={0} max={200} value={settings.webLearnMaxSavesPerHour ?? 20} onChange={e => update({ webLearnMaxSavesPerHour: Math.max(0, parseInt(e.target.value, 10) || 0) })} style={{ width: 100 }} />
        </Field>
        <Field label="Browser Goga drives for interactive automation">
          <select
            value={settings.browserEngine ?? 'firefox'}
            onChange={e => update({ browserEngine: e.target.value as AppSettings['browserEngine'] })}
            style={styles.select}
          >
            <option value="firefox">Firefox (WebDriver BiDi — installed Firefox)</option>
            <option value="brave">Brave (Playwright/Chromium — installed Brave)</option>
          </select>
        </Field>
        <Field label="Which Brave Goga uses for the Cantina work">
          <select
            value={settings.braveSessionMode ?? 'everyday'}
            onChange={e => update({ braveSessionMode: e.target.value as AppSettings['braveSessionMode'] })}
            style={styles.select}
          >
            <option value="everyday">your everyday Brave — attach to the one you already use</option>
            <option value="own-profile">own profile — a separate Brave that Goga starts</option>
          </select>
        </Field>
        {browserReady && (() => {
          const chosen = (settings.browserEngine ?? 'firefox') === 'brave' ? browserReady.brave : browserReady.firefox
          return (
            <div style={{ fontSize: 12, color: chosen.installed ? '#6a9955' : '#c08040', marginTop: -6, marginBottom: 6, maxWidth: 560 }}>
              {chosen.installed ? '✓ ' : '✗ '}{chosen.message}
              <div style={{ color: '#888', marginTop: 2 }}>
                This preference is for browsing only. It never relaxes a bug-bounty scope check, an approval, or a program rule.
              </div>
            </div>
          )
        })()}

        <Section label="General" />
        <Field label="Log Retention (days)">
          <input type="number" value={settings.logRetentionDays} onChange={e => update({ logRetentionDays: Number(e.target.value) })} style={{ width: 80 }} />
        </Field>
        <Field label="Require Approval for All Actions">
          <input type="checkbox" checked={settings.requireApprovalForAll} onChange={e => update({ requireApprovalForAll: e.target.checked })} />
        </Field>
        <Field label="Auto-approve actions below risk level">
          <select
            value={settings.autoApproveBelow}
            onChange={e => update({ autoApproveBelow: e.target.value as AppSettings['autoApproveBelow'] })}
            style={styles.select}
            disabled={settings.requireApprovalForAll}
          >
            <option value="low">Low only</option>
            <option value="medium">Low + Medium</option>
            <option value="high">Low + Medium + High</option>
            <option value="critical">Everything (not recommended)</option>
          </select>
        </Field>
        <Field label="Agent max steps per task">
          <input type="number" min={1} max={50} value={settings.agentMaxSteps} onChange={e => update({ agentMaxSteps: Number(e.target.value) })} style={{ width: 80 }} />
        </Field>
        <Field label="Vision model (Ollama)">
          <input value={settings.visionModelName} onChange={e => update({ visionModelName: e.target.value })} style={{ width: 200 }} placeholder="llava:13b" />
        </Field>
      </div>
      </div>
    </div>
  )
}

function Section({ label }: { label: string }) {
  return <div style={{ paddingTop: 20, paddingBottom: 6, fontSize: 11, textTransform: 'uppercase', letterSpacing: 1, color: 'var(--accent)', fontWeight: 700 }}>{label}</div>
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 16, padding: '10px 0', borderBottom: '1px solid var(--border)' }}>
      <span style={{ width: 260, color: 'var(--text-muted)', flexShrink: 0 }}>{label}</span>
      {children}
    </div>
  )
}

function Row({ label, value, mono }: { label: string; value: string; mono?: boolean }) {
  return (
    <div style={{ display: 'flex', gap: 12, padding: '3px 0', fontSize: 12 }}>
      <span style={{ width: 120, color: 'var(--text-muted)', flexShrink: 0 }}>{label}</span>
      <span style={mono ? { fontFamily: 'monospace', wordBreak: 'break-all' } : {}}>{value}</span>
    </div>
  )
}

const styles: Record<string, React.CSSProperties> = {
  container: { display: 'flex', flexDirection: 'column', flex: 1, overflow: 'hidden' },
  toolbar: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '12px 24px', borderBottom: '1px solid var(--border)' },
  form: { padding: '0 0 24px' },
  saveBtn: { background: 'var(--accent)', color: '#fff', fontWeight: 600 },
  textarea: { background: 'var(--surface2)', color: 'var(--text)', border: '1px solid var(--border)', borderRadius: 'var(--radius)', padding: '6px 10px', width: 420, resize: 'vertical', fontFamily: 'inherit' },
  select: { background: 'var(--surface2)', color: 'var(--text)', border: '1px solid var(--border)', borderRadius: 'var(--radius)', padding: '6px 10px', minWidth: 200 },
  smallBtn: { background: 'var(--surface2)', color: 'var(--text)', padding: '5px 10px' },
  ollamaGuide: { background: 'var(--surface2)', border: '1px solid var(--border)', borderRadius: 'var(--radius)', padding: '12px 16px', margin: '8px 0', fontSize: 13, lineHeight: 1.6 },
  code: { background: 'var(--surface)', padding: '2px 6px', borderRadius: 4, fontFamily: 'monospace', fontSize: 12 },
  kokoroBox: { background: 'var(--surface2)', border: '1px solid var(--border)', borderRadius: 'var(--radius)', padding: '14px 16px', margin: '6px 0 10px', display: 'flex', alignItems: 'flex-start', flexWrap: 'wrap', gap: 8 },
  preflightGrid: { display: 'flex', flexDirection: 'column', gap: 2, marginBottom: 4 },
  artifactTable: { width: '100%', borderCollapse: 'collapse', fontSize: 12 },
  th: { textAlign: 'left', padding: '4px 8px', borderBottom: '1px solid var(--border)', color: 'var(--text-muted)', fontWeight: 600 },
  td: { padding: '4px 8px', borderBottom: '1px solid var(--border)', verticalAlign: 'top' },
  mono: { fontFamily: 'monospace' },
  confirmBtn: { background: 'var(--accent)', color: '#fff', fontWeight: 600, padding: '6px 14px' },
  progressTrack: { height: 6, background: 'var(--border)', borderRadius: 3, overflow: 'hidden', width: '100%' },
  progressBar: { height: '100%', background: 'var(--accent)', transition: 'width 0.3s ease' },
}

function fileName(p: string) {
  return p.split(/[\\/]/).pop() ?? p
}

function sameModel(a: string, b: string) {
  const base = (m: string) => m.replace(/:latest$/, '')
  return base(a) === base(b)
}
