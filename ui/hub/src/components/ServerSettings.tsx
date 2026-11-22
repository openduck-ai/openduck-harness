import { useTranslation } from 'react-i18next'
import { useEffect, useRef, useState } from 'react'
import type { createApi } from '@aaif/goose-hub-core'
import { Sun, Moon, Laptop } from 'lucide-react'
import { useTheme } from '../contexts/ThemeContext'
import { OpenDuckConfigPanel } from './OpenDuckConfigPanel'
import { ProjectRootsEditor } from './ProjectRootsEditor'
import { useProjectRoots } from './useProjectRoots'
import { MemoryMonitorPanel } from './MemoryMonitorPanel'
import { NetworkStatusPanel } from './NetworkStatusPanel'
import {
  parseSettingsHash,
  resolveSettingsSectionTarget,
  settingsNavGroups,
} from '../settingsNav.ts'

interface ServerSettingsProps {
  baseUrl: string
  secret: string
  onSaveConnection: (url: string, secret: string) => void
  isConnected: boolean
  api: ReturnType<typeof createApi>
  totalProjects: number
  activeSessionsCount: number
  targetSection?: { id: string; seq: number } | null
}

export function ServerSettings({
  baseUrl,
  secret,
  onSaveConnection,
  isConnected,
  api,
  totalProjects,
  activeSessionsCount,
  targetSection,
}: ServerSettingsProps) {
  const { t } = useTranslation()
  const { themePreference, setThemePreference, resolvedTheme } = useTheme()
  const projectRoots = useProjectRoots(api)
  const [inputUrl, setInputUrl] = useState(baseUrl)
  const [inputSecret, setInputSecret] = useState(secret)
  const [requestTimeoutSecs, setRequestTimeoutSecs] = useState<number>(() => {
    try {
      const stored = localStorage.getItem('openduck.api.timeoutMs')
      if (stored) {
        const val = parseInt(stored, 10)
        if (!Number.isNaN(val) && val >= 0) return Math.round(val / 1000)
      }
    } catch {}
    return 12
  })
  const [historyTimeoutSecs, setHistoryTimeoutSecs] = useState<number>(() => {
    try {
      const stored = localStorage.getItem('openduck.harness.historyTimeoutMs')
      if (stored) {
        const val = parseInt(stored, 10)
        if (!Number.isNaN(val) && val >= 0) return Math.round(val / 1000)
      }
    } catch {}
    return 60
  })
  const [testing, setTesting] = useState(false)
  const [pingLatency, setPingLatency] = useState<number | null>(null)
  const [testResult, setTestResult] = useState<{ success: boolean; error?: string } | null>(null)
  const [savedSuccess, setSavedSuccess] = useState(false)
  const [visibleSection, setVisibleSection] = useState('settings-connection')
  const [pinnedSection, setPinnedSection] = useState<string | null>(null)
  const pinnedRef = useRef<string | null>(null)
  const pendingAnchorRef = useRef<string | null>(null)
  const sectionsRef = useRef<HTMLDivElement>(null)
  const activeSection = pinnedSection ?? visibleSection

  const getAvailableSections = () => {
    const root = sectionsRef.current
    return new Set(
      [...(root?.querySelectorAll<HTMLElement>('[data-settings-section]') ?? [])]
        .map((node) => node.dataset.settingsSection)
        .filter((sectionId): sectionId is string => Boolean(sectionId)),
    )
  }

  const scrollElementIntoView = (element: HTMLElement) => {
    const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches
    element.scrollIntoView({ behavior: reduceMotion ? 'auto' : 'smooth', block: 'start' })
  }

  const scrollToSection = (id: string, options?: { updateHash?: boolean }) => {
    const available = getAvailableSections()
    if (available.has(id)) {
      pendingAnchorRef.current = null
    } else {
      pendingAnchorRef.current = id
    }
    const targetId = resolveSettingsSectionTarget(id, available)
    const target = document.getElementById(targetId)
    pinnedRef.current = id
    setPinnedSection(id)
    if (options?.updateHash && typeof window !== 'undefined' && window.history) {
      const nextUrl = `${window.location.pathname}${window.location.search}#${id}`
      if (nextUrl !== `${window.location.pathname}${window.location.search}${window.location.hash}`) {
        window.history.replaceState(null, '', nextUrl)
      }
    }
    if (target) {
      scrollElementIntoView(target)
    }
  }

  useEffect(() => {
    const root = sectionsRef.current
    if (!root) return
    let frame = 0
    const update = () => {
      frame = 0
      const nodes = [...root.querySelectorAll<HTMLElement>('[data-settings-section]')]
      if (nodes.length === 0) return
      const marker = 96
      let current = nodes[0]
      for (const node of nodes) {
        if (node.getBoundingClientRect().top <= marker) current = node
      }
      const id = current.dataset.settingsSection
      if (!id) return
      setVisibleSection(id)
      if (pinnedRef.current === id) {
        pinnedRef.current = null
        setPinnedSection(null)
      }
    }
    const onScroll = () => {
      if (frame) return
      frame = requestAnimationFrame(update)
    }
    const onMutations = () => {
      onScroll()
      const pending = pendingAnchorRef.current
      if (pending) {
        const target = document.getElementById(pending)
        if (target) {
          pendingAnchorRef.current = null
          scrollElementIntoView(target)
        }
      }
    }
    const releasePin = (event: Event) => {
      const target = event.target
      if (target instanceof Element && target.closest('.settings-section-nav')) return
      pinnedRef.current = null
      pendingAnchorRef.current = null
      setPinnedSection(null)
    }
    update()
    window.addEventListener('scroll', onScroll, { passive: true })
    window.addEventListener('resize', onScroll)
    window.addEventListener('wheel', releasePin, { passive: true })
    window.addEventListener('touchmove', releasePin, { passive: true })
    window.addEventListener('pointerdown', releasePin)
    const mutations = new MutationObserver(onMutations)
    mutations.observe(root, { childList: true, subtree: true })
    return () => {
      window.removeEventListener('scroll', onScroll)
      window.removeEventListener('resize', onScroll)
      window.removeEventListener('wheel', releasePin)
      window.removeEventListener('touchmove', releasePin)
      window.removeEventListener('pointerdown', releasePin)
      mutations.disconnect()
      if (frame) cancelAnimationFrame(frame)
    }
  }, [])

  useEffect(() => {
    const initialId =
      targetSection?.id ??
      (typeof window !== 'undefined' ? parseSettingsHash(window.location.hash) : null)
    if (initialId) {
      scrollToSection(initialId, { updateHash: Boolean(targetSection?.id) })
    }
  }, [targetSection])

  useEffect(() => {
    const onHashChange = () => {
      const id = parseSettingsHash(window.location.hash)
      if (id) {
        scrollToSection(id, { updateHash: false })
      }
    }
    window.addEventListener('hashchange', onHashChange)
    return () => window.removeEventListener('hashchange', onHashChange)
  }, [])

  const handleSave = () => {
    onSaveConnection(inputUrl, inputSecret)
    try {
      localStorage.setItem('openduck.api.timeoutMs', String(requestTimeoutSecs * 1000))
      localStorage.setItem('openduck.harness.historyTimeoutMs', String(historyTimeoutSecs * 1000))
    } catch {}
    setSavedSuccess(true)
    setTimeout(() => setSavedSuccess(false), 3000)
  }

  const handleTestConnection = async () => {
    setTesting(true)
    setTestResult(null)
    setPingLatency(null)
    const startTime = performance.now()
    try {
      await api.listProjects()
      const latency = Math.round(performance.now() - startTime)
      setPingLatency(latency)
      setTestResult({
        success: true,
      })
    } catch (cause) {
      setTestResult({
        success: false,
        error: cause instanceof Error ? cause.message : undefined,
      })
    } finally {
      setTesting(false)
    }
  }

  return (
    <div className="management-page-container">
      <div className="management-page-header">
        <div>
          <p className="eyebrow">{t('settings.server.eyebrow')}</p>
          <h2>{t('settings.server.title')}</h2>
          <p className="muted">
            {t('settings.server.description')}
          </p>
        </div>
      </div>

      <div className="settings-page-shell">
        <nav className="settings-section-nav" aria-label={t('settings.nav.label')}>
          {settingsNavGroups.map((group) => (
            <div key={group.labelKey} className="settings-section-nav-group">
              <p className="settings-section-nav-label">{t(group.labelKey)}</p>
              {group.items.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  className={activeSection === item.id ? 'active' : ''}
                  aria-current={activeSection === item.id ? 'true' : undefined}
                  onClick={() => scrollToSection(item.id, { updateHash: true })}
                >
                  {t(item.labelKey)}
                </button>
              ))}
            </div>
          ))}
        </nav>

        <div className="settings-page-main" ref={sectionsRef}>
          <div className="settings-section-stack">
          <div
            id="settings-connection"
            data-settings-section="settings-connection"
            className="panel form-panel"
          >
            <h3>{t('settings.server.connectionTitle')}</h3>
            <p className="muted">
              {t('settings.server.connectionHint')}
            </p>

            <div className="settings-field-group">
              <label>
                {t('settings.server.serverUrl')}
                <input
                  value={inputUrl}
                  onChange={e => setInputUrl(e.target.value)}
                  placeholder={t('settings.server.serverUrlPlaceholder')}
                />
                <small className="muted">{t('settings.server.serverUrlDefault')}</small>
              </label>

              <label>
                {t('settings.server.secretKey')}
                <input
                  type="password"
                  value={inputSecret}
                  onChange={e => setInputSecret(e.target.value)}
                  placeholder={t('settings.server.secretPlaceholder')}
                />
              </label>

              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.75rem', marginTop: '0.25rem' }}>
                <label>
                  {t('settings.server.requestTimeout')}
                  <input
                    type="number"
                    min={0}
                    max={300}
                    value={requestTimeoutSecs}
                    onChange={e => setRequestTimeoutSecs(Math.max(0, parseInt(e.target.value, 10) || 0))}
                    placeholder={t('settings.server.requestTimeoutPlaceholder')}
                  />
                  <small className="muted">{t('settings.server.requestTimeoutHint')}</small>
                </label>
                <label>
                  {t('settings.server.historyTimeout')}
                  <input
                    type="number"
                    min={0}
                    max={600}
                    value={historyTimeoutSecs}
                    onChange={e => setHistoryTimeoutSecs(Math.max(0, parseInt(e.target.value, 10) || 0))}
                    placeholder={t('settings.server.historyTimeoutPlaceholder')}
                  />
                  <small className="muted">{t('settings.server.historyTimeoutHint')}</small>
                </label>
              </div>

              {savedSuccess && <div className="toast-inline">{t('settings.server.saved')}</div>}

              <div className="settings-actions-row">
                <button type="button" className="btn-primary" onClick={handleSave}>
                  {t('settings.server.save')}
                </button>
                <button
                  type="button"
                  className="secondary"
                  disabled={testing}
                  onClick={() => void handleTestConnection()}
                >
                  {testing ? t('settings.server.testing') : t('settings.server.test')}
                </button>
              </div>

              {testResult && (
                <div className={`connection-test-result ${testResult.success ? 'success' : 'failed'}`}>
                  {testResult.success ? '✓ ' : '✕ '} {testResult.success
                    ? t('settings.server.testSuccess', { latency: pingLatency ?? 0 })
                    : testResult.error ?? t('settings.server.testFailed')}
                </div>
              )}
            </div>
          </div>

          <div
            id="settings-roots"
            data-settings-section="settings-roots"
            className="panel"
          >
            <h3>{t('settings.server.rootsTitle')}</h3>
            <p className="muted">
              {t('settings.server.rootsHint')}
            </p>
            <ProjectRootsEditor
              roots={projectRoots.roots}
              loading={projectRoots.loading}
              error={projectRoots.error}
              clearError={projectRoots.clearError}
              onAdd={projectRoots.addRoot}
              onRemove={projectRoots.removeRoot}
            />
          </div>

          <div
            id="settings-appearance"
            data-settings-section="settings-appearance"
            className="panel"
          >
            <h3>{t('settings.server.appearance')}</h3>
            <p className="muted text-sm">
              {t('settings.server.appearanceHint')}
            </p>
            <div className="theme-options-grid">
              <button
                type="button"
                className={`theme-option-card ${themePreference === 'system' ? 'active' : ''}`}
                onClick={() => setThemePreference('system')}
              >
                <Laptop size={20} className="theme-option-icon" />
                <div className="theme-option-text">
                  <strong>{t('settings.server.system')}</strong>
                  <span className="muted text-xs">{t('settings.server.autoTheme', { theme: resolvedTheme === 'light' ? t('settings.server.themeLight') : t('settings.server.themeDark') })}</span>
                </div>
              </button>
              <button
                type="button"
                className={`theme-option-card ${themePreference === 'light' ? 'active' : ''}`}
                onClick={() => setThemePreference('light')}
              >
                <Sun size={20} className="theme-option-icon" />
                <div className="theme-option-text">
                  <strong>{t('settings.server.light')}</strong>
                  <span className="muted text-xs">{t('settings.server.daylight')}</span>
                </div>
              </button>
              <button
                type="button"
                className={`theme-option-card ${themePreference === 'dark' ? 'active' : ''}`}
                onClick={() => setThemePreference('dark')}
              >
                <Moon size={20} className="theme-option-icon" />
                <div className="theme-option-text">
                  <strong>{t('settings.server.dark')}</strong>
                  <span className="muted text-xs">{t('settings.server.obsidian')}</span>
                </div>
              </button>
            </div>
          </div>
          <div
            id="settings-diagnostics"
            data-settings-section="settings-diagnostics"
            className="panel"
          >
            <h3>{t('settings.server.diagnostics')}</h3>
            <div className="diagnostics-grid">
              <div className="diagnostic-item">
                <span className="muted text-sm">{t('settings.server.health')}</span>
                <div className="diagnostic-value">
                  <span className={`status-dot ${isConnected ? 'online' : 'offline'}`} />
                  <strong>{isConnected ? t('settings.server.connected') : t('settings.server.disconnected')}</strong>
                </div>
              </div>

              <div className="diagnostic-item">
                <span className="muted text-sm">{t('settings.server.latencyLabel')}</span>
                <div className="diagnostic-value">
                  <strong>{pingLatency !== null ? t('settings.server.latency', { latency: pingLatency }) : isConnected ? t('settings.server.active') : '—'}</strong>
                </div>
              </div>

              <div className="diagnostic-item">
                <span className="muted text-sm">{t('settings.server.projects')}</span>
                <div className="diagnostic-value">
                  <strong>{totalProjects}</strong>
                </div>
              </div>

              <div className="diagnostic-item">
                <span className="muted text-sm">{t('settings.server.sessions')}</span>
                <div className="diagnostic-value">
                  <strong>{activeSessionsCount}</strong>
                </div>
              </div>
            </div>
          </div>

          <div
            id="settings-about"
            data-settings-section="settings-about"
            className="panel"
          >
            <h3>{t('settings.server.about')}</h3>
            <div className="about-details">
              <p className="muted text-sm">
                {t('settings.server.aboutDescription')}
              </p>
              <div className="tags">
                <span>{t('settings.server.uiVersion')}</span>
                <span>{t('settings.server.acpVersion')}</span>
                <span>{t('settings.server.stack')}</span>
              </div>
            </div>
          </div>
          </div>

          <NetworkStatusPanel api={api} isConnected={isConnected} />
          <MemoryMonitorPanel api={api} isConnected={isConnected} />
          <OpenDuckConfigPanel api={api} isConnected={isConnected} />
        </div>
      </div>
    </div>
  )
}

