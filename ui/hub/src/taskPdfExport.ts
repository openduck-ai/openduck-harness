import type { HarnessRunResponse } from '@aaif/goose-hub-core'
import {
  extractFinalAnswer,
  calculateTrajectoryMetrics,
  extractCompletedSubtasks,
  type CompletedSubtaskInfo,
} from './taskTrajectory.ts'
import { i18nInstance, translate } from './i18n/index.ts'
import { normalizeLocale } from './i18n/locales.ts'
import { formatDateTime, formatExportDuration, formatNumber } from './i18n/format.ts'
import { economyHeadline, formatModelUsageLine, receiptFileCount, savingsHeadline } from './receiptCard.ts'
import type { ModelUsageLine } from './receiptCard.ts'

export interface TaskPdfReceipt {
  status: string
  durationMs: number
  filesModified: string[]
  filesChanged?: number | null
  commitCount: number
  testPassRate?: number | null
  testSummary?: string | null
  totalCost?: number | null
  roleCosts: Record<string, number>
  singleFlagshipCost?: number | null
  savings?: number | null
  savingsRatio?: number | null
  modelCosts: Record<string, number>
  modelUsage?: ModelUsageLine[] | null
  economyCost?: number | null
  economyRegularCost?: number | null
  economySavingsRatio?: number | null
  economyBaselineModel?: string | null
}

export interface TaskPdfData {
  taskId: string
  taskName: string
  projectSlug: string
  status: string
  policyName: string
  startedAt?: string | null
  completedAt?: string | null
  durationMs: number
  durationFormatted: string
  totalSteps: number
  toolCallsCount: number
  totalTokens: number
  inputTokens: number
  outputTokens: number
  finalAnswer: string | null
  subtasks: CompletedSubtaskInfo[]
  error?: string | null
  receipt?: TaskPdfReceipt | null
  exportDate: string
}

export interface ExportPdfOptions {
  taskName?: string
  projectSlug?: string
  method?: 'print' | 'download' | 'preview'
}

/**
 * Formats a millisecond duration into a clean, human-readable string.
 */
export function formatDuration(ms: number): string {
  return formatExportDuration(ms)
}

/**
 * Escapes HTML characters to prevent XSS.
 */
export function escapeHtml(str: unknown): string {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;')
}

/**
 * Converts inline Markdown syntax (bold, italic, code, links) to safe HTML.
 */
export function formatInlineMarkdown(text: string): string {
  let s = escapeHtml(text)
  // Inline code: `code`
  s = s.replace(/`([^`]+)`/g, '<code>$1</code>')
  // Bold: **text** or __text__
  s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
  s = s.replace(/__([^_]+)__/g, '<strong>$1</strong>')
  // Italic: *text* or _text_
  s = s.replace(/\*([^*]+)\*/g, '<em>$1</em>')
  s = s.replace(/_([^_]+)_/g, '<em>$1</em>')
  // Links: [label](url)
  s = s.replace(/\[([^\]]+)\]\(([^)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>')
  return s
}

/**
 * Lightweight, robust Markdown to HTML converter for report rendering.
 */
export function markdownToHtml(md: string): string {
  if (!md || !md.trim()) return ''
  const lines = md.split(/\r?\n/)
  const out: string[] = []
  let inCodeBlock = false
  let codeBuffer: string[] = []
  let inList: 'ul' | 'ol' | null = null
  let inTable = false

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i]
    const trimmed = rawLine.trim()

    // 1. Fenced Code Block toggle
    if (trimmed.startsWith('```')) {
      if (inCodeBlock) {
        out.push(`<pre><code>${escapeHtml(codeBuffer.join('\n'))}</code></pre>`)
        codeBuffer = []
        inCodeBlock = false
      } else {
        if (inList) {
          out.push(inList === 'ul' ? '</ul>' : '</ol>')
          inList = null
        }
        if (inTable) {
          out.push('</tbody></table>')
          inTable = false
        }
        inCodeBlock = true
      }
      continue
    }

    if (inCodeBlock) {
      codeBuffer.push(rawLine)
      continue
    }

    // 2. Table rows: | Col 1 | Col 2 |
    if (trimmed.startsWith('|') && trimmed.endsWith('|')) {
      const isDelimiter = /^\|(\s*[-:]+[-| :]*)\|$/.test(trimmed)
      if (isDelimiter) {
        continue
      }
      const cells = trimmed
        .slice(1, -1)
        .split('|')
        .map(c => c.trim())

      if (!inTable) {
        if (inList) {
          out.push(inList === 'ul' ? '</ul>' : '</ol>')
          inList = null
        }
        inTable = true
        out.push('<table class="pdf-table"><thead><tr>')
        out.push(cells.map(c => `<th>${formatInlineMarkdown(c)}</th>`).join(''))
        out.push('</tr></thead><tbody>')
      } else {
        out.push('<tr>')
        out.push(cells.map(c => `<td>${formatInlineMarkdown(c)}</td>`).join(''))
        out.push('</tr>')
      }
      continue
    } else if (inTable) {
      out.push('</tbody></table>')
      inTable = false
    }

    // 3. Horizontal rules
    if (/^(\*{3,}|-{3,}|_{3,})$/.test(trimmed)) {
      if (inList) {
        out.push(inList === 'ul' ? '</ul>' : '</ol>')
        inList = null
      }
      out.push('<hr class="pdf-divider" />')
      continue
    }

    // 4. Headings: #, ##, ###, ####
    const headingMatch = trimmed.match(/^(#{1,6})\s+(.*)$/)
    if (headingMatch) {
      if (inList) {
        out.push(inList === 'ul' ? '</ul>' : '</ol>')
        inList = null
      }
      const level = headingMatch[1].length
      out.push(`<h${level}>${formatInlineMarkdown(headingMatch[2])}</h${level}>`)
      continue
    }

    // 5. Blockquotes: > quote
    const quoteMatch = trimmed.match(/^>\s?(.*)$/)
    if (quoteMatch) {
      if (inList) {
        out.push(inList === 'ul' ? '</ul>' : '</ol>')
        inList = null
      }
      out.push(`<blockquote>${formatInlineMarkdown(quoteMatch[1])}</blockquote>`)
      continue
    }

    // 6. Unordered lists: - item, * item
    const ulMatch = trimmed.match(/^[-*+]\s+(.*)$/)
    if (ulMatch) {
      if (inList !== 'ul') {
        if (inList === 'ol') out.push('</ol>')
        out.push('<ul>')
        inList = 'ul'
      }
      out.push(`<li>${formatInlineMarkdown(ulMatch[1])}</li>`)
      continue
    }

    // 7. Ordered lists: 1. item
    const olMatch = trimmed.match(/^\d+\.\s+(.*)$/)
    if (olMatch) {
      if (inList !== 'ol') {
        if (inList === 'ul') out.push('</ul>')
        out.push('<ol>')
        inList = 'ol'
      }
      out.push(`<li>${formatInlineMarkdown(olMatch[1])}</li>`)
      continue
    }

    // If we were in a list and this is not a list item
    if (inList) {
      out.push(inList === 'ul' ? '</ul>' : '</ol>')
      inList = null
    }

    // 8. Blank line
    if (!trimmed) {
      continue
    }

    // 9. Regular Paragraph
    out.push(`<p>${formatInlineMarkdown(trimmed)}</p>`)
  }

  if (inCodeBlock) {
    out.push(`<pre><code>${escapeHtml(codeBuffer.join('\n'))}</code></pre>`)
  }
  if (inList) {
    out.push(inList === 'ul' ? '</ul>' : '</ol>')
  }
  if (inTable) {
    out.push('</tbody></table>')
  }

  return out.join('\n')
}

/**
 * Extracts normalized task basic info and conclusions into a structured data object.
 */
export function buildTaskPdfData(
  run: HarnessRunResponse,
  options?: ExportPdfOptions,
): TaskPdfData {
  const steps = run.trajectory?.steps || []
  const metrics = calculateTrajectoryMetrics(run)
  const finalAnswer = extractFinalAnswer(run)
  const subtasks = extractCompletedSubtasks(run)

  const taskId = run.taskId || 'unknown-task'
  const taskName =
    options?.taskName ||
    (typeof (run.trajectory as unknown as Record<string, unknown>)?.taskName === 'string'
      ? String((run.trajectory as unknown as Record<string, unknown>).taskName)
      : taskId)
  const projectSlug = options?.projectSlug || run.projectSlug || 'default'
  const status = String(run.status || 'unknown').toUpperCase()
  const policyName = run.trajectory?.policyName || 'agent'
  const durationMs = run.durationMs || metrics.durationMs || 0
  const durationFormatted = formatDuration(durationMs)
  const totalSteps = metrics.totalSteps || run.stepCount || steps.length
  const toolCallsCount = metrics.toolCallsCount || run.toolCallsCount || 0

  const totalTokens = metrics.totalTokens || 0
  const inputTokens = metrics.inputTokens || 0
  const outputTokens = metrics.outputTokens || 0

  const startedAt = run.trajectory?.startedAt || null
  const completedAt = run.trajectory?.completedAt || null

  let error: string | null = null
  if (typeof (run as unknown as Record<string, unknown>).error === 'string') {
    error = String((run as unknown as Record<string, unknown>).error)
  }

  return {
    taskId,
    taskName,
    projectSlug,
    status,
    policyName,
    startedAt,
    completedAt,
    durationMs,
    durationFormatted,
    totalSteps,
    toolCallsCount,
    totalTokens,
    inputTokens,
    outputTokens,
    finalAnswer,
    subtasks,
    error,
    receipt: run.receipt ?? null,
    exportDate: formatDateTime(new Date()),
  }
}

/**
 * Renders the cost & quality receipt as a self-contained PDF section. The block
 * is the shareable artifact for a run: totals, per-role spend, and the savings
 * against a single-flagship baseline.
 */
function buildReceiptSection(data: TaskPdfData): string {
  const receipt = data.receipt
  if (!receipt) return ''

  const pct =
    receipt.savingsRatio != null ? Math.round(receipt.savingsRatio * 100) : null
  const headline = savingsHeadline(receipt)
  const economyLine = economyHeadline(receipt)
  const modelLines = (receipt.modelUsage ?? [])
    .map((line) => `<div class="receipt-model-line">${escapeHtml(formatModelUsageLine(line))}</div>`)
    .join('')
  const fileCount = receiptFileCount(receipt)

  const stats: string[] = []
  stats.push(`
    <div class="receipt-stat">
      <div class="receipt-stat-value">${escapeHtml(formatDuration(receipt.durationMs))}</div>
      <div class="receipt-stat-label">${translate('receipt.duration')}</div>
    </div>`)
  stats.push(`
    <div class="receipt-stat">
      <div class="receipt-stat-value">${fileCount}</div>
      <div class="receipt-stat-label">${translate('receipt.filesModified')}</div>
    </div>`)
  stats.push(`
    <div class="receipt-stat">
      <div class="receipt-stat-value">${receipt.commitCount}</div>
      <div class="receipt-stat-label">${translate('receipt.commits')}</div>
    </div>`)
  stats.push(`
    <div class="receipt-stat">
      <div class="receipt-stat-value">${
        receipt.testPassRate != null ? `${Math.round(receipt.testPassRate * 100)}%` : '—'
      }</div>
      <div class="receipt-stat-label">${translate('receipt.testPassRate')}</div>
    </div>`)

  const roleRows = Object.entries(receipt.roleCosts)
    .map(([role, cost]) => {
      const key = `receipt.role.${role}`
      const label = translate(key)
      return `<span class="receipt-role">${escapeHtml(label === key ? role : label)} <strong>$${cost.toFixed(2)}</strong></span>`
    })
    .join('')

  const hero =
    receipt.totalCost != null
      ? `
    <div class="receipt-hero">
      <span class="receipt-total">$${receipt.totalCost.toFixed(2)}</span>
      <span>${escapeHtml(translate('receipt.totalCost'))}</span>
      ${
        receipt.singleFlagshipCost != null
          ? `<span class="receipt-baseline">$${receipt.singleFlagshipCost.toFixed(2)}</span>`
          : ''
      }
      ${
        pct != null
          ? `<span class="receipt-saved">${escapeHtml(translate('receipt.savedPercent', { percent: pct }))}</span>`
          : ''
      }
    </div>
    ${economyLine ? `<p class="receipt-headline">${escapeHtml(economyLine)}</p>` : ''}
    ${headline ? `<p class="receipt-headline">${escapeHtml(headline)}</p>` : ''}`
      : ''

  return `
  <div class="section-title">
    <span>🧾 ${escapeHtml(translate('receipt.title'))}</span>
  </div>
  <div class="receipt-card">
    ${hero}
    <div class="receipt-grid">${stats.join('')}</div>
    ${roleRows ? `<div class="receipt-roles">${roleRows}</div>` : ''}
    ${modelLines ? `<div class="receipt-models">${modelLines}</div>` : ''}
  </div>
`
}

/**
 * Generates a standalone HTML document styled for high-resolution vector PDF printing.
 */
export function generateTaskPdfHtml(data: TaskPdfData): string {
  const statusClass = `status-${data.status.toLowerCase()}`
  const finalAnswerHtml = data.finalAnswer ? markdownToHtml(data.finalAnswer) : ''
  const locale = normalizeLocale(i18nInstance.language || 'en')

  return `<!DOCTYPE html>
<html lang="${locale}">
<head>
  <meta charset="UTF-8">
  <title>Task-${escapeHtml(data.taskId)}-Report</title>
  <style>
    @page {
      size: A4;
      margin: 14mm 14mm 16mm 14mm;
    }
    @media print {
      body {
        -webkit-print-color-adjust: exact !important;
        print-color-adjust: exact !important;
      }
      .no-print {
        display: none !important;
      }
      .page-break-inside-avoid {
        break-inside: avoid !important;
        page-break-inside: avoid !important;
      }
    }
    * {
      box-sizing: border-box;
      margin: 0;
      padding: 0;
    }
    body {
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans SC", sans-serif;
      color: #0f172a;
      background: #ffffff;
      line-height: 1.5;
      font-size: 13px;
      padding: 24px;
      max-width: 860px;
      margin: 0 auto;
    }
    .report-header {
      display: flex;
      justify-content: space-between;
      align-items: flex-start;
      border-bottom: 2px solid #0284c7;
      padding-bottom: 14px;
      margin-bottom: 20px;
    }
    .report-title-group h1 {
      font-size: 20px;
      font-weight: 700;
      color: #0f172a;
      display: flex;
      align-items: center;
      gap: 8px;
    }
    .report-title-group .report-subtitle {
      font-size: 12px;
      color: #64748b;
      margin-top: 3px;
    }
    .status-badge {
      display: inline-block;
      padding: 4px 10px;
      border-radius: 9999px;
      font-size: 12px;
      font-weight: 700;
      letter-spacing: 0.04em;
      text-transform: uppercase;
    }
    .status-success { background: #ecfdf5; color: #047857; border: 1px solid #a7f3d0; }
    .status-failure, .status-failed, .status-error { background: #fef2f2; color: #b91c1c; border: 1px solid #fecaca; }
    .status-cancelled, .status-timeout { background: #fffbeb; color: #b45309; border: 1px solid #fde68a; }
    .status-running { background: #eff6ff; color: #1d4ed8; border: 1px solid #bfdbfe; }
    .status-unknown, .status-skipped { background: #f1f5f9; color: #475569; border: 1px solid #cbd5e1; }

    .receipt-card {
      border: 1px solid #a7f3d0;
      border-radius: 10px;
      background: #f0fdf4;
      padding: 12px 14px;
      margin-bottom: 18px;
      break-inside: avoid;
    }
    .receipt-hero {
      display: flex;
      align-items: baseline;
      gap: 14px;
      flex-wrap: wrap;
      padding-bottom: 10px;
      border-bottom: 1px solid #bbf7d0;
      margin-bottom: 10px;
    }
    .receipt-total {
      font-size: 22px;
      font-weight: 800;
      color: #065f46;
      font-family: "SFMono-Regular", Consolas, "Liberation Mono", monospace;
    }
    .receipt-baseline {
      font-size: 13px;
      color: #94a3b8;
      text-decoration: line-through;
      font-family: "SFMono-Regular", Consolas, "Liberation Mono", monospace;
    }
    .receipt-saved {
      margin-left: auto;
      font-size: 13px;
      font-weight: 700;
      color: #ffffff;
      background: #16a34a;
      border-radius: 999px;
      padding: 3px 11px;
    }
    .receipt-headline {
      margin: 8px 0 0;
      font-size: 13px;
      font-weight: 800;
      color: #166534;
      font-family: "SFMono-Regular", Consolas, "Liberation Mono", monospace;
    }
    .receipt-grid {
      display: grid;
      grid-template-columns: repeat(4, 1fr);
      gap: 8px;
    }
    .receipt-stat {
      background: #ffffff;
      border: 1px solid #d1fae5;
      border-radius: 6px;
      padding: 7px 10px;
    }
    .receipt-stat-value {
      font-size: 15px;
      font-weight: 700;
      color: #0f172a;
      font-family: "SFMono-Regular", Consolas, "Liberation Mono", monospace;
    }
    .receipt-stat-label {
      font-size: 10px;
      text-transform: uppercase;
      letter-spacing: 0.05em;
      color: #64748b;
    }
    .receipt-roles {
      display: flex;
      gap: 8px;
      flex-wrap: wrap;
      margin-top: 10px;
    }
    .receipt-role {
      background: #ffffff;
      border: 1px solid #d1fae5;
      border-radius: 999px;
      padding: 3px 10px;
      font-size: 11px;
      color: #334155;
    }
    .receipt-role strong {
      color: #065f46;
      font-family: "SFMono-Regular", Consolas, "Liberation Mono", monospace;
    }

    .section-title {
      font-size: 13px;
      font-weight: 700;
      color: #1e293b;
      text-transform: uppercase;
      letter-spacing: 0.05em;
      margin: 22px 0 10px 0;
      padding-bottom: 5px;
      border-bottom: 1px solid #e2e8f0;
      display: flex;
      align-items: center;
      gap: 6px;
    }

    .info-grid {
      display: grid;
      grid-template-columns: repeat(3, 1fr);
      gap: 10px;
      margin-bottom: 18px;
    }
    .info-cell {
      background: #f8fafc;
      border: 1px solid #e2e8f0;
      border-radius: 6px;
      padding: 8px 12px;
      break-inside: avoid;
    }
    .info-label {
      font-size: 11px;
      color: #64748b;
      text-transform: uppercase;
      font-weight: 600;
      letter-spacing: 0.04em;
      margin-bottom: 2px;
    }
    .info-value {
      font-size: 13px;
      font-weight: 600;
      color: #0f172a;
      word-break: break-all;
    }
    .info-value code {
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      font-size: 12px;
      background: #e2e8f0;
      padding: 1px 4px;
      border-radius: 3px;
    }

    .conclusion-box {
      background: #f8fafc;
      border: 1px solid #cbd5e1;
      border-left: 4px solid #0284c7;
      border-radius: 6px;
      padding: 14px 18px;
      margin-bottom: 20px;
      font-size: 13px;
      line-height: 1.6;
      break-inside: avoid;
    }
    .conclusion-content {
      color: #1e293b;
    }
    .conclusion-content h1, .conclusion-content h2, .conclusion-content h3 {
      font-size: 14px;
      font-weight: 700;
      margin: 12px 0 6px 0;
      color: #0f172a;
    }
    .conclusion-content p {
      margin-bottom: 8px;
    }
    .conclusion-content ul, .conclusion-content ol {
      margin: 6px 0 10px 20px;
    }
    .conclusion-content li {
      margin-bottom: 3px;
    }
    .conclusion-content pre {
      background: #0f172a;
      color: #f8fafc;
      padding: 10px 12px;
      border-radius: 6px;
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      font-size: 12px;
      overflow-x: auto;
      white-space: pre-wrap;
      margin: 8px 0;
    }
    .conclusion-content code {
      background: #e2e8f0;
      color: #0f172a;
      padding: 1px 4px;
      border-radius: 3px;
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      font-size: 12px;
    }
    .conclusion-content blockquote {
      border-left: 3px solid #94a3b8;
      padding-left: 10px;
      color: #475569;
      font-style: italic;
      margin: 8px 0;
    }
    .pdf-table {
      width: 100%;
      border-collapse: collapse;
      margin: 10px 0;
    }
    .pdf-table th, .pdf-table td {
      border: 1px solid #cbd5e1;
      padding: 6px 10px;
      text-align: left;
      font-size: 12px;
    }
    .pdf-table th {
      background: #e2e8f0;
      font-weight: 600;
    }
    .pdf-divider {
      border: none;
      border-top: 1px solid #e2e8f0;
      margin: 14px 0;
    }

    .subtask-card {
      background: #ffffff;
      border: 1px solid #e2e8f0;
      border-radius: 6px;
      padding: 12px 14px;
      margin-bottom: 10px;
      break-inside: avoid;
    }
    .subtask-header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      margin-bottom: 6px;
    }
    .subtask-title-group {
      display: flex;
      align-items: center;
      gap: 8px;
    }
    .subtask-id {
      background: #e0f2fe;
      color: #0369a1;
      font-size: 11px;
      font-weight: 700;
      padding: 1px 6px;
      border-radius: 4px;
      font-family: monospace;
    }
    .subtask-title {
      font-weight: 600;
      font-size: 13px;
      color: #0f172a;
    }
    .subtask-conclusion {
      font-size: 12px;
      color: #334155;
      background: #f8fafc;
      border-radius: 4px;
      padding: 8px 10px;
      margin-top: 6px;
      line-height: 1.5;
    }

    .error-card {
      background: #fef2f2;
      border: 1px solid #fecaca;
      border-left: 4px solid #ef4444;
      border-radius: 6px;
      padding: 12px 16px;
      margin-bottom: 18px;
      color: #991b1b;
      font-size: 13px;
      break-inside: avoid;
    }

    .report-footer {
      margin-top: 24px;
      padding-top: 10px;
      border-top: 1px solid #e2e8f0;
      display: flex;
      justify-content: space-between;
      font-size: 11px;
      color: #94a3b8;
    }
  </style>
</head>
<body>
  <div class="report-header">
    <div class="report-title-group">
      <h1>${translate('export.pdf.reportTitle')}</h1>
      <div class="report-subtitle">
        ${translate('export.pdf.headerSubtitle', { project: escapeHtml(data.projectSlug), date: escapeHtml(data.exportDate) })}
      </div>
    </div>
    <div>
      <span class="status-badge ${statusClass}">${escapeHtml(data.status)}</span>
    </div>
  </div>

  <div class="section-title">
    <span>${translate('export.pdf.basicInfo')}</span>
  </div>
  <div class="info-grid">
    <div class="info-cell">
      <div class="info-label">${translate('export.pdf.taskId')}</div>
      <div class="info-value"><code>${escapeHtml(data.taskId)}</code></div>
    </div>
    <div class="info-cell">
      <div class="info-label">${translate('export.pdf.taskName')}</div>
      <div class="info-value">${escapeHtml(data.taskName)}</div>
    </div>
    <div class="info-cell">
      <div class="info-label">${translate('export.pdf.project')}</div>
      <div class="info-value">${escapeHtml(data.projectSlug)}</div>
    </div>
    <div class="info-cell">
      <div class="info-label">${translate('export.pdf.policy')}</div>
      <div class="info-value"><code>${escapeHtml(data.policyName)}</code></div>
    </div>
    <div class="info-cell">
      <div class="info-label">${translate('export.pdf.duration')}</div>
      <div class="info-value">${escapeHtml(data.durationFormatted)}</div>
    </div>
    <div class="info-cell">
      <div class="info-label">${translate('export.pdf.stepsAndTools')}</div>
      <div class="info-value">${translate('export.pdf.stepsAndToolsCount', { steps: data.totalSteps, tools: data.toolCallsCount })}</div>
    </div>
    <div class="info-cell">
      <div class="info-label">${translate('export.pdf.startedAt')}</div>
      <div class="info-value">${data.startedAt ? escapeHtml(data.startedAt) : '—'}</div>
    </div>
    <div class="info-cell">
      <div class="info-label">${translate('export.pdf.completedAt')}</div>
      <div class="info-value">${data.completedAt ? escapeHtml(data.completedAt) : '—'}</div>
    </div>
    <div class="info-cell">
      <div class="info-label">${translate('export.pdf.tokens')}</div>
      <div class="info-value">${data.totalTokens > 0 ? `${formatNumber(data.totalTokens)} (↑${formatNumber(data.inputTokens)} ↓${formatNumber(data.outputTokens)})` : '—'}</div>
    </div>
  </div>

  ${buildReceiptSection(data)}

  ${
    data.error
      ? `
  <div class="section-title">
    <span>${translate('export.pdf.errorDetails')}</span>
  </div>
  <div class="error-card">
    <strong>${translate('export.pdf.errorLabel')}:</strong> ${escapeHtml(data.error)}
  </div>
  `
      : ''
  }

  <div class="section-title">
    <span>${translate('export.pdf.taskConclusion')}</span>
  </div>
  <div class="conclusion-box">
    ${
      data.finalAnswer
        ? `<div class="conclusion-content">${finalAnswerHtml}</div>`
        : `<div class="conclusion-content" style="color:#64748b; font-style:italic;">${translate('export.pdf.noFinalAnswer')}</div>`
    }
  </div>

  ${
    data.subtasks && data.subtasks.length > 0
      ? `
  <div class="section-title">
    <span>${translate('export.pdf.subtaskOutcomes')}</span>
  </div>
  <div class="subtasks-container">
    ${data.subtasks
      .map(
        st => `
    <div class="subtask-card">
      <div class="subtask-header">
        <div class="subtask-title-group">
          <span class="subtask-id">${escapeHtml(st.subtaskId)}</span>
          <span class="subtask-title">${escapeHtml(st.title)}</span>
        </div>
        <span class="status-badge status-${escapeHtml(String(st.status).toLowerCase())}">${escapeHtml(String(st.status).toUpperCase())}</span>
      </div>
      ${
        st.stepsTaken !== undefined || st.stepCount !== undefined
          ? `<div style="font-size:11px; color:#64748b; margin-bottom:4px;">${translate('export.pdf.subtaskExecutionSteps', { steps: (st.stepsTaken ?? st.stepCount)! })}</div>`
          : ''
      }
      ${
        st.summary
          ? `<div class="subtask-conclusion">${markdownToHtml(st.summary)}</div>`
          : ''
      }
    </div>
    `,
      )
      .join('')}
  </div>
  `
      : ''
  }

  <div class="report-footer">
    <div>${translate('export.pdf.footerBrand')}</div>
    <div>${translate('export.pdf.footerDocId', { taskId: escapeHtml(data.taskId) })}</div>
  </div>
</body>
</html>`
}

const CLOSING_PUNCTUATION = new Set([
  '，', '。', '！', '？', '、', '：', '；', '）', '》', '】', '”', '’',
  ')', ']', '}', '>', '.', ',', '!', '?', ';', ':',
])

/**
 * Computes the visual display width of a single character.
 * CJK characters, fullwidth punctuation, and wide symbols occupy 2 units (1em),
 * while standard ASCII/Latin characters occupy 1 unit (0.5em).
 */
export function charWidth(char: string): number {
  const code = char.codePointAt(0) ?? 0
  if (
    (code >= 0x2e80 && code <= 0x9fff) || // CJK Radicals, Kangxi, CJK Unified Ideographs
    (code >= 0xf900 && code <= 0xfaff) || // CJK Compatibility Ideographs
    (code >= 0xff01 && code <= 0xff60) || // Fullwidth ASCII variants and punctuation
    (code >= 0xffe0 && code <= 0xffe6) || // Fullwidth symbol variants
    (code >= 0x3000 && code <= 0x303f) || // CJK Symbols and Punctuation
    (code >= 0x20000 && code <= 0x2fa1f)  // CJK Unified Ideographs Extension
  ) {
    return 2
  }
  return 1
}

/**
 * Word wraps plain text to fit into visual width limits.
 * Handles both space-delimited English words and unspaced CJK ideographs,
 * respecting Chinese punctuation boundaries (Kinsoku Shori).
 */
export function wrapLines(text: string, maxVisualWidth = 72): string[] {
  const result: string[] = []
  const paragraphs = text.split(/\r?\n/)

  for (const para of paragraphs) {
    if (!para.trim()) {
      result.push('')
      continue
    }

    let currentLine = ''
    let currentWidth = 0

    let i = 0
    while (i < para.length) {
      const ch = para[i]
      const cw = charWidth(ch)

      if (cw === 2) {
        if (
          CLOSING_PUNCTUATION.has(ch) &&
          currentWidth > 0 &&
          currentWidth + cw <= maxVisualWidth + 2
        ) {
          currentLine += ch
          currentWidth += cw
          i++
          continue
        }

        if (currentWidth + cw > maxVisualWidth) {
          result.push(currentLine.trimEnd())
          currentLine = ch
          currentWidth = cw
        } else {
          currentLine += ch
          currentWidth += cw
        }
        i++
      } else if (/\s/.test(ch)) {
        if (currentWidth + 1 <= maxVisualWidth) {
          currentLine += ch
          currentWidth += 1
        } else {
          result.push(currentLine.trimEnd())
          currentLine = ''
          currentWidth = 0
        }
        i++
      } else {
        let word = ''
        while (i < para.length && charWidth(para[i]) === 1 && !/\s/.test(para[i])) {
          word += para[i]
          i++
        }
        const wWidth = word.length
        if (currentWidth + wWidth <= maxVisualWidth) {
          currentLine += word
          currentWidth += wWidth
        } else {
          if (currentLine) {
            result.push(currentLine.trimEnd())
            currentLine = ''
            currentWidth = 0
          }
          if (wWidth <= maxVisualWidth) {
            currentLine = word
            currentWidth = wWidth
          } else {
            let chunk = ''
            for (const c of word) {
              if (chunk.length >= maxVisualWidth) {
                result.push(chunk)
                chunk = c
              } else {
                chunk += c
              }
            }
            currentLine = chunk
            currentWidth = chunk.length
          }
        }
      }
    }
    if (currentLine) {
      result.push(currentLine.trimEnd())
    }
  }

  return result
}

/**
 * Strips common Markdown formatting for clean plain-text PDF rendering.
 */
export function stripMarkdownForPdf(md: string): string {
  if (!md) return ''
  return md
    .replace(/^#{1,6}\s+(.*)$/gm, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/(^|[^*])\*([^*]+)\*([^*]|$)/g, '$1$2$3')
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '$1 ($2)')
}

/**
 * Encodes text as a PDF UTF-16BE hexadecimal string `<HEX>`.
 * Supports full Unicode (including CJK ideographs and symbols) without gibberish or character loss.
 */
export function encodePdfUtf16Hex(str: string): string {
  if (!str) return '<>'
  let hex = ''
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i)
    hex += code.toString(16).padStart(4, '0')
  }
  return `<${hex}>`
}

/**
 * Generates a valid multi-page PDF 1.4 binary file with basic info and conclusion,
 * supporting full UTF-16BE CJK (Chinese, Japanese, Korean) and Latin characters.
 */
export function generateTaskPdfBinary(data: TaskPdfData): Uint8Array {
  interface PdfLineItem {
    text: string
    bold?: boolean
    size?: number
    leading?: number
  }

  const lines: PdfLineItem[] = []
  lines.push({ text: '==========================================================================', bold: false, size: 8 })
  lines.push({ text: translate('export.pdf.binaryTitle'), bold: true, size: 15, leading: 22 })
  lines.push({ text: translate('export.pdf.binarySubtitle', { project: data.projectSlug || 'default', date: data.exportDate || new Date().toISOString() }), bold: false, size: 9, leading: 14 })
  lines.push({ text: '==========================================================================', bold: false, size: 8, leading: 16 })

  // Basic info section
  lines.push({ text: translate('export.pdf.binaryBasicInfo'), bold: true, size: 12, leading: 16 })
  lines.push({ text: translate('export.pdf.binaryTaskId', { taskId: data.taskId }), bold: false, size: 10 })
  if (data.taskName && data.taskName !== data.taskId) {
    lines.push({ text: translate('export.pdf.binaryTaskName', { taskName: data.taskName }), bold: false, size: 10 })
  }
  lines.push({ text: translate('export.pdf.binaryProject', { project: data.projectSlug || 'default' }), bold: false, size: 10 })
  lines.push({ text: translate('export.pdf.binaryStatus', { status: data.status.toUpperCase() }), bold: true, size: 10 })
  lines.push({ text: translate('export.pdf.binaryPolicy', { policy: data.policyName || 'agent' }), bold: false, size: 10 })
  lines.push({ text: translate('export.pdf.binaryDuration', { duration: data.durationFormatted }), bold: false, size: 10 })
  lines.push({ text: translate('export.pdf.binaryStepsAndTools', { steps: data.totalSteps, tools: data.toolCallsCount }), bold: false, size: 10 })
  if (data.startedAt) {
    lines.push({ text: translate('export.pdf.binaryStartedAt', { startedAt: data.startedAt }), bold: false, size: 10 })
  }
  if (data.completedAt) {
    lines.push({ text: translate('export.pdf.binaryCompletedAt', { completedAt: data.completedAt }), bold: false, size: 10 })
  }
  if (data.totalTokens > 0) {
    lines.push({
      text: translate('export.pdf.binaryTokens', {
        total: formatNumber(data.totalTokens),
        input: formatNumber(data.inputTokens),
        output: formatNumber(data.outputTokens),
      }),
      bold: false,
      size: 10,
    })
  }
  lines.push({ text: '', bold: false, size: 10, leading: 10 })

  // Cost & quality receipt section
  if (data.receipt) {
    const r = data.receipt
    lines.push({ text: `*** ${translate('receipt.title')} ***`, bold: true, size: 12, leading: 16 })
    const pct = r.savingsRatio != null ? Math.round(r.savingsRatio * 100) : null
    const headline = savingsHeadline(r)
    const economy = economyHeadline(r)
    if (economy) {
      lines.push({ text: `  ${economy}`, bold: true, size: 11 })
    }
    if (headline) {
      lines.push({ text: `  ${headline}`, bold: true, size: 11 })
    } else if (r.totalCost != null) {
      const parts = [`${translate('receipt.totalCost')}: $${r.totalCost.toFixed(2)}`]
      if (r.singleFlagshipCost != null) {
        parts.push(`${translate('receipt.singleFlagship')}: $${r.singleFlagshipCost.toFixed(2)}`)
      }
      if (pct != null) {
        parts.push(translate('receipt.savedPercent', { percent: pct }))
      }
      lines.push({ text: `  ${parts.join('  |  ')}`, bold: true, size: 10 })
    }
    lines.push({
      text: `  ${translate('receipt.duration')}: ${formatDuration(r.durationMs)}  |  ${translate('receipt.filesModified')}: ${receiptFileCount(r)}  |  ${translate('receipt.commits')}: ${r.commitCount}  |  ${translate('receipt.testPassRate')}: ${r.testPassRate != null ? `${Math.round(r.testPassRate * 100)}%` : '—'}`,
      bold: false,
      size: 10,
    })
    if (Object.keys(r.roleCosts).length > 0) {
      const roles = Object.entries(r.roleCosts)
        .map(([role, cost]) => {
          const key = `receipt.role.${role}`
          const label = translate(key)
          return `${label === key ? role : label} $${cost.toFixed(2)}`
        })
        .join('  |  ')
      lines.push({ text: `  ${roles}`, bold: false, size: 9 })
    }
    for (const line of r.modelUsage ?? []) {
      lines.push({ text: `  ${formatModelUsageLine(line).replace(/`/g, '')}`, bold: false, size: 9 })
    }
    lines.push({ text: '', bold: false, size: 10, leading: 10 })
  }

  // Error section
  if (data.error) {
    lines.push({ text: translate('export.pdf.binaryErrorHeader'), bold: true, size: 12, leading: 16 })
    for (const l of wrapLines(data.error, 72)) {
      lines.push({ text: `  ${l}`, bold: false, size: 10 })
    }
    lines.push({ text: '', bold: false, size: 10, leading: 10 })
  }

  // Conclusion section
  lines.push({ text: translate('export.pdf.binaryConclusionHeader'), bold: true, size: 12, leading: 16 })
  if (data.finalAnswer && data.finalAnswer.trim()) {
    const cleanFinalAnswer = stripMarkdownForPdf(data.finalAnswer)
    for (const l of wrapLines(cleanFinalAnswer, 72)) {
      lines.push({ text: l, bold: false, size: 10 })
    }
  } else {
    lines.push({ text: translate('export.pdf.noFinalAnswer'), bold: false, size: 10 })
  }
  lines.push({ text: '', bold: false, size: 10, leading: 10 })

  // Subtask outcomes
  if (data.subtasks && data.subtasks.length > 0) {
    lines.push({ text: translate('export.pdf.binarySubtasksHeader'), bold: true, size: 12, leading: 16 })
    for (const st of data.subtasks) {
      lines.push({
        text: translate('export.pdf.binarySubtaskItem', {
          id: st.subtaskId,
          title: st.title,
          status: String(st.status).toUpperCase(),
        }),
        bold: true,
        size: 10,
      })
      if (st.summary) {
        const cleanSummary = stripMarkdownForPdf(st.summary)
        for (const l of wrapLines(cleanSummary, 68)) {
          lines.push({ text: `    ${l}`, bold: false, size: 9 })
        }
      }
      lines.push({ text: '', bold: false, size: 8, leading: 6 })
    }
  }

  // PDF binary structure builder
  const objects: string[] = []
  function addObj(content: string): number {
    objects.push(content)
    return objects.length
  }

  // Obj 1: Catalog
  addObj('<< /Type /Catalog /Pages 2 0 R >>')
  // Obj 2: Pages (placeholder)
  const pagesObjIndex = addObj('')

  // Obj 3: FontDescriptor for STSong-Light
  const fontDescId = addObj(
    '<< /Type /FontDescriptor /FontName /STSong-Light /Flags 39 /FontBBox [-250 -250 1200 1000] /ItalicAngle 0 /Ascent 800 /Descent -200 /CapHeight 800 /StemV 80 >>',
  )
  // Obj 4: CIDFontType0 (with /W [ 1 95 500 ] for proper ASCII glyph widths)
  const cidFontId = addObj(
    `<< /Type /Font /Subtype /CIDFontType0 /BaseFont /STSong-Light /CIDSystemInfo << /Registry (Adobe) /Ordering (GB1) /Supplement 4 >> /FontDescriptor ${fontDescId} 0 R /DW 1000 /W [ 1 95 500 ] >>`,
  )
  // Obj 5: Type0 Font with UniGB-UTF16-H encoding (CJK + Latin Unicode)
  const fontRegularId = addObj(
    `<< /Type /Font /Subtype /Type0 /BaseFont /STSong-Light /Encoding /UniGB-UTF16-H /DescendantFonts [${cidFontId} 0 R] >>`,
  )

  // Dynamic pagination based on available vertical space
  const pageIds: number[] = []
  const pages: PdfLineItem[][] = []
  let currentPage: PdfLineItem[] = []
  let currentY = 780

  for (const item of lines) {
    const lead = item.leading || (item.size ? Math.round(item.size * 1.35) : 14)
    if (currentY - lead < 55 && currentPage.length > 0) {
      pages.push(currentPage)
      currentPage = []
      currentY = 780
    }
    currentPage.push(item)
    currentY -= lead
  }
  if (currentPage.length > 0) {
    pages.push(currentPage)
  }

  const totalPages = Math.max(1, pages.length)

  for (let p = 0; p < totalPages; p++) {
    const pageLines = pages[p] || []
    let stream = 'BT\n'
    let y = 780
    for (const item of pageLines) {
      const size = item.size || 10
      const lead = item.leading || (item.size ? Math.round(item.size * 1.35) : 14)
      if (item.text) {
        stream += `/F1 ${size} Tf\n`
        if (item.bold) {
          stream += '2 Tr 0.4 w\n'
        } else {
          stream += '0 Tr 0 w\n'
        }
        stream += `50 ${y} Td\n`
        stream += `${encodePdfUtf16Hex(item.text)} Tj\n`
        if (item.bold) {
          stream += '0 Tr 0 w\n'
        }
        stream += 'ET\nBT\n'
      }
      y -= lead
    }

    // Footer
    stream += '/F1 9 Tf\n0 Tr 0 w\n'
    stream += '50 35 Td\n'
    stream += `${encodePdfUtf16Hex(translate('export.pdf.binaryPageFooter', { page: p + 1, total: totalPages }))} Tj\n`
    stream += 'ET\n'

    const streamBytes = new TextEncoder().encode(stream)
    const streamId = addObj(`<< /Length ${streamBytes.length} >>\nstream\n${stream}endstream`)
    const pageId = addObj(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595.28 841.89] /Contents ${streamId} 0 R /Resources << /Font << /F1 ${fontRegularId} 0 R /F2 ${fontRegularId} 0 R >> >> >>`,
    )
    pageIds.push(pageId)
  }

  // Update Pages dictionary
  objects[pagesObjIndex - 1] = `<< /Type /Pages /Kids [${pageIds.map(id => `${id} 0 R`).join(' ')}] /Count ${pageIds.length} >>`

  let out = '%PDF-1.4\n%\xe2\xe3\xcf\xd3\n'
  const offsets: number[] = [0]
  const encoder = new TextEncoder()

  for (let i = 0; i < objects.length; i++) {
    offsets.push(encoder.encode(out).length)
    out += `${i + 1} 0 obj\n${objects[i]}\nendobj\n`
  }

  const startxref = encoder.encode(out).length
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
  for (let i = 1; i <= objects.length; i++) {
    out += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`
  }
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${startxref}\n%%EOF\n`

  return encoder.encode(out)
}

/**
 * Triggers a direct browser download of the PDF binary file.
 */
export function downloadTaskPdfBlob(data: TaskPdfData): void {
  const bytes = generateTaskPdfBinary(data)
  if (typeof document === 'undefined' || typeof window === 'undefined') {
    return
  }
  const blob = new Blob([bytes as BlobPart], { type: 'application/pdf' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  const dateStr = new Date().toISOString().replace(/[:.]/g, '-')
  a.href = url
  a.download = `task-${data.taskId}-report-${dateStr}.pdf`
  document.body.appendChild(a)
  a.click()
  document.body.removeChild(a)
  URL.revokeObjectURL(url)
}

/**
 * Opens the styled HTML report in a new tab for preview and printing.
 */
export function previewTaskPdfHtml(data: TaskPdfData): void {
  if (typeof window === 'undefined') {
    return
  }
  const html = generateTaskPdfHtml(data)
  const blob = new Blob([html], { type: 'text/html;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  window.open(url, '_blank')
}

/**
 * Prints the styled task PDF document using an isolated iframe.
 */
export function printTaskPdf(data: TaskPdfData): void {
  if (typeof document === 'undefined') {
    downloadTaskPdfBlob(data)
    return
  }

  const html = generateTaskPdfHtml(data)
  const iframe = document.createElement('iframe')
  iframe.style.position = 'fixed'
  iframe.style.right = '0'
  iframe.style.bottom = '0'
  iframe.style.width = '0'
  iframe.style.height = '0'
  iframe.style.border = '0'
  iframe.setAttribute('aria-hidden', 'true')
  document.body.appendChild(iframe)

  const doc = iframe.contentWindow?.document
  if (doc) {
    doc.open()
    doc.write(html)
    doc.close()

    setTimeout(() => {
      try {
        iframe.contentWindow?.focus()
        iframe.contentWindow?.print()
      } catch {
        // Fallback to direct PDF download
        downloadTaskPdfBlob(data)
      } finally {
        setTimeout(() => {
          if (iframe.parentNode) {
            iframe.parentNode.removeChild(iframe)
          }
        }, 1500)
      }
    }, 250)
    return
  }

  downloadTaskPdfBlob(data)
}

/**
 * Unified entry point to export task basic info and conclusion as PDF.
 * Supports:
 * - 'print' (default): opens browser Print Preview dialog (Save as PDF) with complete styles & formatting
 * - 'download': generates and downloads a direct .pdf file
 * - 'preview': opens the full styled report in a new tab
 */
export function exportTaskPdf(
  run: HarnessRunResponse,
  options?: ExportPdfOptions,
): void {
  const data = buildTaskPdfData(run, options)
  const method = options?.method ?? 'print'

  if (method === 'download') {
    downloadTaskPdfBlob(data)
  } else if (method === 'preview') {
    previewTaskPdfHtml(data)
  } else {
    printTaskPdf(data)
  }
}
