import { useTranslation } from 'react-i18next'
import { useMemo, useState } from 'react'
import type { CostQualityReceipt } from '@aaif/goose-hub-core'
import { formatNumber } from '../i18n/format.ts'
import { CheckCircle2, XCircle, Clock, FileCode2, GitCommitHorizontal, TestTube2, DollarSign, PiggyBank, Copy, Check } from 'lucide-react'

interface ReceiptDashboardProps {
  receipt: CostQualityReceipt
}

const ROLE_ICONS: Record<string, string> = {
  scheduler: '🗂️',
  design: '📐',
  coding: '⌨️',
  review: '🔍',
  other: '❔',
}

export function ReceiptDashboard({ receipt }: ReceiptDashboardProps) {
  const { t } = useTranslation()
  const [copied, setCopied] = useState(false)

  const savingsPct = useMemo(() => {
    if (!receipt.savingsRatio) return null
    return receipt.savingsRatio * 100
  }, [receipt.savingsRatio])

  const copyMarkdown = async () => {
    const lines = [
      `## 🧾 Task Settlement Receipt`,
      ``,
      `- **Status**: ${receipt.status}`,
      `- **Duration**: ${formatNumber(receipt.durationMs / 1000, { minimumFractionDigits: 1, maximumFractionDigits: 1 })}s`,
      `- **Files modified**: ${receipt.filesModified.length}`,
      `- **Commits**: ${receipt.commitCount}`,
      receipt.testPassRate != null
        ? `- **Tests**: ${Math.round(receipt.testPassRate * 100)}% pass`
        : `- **Tests**: not run`,
      ``,
    ]
    if (receipt.totalCost != null) {
      lines.push(`**Total cost**: $${receipt.totalCost.toFixed(2)}`)
    }
    if (receipt.singleFlagshipCost != null) {
      lines.push(`**Single-flagship estimate**: $${receipt.singleFlagshipCost.toFixed(2)}`)
    }
    if (receipt.savings != null) {
      lines.push(`**Saved**: $${receipt.savings.toFixed(2)}${savingsPct != null ? ` (${Math.round(savingsPct)}%)` : ''}`)
    }
    const md = lines.join('\n')
    await navigator.clipboard.writeText(md)
    setCopied(true)
    setTimeout(() => setCopied(false), 1500)
  }

  return (
    <div className="receipt-dashboard">
      <div className="receipt-header">
        <div className="receipt-title-row">
          <span className="receipt-emoji">🧾</span>
          <h3>{t('receipt.title')}</h3>
          <button
            type="button"
            className="receipt-copy-btn"
            onClick={copyMarkdown}
            title={t('receipt.copyMarkdown')}
          >
            {copied ? <Check size={14} /> : <Copy size={14} />}
            {copied ? t('receipt.copied') : t('receipt.copyMarkdown')}
          </button>
        </div>
        <div className="receipt-status-row">
          {receipt.status === 'Success' ? (
            <span className="receipt-status ok"><CheckCircle2 size={14} /> {receipt.status}</span>
          ) : (
            <span className="receipt-status fail"><XCircle size={14} /> {receipt.status}</span>
          )}
        </div>
      </div>

      <div className="receipt-stats-grid">
        <div className="receipt-stat">
          <Clock size={16} />
          <span className="receipt-stat-value">
            {formatNumber(receipt.durationMs / 1000, { minimumFractionDigits: 1, maximumFractionDigits: 1 })}s
          </span>
          <span className="receipt-stat-label">{t('receipt.duration')}</span>
        </div>
        <div className="receipt-stat">
          <FileCode2 size={16} />
          <span className="receipt-stat-value">{receipt.filesModified.length}</span>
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

      {receipt.totalCost != null && (
        <>
          <div className="receipt-cost-summary">
            <div className="receipt-cost-total">
              <DollarSign size={18} />
              <span className="receipt-cost-total-value">${receipt.totalCost.toFixed(2)}</span>
              <span className="receipt-cost-total-label">{t('receipt.totalCost')}</span>
            </div>
            {receipt.singleFlagshipCost != null && (
              <div className="receipt-cost-vs">
                <span className="receipt-cost-vs-label">{t('receipt.singleFlagship')}</span>
                <span className="receipt-cost-vs-value">${receipt.singleFlagshipCost.toFixed(2)}</span>
              </div>
            )}
            {receipt.savings != null && (
              <div className="receipt-savings">
                <PiggyBank size={18} />
                <span className="receipt-savings-value">
                  {t('receipt.saved', { amount: `$${receipt.savings.toFixed(2)}` })}
                  {savingsPct != null && ` (${Math.round(savingsPct)}%)`}
                </span>
              </div>
            )}
          </div>

          <div className="receipt-roles">
            <h4>{t('receipt.roleCosts')}</h4>
            <div className="receipt-role-grid">
              {Object.entries(receipt.roleCosts).map(([role, cost]) => (
                <div key={role} className={`receipt-role role-${role}`}>
                  <span className="receipt-role-icon">{ROLE_ICONS[role] ?? '❔'}</span>
                  <span className="receipt-role-name">{t(`receipt.role.${role}`)}</span>
                  <span className="receipt-role-cost">${cost.toFixed(2)}</span>
                </div>
              ))}
            </div>
          </div>
        </>
      )}

      {Object.keys(receipt.modelCosts).length > 0 && (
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
