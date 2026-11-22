import { useEffect, useRef, useState } from 'react'
import {
  Activity,
  FolderKanban,
  Gauge,
  RefreshCw,
  Settings,
  Plus,
  Server,
  Bot,
  Sun,
  Moon,
  Terminal,
  X,
} from 'lucide-react'
import type { QuotaRouterStatus } from '@aaif/goose-hub-core'
import { useTranslation } from 'react-i18next'
import { useTheme } from '../contexts/ThemeContext'
import {
  getHeaderQuotaDetails,
  getHeaderQuotaSummary,
  shouldShowHeaderQuota,
} from '../headerQuota'
import { formatDateTime } from '../i18n/format'
import { QUOTA_ROUTER_SETTINGS_SECTION_ID } from '../settingsNav'
import type { NavPage } from '../urlNav'
import { LocaleSwitcher } from './LocaleSwitcher.tsx'

export type { NavPage }

interface HeaderProps {
  currentPage: NavPage
  onSelectPage: (page: NavPage, options?: { hash?: string | null }) => void
  isConnected: boolean
  onNewProject: () => void
  openProjectsCount: number
  runningTasksCount: number
  quotaRouterStatus?: QuotaRouterStatus | null
  onRefreshQuotaRouterStatus?: () => Promise<void>
}

export function Header({
  currentPage,
  onSelectPage,
  isConnected,
  onNewProject,
  openProjectsCount,
  runningTasksCount,
  quotaRouterStatus,
  onRefreshQuotaRouterStatus,
}: HeaderProps) {
  const { t } = useTranslation()
  const { resolvedTheme, themePreference, toggleTheme } = useTheme()
  const [quotaPopoverOpen, setQuotaPopoverOpen] = useState(false)
  const [quotaRefreshing, setQuotaRefreshing] = useState(false)
  const [quotaRefreshError, setQuotaRefreshError] = useState<string | null>(null)
  const quotaPopoverRef = useRef<HTMLDivElement | null>(null)

  const quotaSummary = shouldShowHeaderQuota(quotaRouterStatus, isConnected)
    ? getHeaderQuotaSummary(quotaRouterStatus)
    : null
  const quotaDetails = shouldShowHeaderQuota(quotaRouterStatus, isConnected)
    ? getHeaderQuotaDetails(quotaRouterStatus)
    : null

  useEffect(() => {
    if (!quotaDetails) {
      setQuotaPopoverOpen(false)
    }
  }, [quotaDetails !== null])

  useEffect(() => {
    if (!quotaPopoverOpen) return
    const handlePointerDown = (event: MouseEvent) => {
      if (
        quotaPopoverRef.current &&
        !quotaPopoverRef.current.contains(event.target as Node)
      ) {
        setQuotaPopoverOpen(false)
      }
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setQuotaPopoverOpen(false)
      }
    }
    document.addEventListener('mousedown', handlePointerDown)
    document.addEventListener('keydown', handleKeyDown)
    return () => {
      document.removeEventListener('mousedown', handlePointerDown)
      document.removeEventListener('keydown', handleKeyDown)
    }
  }, [quotaPopoverOpen])

  const handleRefreshQuota = async () => {
    if (!onRefreshQuotaRouterStatus || quotaRefreshing) return
    setQuotaRefreshing(true)
    setQuotaRefreshError(null)
    try {
      await onRefreshQuotaRouterStatus()
    } catch (cause) {
      setQuotaRefreshError(
        cause instanceof Error ? cause.message : t('header.quotaDetails.refreshFailed'),
      )
    } finally {
      setQuotaRefreshing(false)
    }
  }
  const quotaValueText = quotaSummary
    ? quotaSummary.remainingPercent !== null
      ? `${quotaSummary.remainingPercent}%`
      : '--'
    : ''
  const quotaTooltip =
    quotaSummary && quotaRouterStatus
      ? [
          t('header.quotaTooltip', {
            mode: quotaRouterStatus.mode,
            primary: quotaSummary.primaryId,
            remaining:
              quotaSummary.remainingPercent !== null
                ? `${quotaSummary.remainingPercent}%`
                : t('header.quotaNoSnapshot'),
            pressure: quotaSummary.pressurePercent,
            pWeight: quotaSummary.primaryWeightPercent,
            sWeight: quotaSummary.secondaryWeightPercent,
            secondary: quotaSummary.secondaryId,
            rpm: quotaSummary.secondaryRpm.currentRpm,
            rpmLimit: quotaSummary.secondaryRpm.rpmLimit,
          }),
          quotaSummary.stale ? `(${t('header.quotaTooltipStale')})` : '',
          quotaSummary.windows.length > 0
            ? t('header.quotaTooltipWindows', {
                windows: quotaSummary.windows
                  .map((w) => `${w.name}: ${w.usedPercent}%`)
                  .join(', '),
              })
            : '',
        ]
          .filter(Boolean)
          .join(' · ')
      : ''

  return (
    <header className="app-header">
      <div className="brand-section">
        <div className="brand-logo-area" onClick={() => onSelectPage('projects')} role="button" tabIndex={0}>
          <div className="brand-badge-wrapper">
            <Bot className="brand-icon" size={24} />
          </div>
          <div>
            <div className="eyebrow-row">
              <span className="eyebrow">{t('app.shell.tagline')}</span>
            </div>
            <h1 className="brand-title">{t('app.shell.brand')}</h1>
          </div>
        </div>

        <nav className="main-nav">
          <button
            type="button"
            className={`nav-link ${currentPage === 'projects' ? 'active' : ''}`}
            onClick={() => onSelectPage('projects')}
          >
            <FolderKanban size={16} />
            <span>{t('header.projects')}</span>
            {openProjectsCount > 0 && <span className="nav-counter">{openProjectsCount}</span>}
          </button>
          <button
            type="button"
            className={`nav-link ${currentPage === 'running' ? 'active' : ''}`}
            onClick={() => onSelectPage('running')}
          >
            <Activity size={16} />
            <span>{t('header.running')}</span>
            {runningTasksCount > 0 && (
              <span className="nav-counter">{runningTasksCount}</span>
            )}
          </button>
          <button
            type="button"
            className={`nav-link ${currentPage === 'tui-agents' ? 'active' : ''}`}
            onClick={() => onSelectPage('tui-agents')}
          >
            <Terminal size={16} />
            <span>{t('app.shell.tuiAgents')}</span>
          </button>
          <button
            type="button"
            className={`nav-link ${currentPage === 'settings' ? 'active' : ''}`}
            onClick={() => onSelectPage('settings')}
          >
            <Settings size={16} />
            <span>{t('header.settings')}</span>
          </button>
        </nav>
      </div>

      <div className="header-meta-actions">
        <button
          type="button"
          className="icon-btn theme-toggle-btn"
          onClick={toggleTheme}
          title={t('header.themeToggleTitle', {
            preference: themePreference,
            resolved: resolvedTheme,
            next: resolvedTheme === 'dark' ? 'light' : 'dark',
          })}
          aria-label={t('header.themeToggleLabel', { resolved: resolvedTheme })}
        >
          {resolvedTheme === 'dark' ? <Sun size={15} /> : <Moon size={15} />}
        </button>

        <LocaleSwitcher />

        {quotaSummary && quotaDetails && (
          <div className="header-quota-wrapper" ref={quotaPopoverRef}>
            <button
              type="button"
              className={`header-quota-pill ${quotaSummary.tone}`}
              title={quotaTooltip}
              aria-label={t('header.quotaLabel', {
                provider: quotaSummary.primaryId,
                value: quotaValueText,
              })}
              aria-expanded={quotaPopoverOpen}
              aria-haspopup="dialog"
              onClick={() => setQuotaPopoverOpen((prev) => !prev)}
            >
              <span className="status-dot" />
              <Gauge size={14} className="status-icon" />
              <span className="header-quota-provider">{quotaSummary.primaryId}</span>
              <span className="header-quota-value">{quotaValueText}</span>
            </button>

            {quotaPopoverOpen && (
              <div
                className="header-quota-popover"
                role="dialog"
                aria-label={t('header.quotaDetails.title')}
              >
                <div className="header-quota-popover-header">
                  <div className="header-quota-popover-title-group">
                    <span className="header-quota-popover-title">
                      {t('header.quotaDetails.title')}
                    </span>
                    <div className="header-quota-popover-badges">
                      <span className="header-quota-badge">
                        {t('header.quotaDetails.mode', { mode: quotaDetails.mode })}
                      </span>
                      <span className={`header-quota-badge ${quotaDetails.tone}`}>
                        {quotaDetails.health}
                        {quotaDetails.stale ? ` (${t('header.quotaDetails.stale')})` : ''}
                      </span>
                      {quotaDetails.planStatus && (
                        <span className="header-quota-badge">
                          {t('header.quotaDetails.planStatus', {
                            status: quotaDetails.planStatus,
                          })}
                        </span>
                      )}
                    </div>
                  </div>
                  <div className="header-quota-popover-actions">
                    {onRefreshQuotaRouterStatus && (
                      <button
                        type="button"
                        className="header-quota-icon-btn"
                        onClick={() => void handleRefreshQuota()}
                        disabled={quotaRefreshing}
                        title={
                          quotaRefreshing
                            ? t('header.quotaDetails.refreshing')
                            : t('header.quotaDetails.refresh')
                        }
                        aria-label={
                          quotaRefreshing
                            ? t('header.quotaDetails.refreshing')
                            : t('header.quotaDetails.refresh')
                        }
                      >
                        <RefreshCw
                          size={14}
                          className={quotaRefreshing ? 'header-quota-spin' : undefined}
                        />
                      </button>
                    )}
                    <button
                      type="button"
                      className="header-quota-icon-btn"
                      onClick={() => setQuotaPopoverOpen(false)}
                      title={t('header.quotaDetails.close')}
                      aria-label={t('header.quotaDetails.close')}
                    >
                      <X size={14} />
                    </button>
                  </div>
                </div>

                <div className="header-quota-metrics">
                  <div className="header-quota-metric">
                    <span className="header-quota-metric-label">
                      {t('header.quotaDetails.primary')}
                    </span>
                    <span className="header-quota-metric-value">
                      {quotaDetails.primaryId}
                      {quotaDetails.primaryConfiguredId !== quotaDetails.primaryId
                        ? ` (${quotaDetails.primaryConfiguredId})`
                        : ''}
                    </span>
                    <span className="header-quota-metric-sub" title={quotaDetails.primaryModel}>
                      {quotaDetails.primaryModel}
                    </span>
                  </div>

                  <div className="header-quota-metric">
                    <span className="header-quota-metric-label">
                      {t('header.quotaDetails.secondary')}
                    </span>
                    <span className="header-quota-metric-value">{quotaDetails.secondaryId}</span>
                    <span className="header-quota-metric-sub" title={quotaDetails.secondaryModel}>
                      {quotaDetails.secondaryModel}
                    </span>
                  </div>

                  <div className="header-quota-metric">
                    <span className="header-quota-metric-label">
                      {t('header.quotaDetails.pressure')}
                    </span>
                    <span className="header-quota-metric-value">
                      {quotaDetails.pressurePercent}%
                    </span>
                    <span className="header-quota-metric-sub">
                      {quotaDetails.remainingPercent !== null
                        ? t('header.quotaDetails.remaining', {
                            percent: quotaDetails.remainingPercent,
                          })
                        : t('header.quotaNoSnapshot')}
                    </span>
                  </div>

                  <div className="header-quota-metric">
                    <span className="header-quota-metric-label">
                      {t('header.quotaDetails.secondaryRpm')}
                    </span>
                    <span className="header-quota-metric-value">
                      {quotaDetails.secondaryRpm.currentRpm} / {quotaDetails.secondaryRpm.rpmLimit}
                    </span>
                    <span className="header-quota-metric-sub">
                      {t('header.quotaDetails.secondaryRpmThresholds', {
                        soft: quotaDetails.secondaryRpm.softRpm,
                        hard: quotaDetails.secondaryRpm.hardRpm,
                      })}
                    </span>
                  </div>
                </div>

                <div className="header-quota-section">
                  <div className="header-quota-window-top">
                    <span className="header-quota-section-title">
                      {t('header.quotaDetails.weights')}
                    </span>
                    <span className="header-quota-window-pct">
                      {quotaDetails.primaryId} {quotaDetails.primaryWeightPercent}% /{' '}
                      {quotaDetails.secondaryId} {quotaDetails.secondaryWeightPercent}%
                    </span>
                  </div>
                  <div className="header-quota-weight-bar" aria-hidden="true">
                    <div
                      className="header-quota-weight-primary"
                      style={{ width: `${quotaDetails.primaryWeightPercent}%` }}
                    />
                    <div
                      className="header-quota-weight-secondary"
                      style={{ width: `${quotaDetails.secondaryWeightPercent}%` }}
                    />
                  </div>
                </div>

                <div className="header-quota-section">
                  <span className="header-quota-section-title">
                    {t('header.quotaDetails.windows')}
                  </span>
                  {quotaDetails.windows.length > 0 ? (
                    <div className="header-quota-window-list">
                      {quotaDetails.windows.map((w) => {
                        const barTone =
                          w.usedPercent >= 95
                            ? 'exhausted'
                            : w.usedPercent >= 80
                              ? 'tight'
                              : ''
                        const resetFormatted = w.resetAt ? formatDateTime(w.resetAt) : ''
                        return (
                          <div key={w.name} className="header-quota-window-item">
                            <div className="header-quota-window-top">
                              <span className="header-quota-window-name">{w.name}</span>
                              <span className="header-quota-window-pct">
                                {t('header.quotaDetails.used', { percent: w.usedPercent })}
                              </span>
                            </div>
                            <div className="header-quota-window-bar">
                              <div
                                className={`header-quota-window-fill ${barTone}`}
                                style={{ width: `${Math.min(100, Math.max(0, w.usedPercent))}%` }}
                              />
                            </div>
                            {(w.used !== null && w.limit !== null) || resetFormatted ? (
                              <div className="header-quota-window-meta">
                                <span>
                                  {w.used !== null && w.limit !== null
                                    ? `${w.used} / ${w.limit}${w.unit ? ` ${w.unit}` : ''}`
                                    : ''}
                                </span>
                                <span>
                                  {resetFormatted
                                    ? t('header.quotaDetails.resetAt', { time: resetFormatted })
                                    : ''}
                                </span>
                              </div>
                            ) : null}
                          </div>
                        )
                      })}
                    </div>
                  ) : (
                    <div className="header-quota-reason">
                      {quotaDetails.rawSummary || t('header.quotaNoSnapshot')}
                    </div>
                  )}
                </div>

                {quotaDetails.reason && (
                  <div className="header-quota-section">
                    <span className="header-quota-section-title">
                      {t('header.quotaDetails.reason')}
                    </span>
                    <div className="header-quota-reason">{quotaDetails.reason}</div>
                  </div>
                )}

                {(quotaRefreshError || quotaDetails.refreshError) && (
                  <div className="header-quota-error">
                    {quotaRefreshError || quotaDetails.refreshError}
                  </div>
                )}

                <div className="header-quota-popover-footer">
                  <span>
                    {quotaDetails.fetchedAt
                      ? t('header.quotaDetails.fetchedAt', {
                          time: formatDateTime(quotaDetails.fetchedAt) || quotaDetails.fetchedAt,
                        })
                      : t('header.quotaNoSnapshot')}
                  </span>
                  <button
                    type="button"
                    className="header-quota-settings-btn"
                    onClick={() => {
                      setQuotaPopoverOpen(false)
                      onSelectPage('settings', { hash: QUOTA_ROUTER_SETTINGS_SECTION_ID })
                    }}
                  >
                    <Settings size={13} />
                    <span>{t('header.quotaDetails.openSettings')}</span>
                  </button>
                </div>
              </div>
            )}
          </div>
        )}

        <div
          className={`server-status-pill ${isConnected ? 'online' : 'offline'}`}
          title={isConnected ? t('header.connectedTitle') : t('header.disconnectedTitle')}
          onClick={() => onSelectPage('settings')}
          role="button"
          tabIndex={0}
        >
          <span className="status-dot" />
          <Server size={14} className="status-icon" />
          <span className="status-text">{isConnected ? t('app.shell.serverConnected') : t('app.shell.serverOffline')}</span>
        </div>

        <button type="button" className="btn-primary new-project-btn" onClick={onNewProject}>
          <Plus size={16} />
          <span>{t('app.shell.newProject')}</span>
        </button>
      </div>
    </header>
  )
}

