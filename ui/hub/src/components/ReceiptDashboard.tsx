import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { CostQualityReceipt } from '@aaif/goose-hub-core'
import {
  CheckCircle2,
  XCircle,
  Clock,
  FileCode2,
  GitCommitHorizontal,
  TestTube2,
  Copy,
  Check,
  Download,
} from 'lucide-react'
import {
  exportReceiptCard,
  formatReceiptDuration,
  receiptFileCount,
  receiptRoleRows,
  economyHeadline,
  formatTokenCount,
  modelUsageLabel,
  renderReceiptMarkdown,
  savingsHeadline,
} from '../receiptCard.ts'

interface ReceiptDashboardProps {
  receipt: CostQualityReceipt
}

interface ReceiptBannerProps {
  receipt: CostQualityReceipt
  onOpen: () => void
}

const ROLE_ICONS: Record<string, string> = {
  scheduler: '🗂️',
  design: '📐',
  coding: '⌨️',
  review: '🔍',
  other: '❔',
}

export function ReceiptBanner({ receipt, onOpen }: ReceiptBannerProps) {
  const { t } = useTranslation()
  const headline = savingsHeadline(receipt)
  const economy = economyHeadline(receipt)
  return (
    <button type="button" className="receipt-banner" onClick={onOpen}>
      <span className="receipt-banner-mark">🧾</span>
      <span className="receipt-banner-copy">
        <span className="receipt-banner-kicker">{t('receipt.title')}</span>
        <span className="receipt-banner-headline">
          {headline ?? (receipt.totalCost != null ? `$${receipt.totalCost.toFixed(2)}` : t('receipt.costUnavailable'))}
        </span>
        {economy && <span className="receipt-banner-economy">{economy}</span>}
      </span>
      <span className="receipt-banner-open">{t('receipt.openReceipt')}</span>
    </button>
  )
}

export function ReceiptDashboard({ receipt }: ReceiptDashboardProps) {
  const { t } = useTranslation()
  const [copied, setCopied] = useState(false)
  const [exportState, setExportState] = useState<'idle' | 'copied' | 'downloaded' | 'failed'>('idle')
  const headline = savingsHeadline(receipt)
  const economy = economyHeadline(receipt)
  const roles = receiptRoleRows(receipt.roleCosts)
  const modelUsage = receipt.modelUsage ?? []
  const fileCount = receiptFileCount(receipt)

  const copyMarkdown = async () => {
    await navigator.clipboard.writeText(renderReceiptMarkdown(receipt))
    setCopied(true)
    setTimeout(() => setCopied(false), 1500)
  }

  const exportCard = async () => {
    try {
      const result = await exportReceiptCard(receipt)
      setExportState(result)
    } catch {
      setExportState('failed')
    }
    setTimeout(() => setExportState('idle'), 1800)
  }

  const exportLabel =
    exportState === 'copied'
      ? t('receipt.cardCopied')
      : exportState === 'downloaded'
        ? t('receipt.cardDownloaded')
        : exportState === 'failed'
          ? t('receipt.cardFailed')
          : t('receipt.exportCard')

  return (
    <div className="receipt-dashboard">
      <div className="receipt-header">
        <div className="receipt-title-row">
          <span className="receipt-emoji">🧾</span>
          <h3>{t('receipt.title')}</h3>
          <div className="receipt-actions">
            <button
              type="button"
              className="receipt-copy-btn"
              onClick={copyMarkdown}
              title={t('receipt.copyMarkdown')}
            >
              {copied ? <Check size={14} /> : <Copy size={14} />}
              {copied ? t('receipt.copied') : t('receipt.copyMarkdown')}
            </button>
            <button
              type="button"
              className="receipt-copy-btn"
              onClick={() => void exportCard()}
              title={t('receipt.exportCard')}
            >
              {exportState === 'copied' || exportState === 'downloaded' ? <Check size={14} /> : <Download size={14} />}
              {exportLabel}
            </button>
          </div>
        </div>
        <div className="receipt-status-row">
          {receipt.status === 'Success' ? (
            <span className="receipt-status ok"><CheckCircle2 size={14} /> {receipt.status}</span>
          ) : (
            <span className="receipt-status fail"><XCircle size={14} /> {receipt.status}</span>
          )}
          {receipt.flagshipModel && (
            <span className="receipt-baseline-note">
              {t('receipt.baseline', { model: receipt.flagshipModel })}
            </span>
          )}
        </div>
      </div>

      {economy && <p className="receipt-headline">{economy}</p>}
      {headline && <p className="receipt-headline">{headline}</p>}

      <div className="receipt-stats-grid">
        <div className="receipt-stat">
          <Clock size={16} />
          <span className="receipt-stat-value">{formatReceiptDuration(receipt.durationMs)}</span>
          <span className="receipt-stat-label">{t('receipt.duration')}</span>
        </div>
        <div className="receipt-stat">
          <FileCode2 size={16} />
          <span className="receipt-stat-value">{fileCount}</span>
          <span className="receipt-stat-label">{t('receipt.filesModified')}</span>
        </div>
        <div className="receipt-stat">
          <GitCommitHorizontal size={16} />
          <span className="receipt-stat-value">{receipt.commitCount}</span>
          <span className="receipt-stat-label">{t('receipt.commits')}</span>
        </div>
        <div className="receipt-stat">
          <TestTube2 size={16} />
          <span className="receipt-stat-value">
            {receipt.testPassRate != null ? `${Math.round(receipt.testPassRate * 100)}%` : '—'}
          </span>
          <span className="receipt-stat-label">{t('receipt.testPassRate')}</span>
        </div>
      </div>

      {roles.length > 0 && (
        <div className="receipt-roles">
          <h4>{t('receipt.roleCosts')}</h4>
          <div className="receipt-role-grid">
            {roles.map((role) => (
              <div key={role.role} className={`receipt-role role-${role.role}`}>
                <span className="receipt-role-icon">{ROLE_ICONS[role.role] ?? '❔'}</span>
                <span className="receipt-role-name">{t(`receipt.role.${role.role}`, { defaultValue: role.label })}</span>
                <span className="receipt-role-cost">${role.cost.toFixed(2)}</span>
              </div>
            ))}
          </div>
        </div>
      )}

      {modelUsage.length > 0 ? (
        <div className="receipt-models">
          <h4>{t('receipt.modelUsage')}</h4>
          <div className="receipt-model-list">
            {modelUsage.map((line) => (
              <div key={`${line.source ?? 'provider'}:${modelUsageLabel(line)}`} className="receipt-model-row">
                <div>
                  <code>{modelUsageLabel(line)}</code>
                  <div className="receipt-model-tokens">
                    {formatTokenCount(line.inputTokens)} in / {formatTokenCount(line.outputTokens)} out
                    {line.source === 'tui' ? ' · tui' : ''}
                    {line.adaptiveTier === 'economy' ? ' · economy' : ''}
                  </div>
                </div>
                <span>{line.cost == null ? t('receipt.costUnavailable') : `$${line.cost.toFixed(2)}`}</span>
              </div>
            ))}
          </div>
        </div>
      ) : Object.keys(receipt.modelCosts).length > 0 && (
        <div className="receipt-models">
          <h4>{t('receipt.modelCosts')}</h4>
          <div className="receipt-model-list">
            {Object.entries(receipt.modelCosts).map(([model, cost]) => (
              <div key={model} className="receipt-model-row">
                <code>{model}</code>
                <span>${cost.toFixed(2)}</span>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  )
}
