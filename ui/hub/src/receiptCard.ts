/**
 * Shareable settlement card. The headline and Markdown match
 * `openduck_harness::receipt` so a Hub copy and a CLI screenshot show the
 * same line: `Total: $1.15 vs Single-Flagship Est: $9.80 — Saved 88%`.
 */

export interface ReceiptShare {
  taskId?: string
  status: string
  durationMs: number
  stepCount?: number
  toolCallsCount?: number
  filesModified: string[]
  filesChanged?: number | null
  commitCount: number
  testPassRate?: number | null
  testSummary?: string | null
  totalCost?: number | null
  roleCosts: Record<string, number>
  singleFlagshipCost?: number | null
  flagshipModel?: string | null
  savings?: number | null
  savingsRatio?: number | null
  modelCosts: Record<string, number>
  modelUsage?: ModelUsageLine[] | null
  economyCost?: number | null
  economyRegularCost?: number | null
  economySavings?: number | null
  economySavingsRatio?: number | null
  economyBaselineModel?: string | null
}

export interface ModelUsageLine {
  provider: string
  model: string
  adaptiveTier?: string | null
  calls?: number
  inputTokens: number
  outputTokens: number
  cost?: number | null
  source?: string | null
}

const NAMED_ROLES = ['scheduler', 'design', 'coding', 'review'] as const

const ROLE_LABELS: Record<string, string> = {
  scheduler: 'Scheduler',
  design: 'Design',
  coding: 'Coding',
  review: 'Review',
  other: 'Other',
}

export function formatReceiptDuration(ms: number): string {
  const secs = ms / 1000
  if (secs < 60) return `${secs.toFixed(1)}s`
  const mins = secs / 60
  if (mins < 60) return `${mins.toFixed(1)}m`
  return `${(mins / 60).toFixed(1)}h`
}

export function receiptFileCount(receipt: Pick<ReceiptShare, 'filesModified' | 'filesChanged'>): number {
  return Math.max(receipt.filesModified.length, receipt.filesChanged ?? 0)
}

export function economyHeadline(
  receipt: Pick<ReceiptShare, 'economyCost' | 'economyRegularCost' | 'economySavingsRatio'>,
): string | null {
  if (receipt.economyCost == null || receipt.economyRegularCost == null) return null
  if (receipt.economySavingsRatio == null || receipt.economySavingsRatio <= 0) return null
  const percent = Math.round(receipt.economySavingsRatio * 100)
  return `Economy route: $${receipt.economyCost.toFixed(2)} vs Regular Est: $${receipt.economyRegularCost.toFixed(2)} — Saved ${percent}%`
}

export function modelUsageLabel(line: ModelUsageLine): string {
  if (line.adaptiveTier) return `${line.provider}:${line.adaptiveTier}:${line.model}`
  return `${line.provider}:${line.model}`
}

export function formatTokenCount(value: number): string {
  return Math.round(value).toLocaleString('en-US')
}

export function formatModelUsageLine(line: ModelUsageLine): string {
  const cost = line.cost == null ? 'n/a' : `$${line.cost.toFixed(2)}`
  const via = line.source === 'tui' ? ' · tui' : ''
  return `\`${modelUsageLabel(line)}\`: ${formatTokenCount(line.inputTokens)} in / ${formatTokenCount(line.outputTokens)} out · ${cost}${via}`
}

export function savingsHeadline(receipt: Pick<ReceiptShare, 'totalCost' | 'singleFlagshipCost' | 'savingsRatio'>): string | null {
  if (receipt.totalCost == null || receipt.singleFlagshipCost == null) return null
  const total = receipt.totalCost.toFixed(2)
  const flagship = receipt.singleFlagshipCost.toFixed(2)
  if (receipt.savingsRatio != null && receipt.savingsRatio > 0) {
    const percent = Math.round(receipt.savingsRatio * 100)
    return `Total: $${total} vs Single-Flagship Est: $${flagship} — Saved ${percent}%`
  }
  return `Total: $${total} vs Single-Flagship Est: $${flagship}`
}

export function receiptRoleRows(roleCosts: Record<string, number>): Array<{ role: string; label: string; cost: number }> {
  const anyNamed = NAMED_ROLES.some((role) => Object.prototype.hasOwnProperty.call(roleCosts, role))
  if (!anyNamed) {
    return Object.entries(roleCosts).map(([role, cost]) => ({
      role,
      label: ROLE_LABELS[role] ?? role,
      cost,
    }))
  }
  const rows: Array<{ role: string; label: string; cost: number }> = NAMED_ROLES.map((role) => ({
    role,
    label: ROLE_LABELS[role],
    cost: roleCosts[role] ?? 0,
  }))
  if (Object.prototype.hasOwnProperty.call(roleCosts, 'other')) {
    rows.push({ role: 'other', label: ROLE_LABELS.other, cost: roleCosts.other })
  }
  return rows
}

/** English Markdown block. This is the text the Copy button puts on the clipboard. */
export function renderReceiptMarkdown(receipt: ReceiptShare): string {
  const lines = [
    '## 🧾 Task Settlement Receipt',
    '',
    `- **Status**: ${receipt.status}`,
    `- **Duration**: ${formatReceiptDuration(receipt.durationMs)}`,
    `- **Steps / Tools**: ${receipt.stepCount ?? 0} steps / ${receipt.toolCallsCount ?? 0} tool calls`,
    `- **Files modified**: ${receiptFileCount(receipt)}`,
    `- **Commits**: ${receipt.commitCount}`,
  ]
  if (receipt.testPassRate != null) {
    lines.push(`- **Tests**: ${Math.round(receipt.testPassRate * 100)}% pass`)
    if (receipt.testSummary) lines.push(`  \`${receipt.testSummary}\``)
  } else {
    lines.push('- **Tests**: not run')
  }
  lines.push('')
  if (receipt.totalCost != null) {
    lines.push(`**Total cost**: $${receipt.totalCost.toFixed(2)}`)
  } else {
    lines.push('**Total cost**: unavailable (model pricing not configured)')
  }
  lines.push('')
  const roles = receiptRoleRows(receipt.roleCosts)
  if (roles.length > 0) {
    lines.push('**Cost by role**', '')
    for (const role of roles) {
      lines.push(`- ${role.label}: $${role.cost.toFixed(2)}`)
    }
    lines.push('')
  }
  const usage = receipt.modelUsage ?? []
  if (usage.length > 0) {
    lines.push('**Tokens by model**', '')
    for (const line of usage) lines.push(`- ${formatModelUsageLine(line)}`)
    lines.push('')
  } else {
    const models = Object.entries(receipt.modelCosts)
    if (models.length > 0) {
      lines.push('**Cost by model**', '')
      for (const [model, cost] of models) {
        lines.push(`- \`${model}\`: $${cost.toFixed(2)}`)
      }
      lines.push('')
    }
  }
  const economy = economyHeadline(receipt)
  if (economy) {
    lines.push(`> 🪙 **${economy}**`)
    if (receipt.economyBaselineModel) lines.push(`> Regular model \`${receipt.economyBaselineModel}\``)
  }
  const headline = savingsHeadline(receipt)
  if (headline) {
    lines.push(`> 💰 **${headline}**`)
    if (receipt.flagshipModel) {
      lines.push(`> Baseline \`${receipt.flagshipModel}\` at $15 / $120 per 1M tokens`)
    }
  }
  return `${lines.join('\n')}\n`
}

const CARD_W = 1200

export function receiptCardFilename(taskId: string): string {
  const safe = taskId.replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'task'
  return `openduck-receipt-${safe}.png`
}

function roundRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
) {
  ctx.beginPath()
  ctx.moveTo(x + r, y)
  ctx.arcTo(x + w, y, x + w, y + h, r)
  ctx.arcTo(x + w, y + h, x, y + h, r)
  ctx.arcTo(x, y + h, x, y, r)
  ctx.arcTo(x, y, x + w, y, r)
  ctx.closePath()
}

/** Draw the social card. Returns the canvas so callers can export it. */
export function drawReceiptCard(receipt: ReceiptShare): HTMLCanvasElement {
  const usage = (receipt.modelUsage ?? []).slice(0, 3)
  const economy = economyHeadline(receipt)
  const cardH = 630 + usage.length * 44 + (economy ? 40 : 0)
  const canvas = document.createElement('canvas')
  canvas.width = CARD_W
  canvas.height = cardH
  const ctx = canvas.getContext('2d')
  if (!ctx) return canvas

  ctx.fillStyle = '#10140f'
  ctx.fillRect(0, 0, CARD_W, cardH)
  roundRect(ctx, 28, 28, CARD_W - 56, cardH - 56, 28)
  ctx.fillStyle = '#171d16'
  ctx.fill()
  ctx.strokeStyle = '#c6f135'
  ctx.lineWidth = 3
  ctx.stroke()

  ctx.fillStyle = '#c6f135'
  ctx.font = '700 22px sans-serif'
  ctx.fillText('OPENDUCK', 72, 92)
  ctx.fillStyle = '#9aa392'
  ctx.font = '600 22px sans-serif'
  ctx.fillText('TASK SETTLEMENT', 230, 92)
  ctx.textAlign = 'right'
  ctx.fillStyle = receipt.status.toLowerCase() === 'success' ? '#c6f135' : '#f0a8a8'
  ctx.fillText(receipt.status.toUpperCase(), CARD_W - 72, 92)
  ctx.textAlign = 'left'

  const task = receipt.taskId ?? ''
  ctx.fillStyle = '#f4f7ef'
  ctx.font = '700 34px sans-serif'
  ctx.fillText(task.length > 42 ? `${task.slice(0, 41)}…` : task, 72, 156)

  const stats = [
    formatReceiptDuration(receipt.durationMs),
    `${receiptFileCount(receipt)} files`,
    `${receipt.commitCount} commits`,
    receipt.testPassRate != null ? `${Math.round(receipt.testPassRate * 100)}% tests` : 'tests not run',
  ]
  ctx.font = '600 26px sans-serif'
  ctx.fillStyle = '#d5dccb'
  ctx.fillText(stats.join('    ·    '), 72, 214)

  const roles = receiptRoleRows(receipt.roleCosts).slice(0, 4)
  roles.forEach((role, index) => {
    const col = index % 4
    const x = 72 + col * 260
    const y = 280
    roundRect(ctx, x, y, 240, 88, 16)
    ctx.fillStyle = '#10140f'
    ctx.fill()
    ctx.fillStyle = '#9aa392'
    ctx.font = '700 18px sans-serif'
    ctx.fillText(role.label.toUpperCase(), x + 18, y + 34)
    ctx.fillStyle = '#f4f7ef'
    ctx.font = '700 28px sans-serif'
    ctx.fillText(`$${role.cost.toFixed(2)}`, x + 18, y + 68)
  })

  let y = 400
  usage.forEach((line) => {
    const cost = line.cost == null ? 'n/a' : `$${line.cost.toFixed(2)}`
    ctx.fillStyle = '#d5dccb'
    ctx.font = '600 18px sans-serif'
    ctx.fillText(modelUsageLabel(line), 72, y)
    ctx.textAlign = 'right'
    ctx.fillStyle = '#f4f7ef'
    ctx.fillText(cost, CARD_W - 72, y)
    ctx.textAlign = 'left'
    ctx.fillStyle = '#9aa392'
    ctx.font = '500 16px sans-serif'
    const via = line.source === 'tui' ? '  ·  tui' : ''
    ctx.fillText(
      `${formatTokenCount(line.inputTokens)} in / ${formatTokenCount(line.outputTokens)} out${via}`,
      72,
      y + 20,
    )
    y += 44
  })
  if (usage.length > 0) y += 8

  if (economy) {
    ctx.fillStyle = '#c6f135'
    ctx.font = '700 22px sans-serif'
    ctx.fillText(economy, 72, y)
    y += 36
  }

  const headline = savingsHeadline(receipt)
  ctx.fillStyle = '#c6f135'
  ctx.font = '800 32px sans-serif'
  const boast = headline ?? (receipt.totalCost != null ? `Total: $${receipt.totalCost.toFixed(2)}` : 'Total cost unavailable')
  ctx.fillText(boast, 72, Math.max(y, 460))

  ctx.fillStyle = '#9aa392'
  ctx.font = '500 20px sans-serif'
  const baseline = receipt.flagshipModel
    ? `Baseline ${receipt.flagshipModel}  ·  $15 in / $120 out per 1M tokens`
    : 'Cost-aware multi-agent run'
  const foot = Math.max(y, 460) + 50
  ctx.fillText(baseline, 72, foot)
  ctx.fillText('openduck', 72, foot + 42)
  return canvas
}

function downloadBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  link.click()
  URL.revokeObjectURL(url)
}

/** Download a PNG of the settlement card. Also copies the image when the browser allows it. */
export async function exportReceiptCard(receipt: ReceiptShare): Promise<'copied' | 'downloaded'> {
  const canvas = drawReceiptCard(receipt)
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'))
  if (!blob) throw new Error('card')
  const filename = receiptCardFilename(receipt.taskId ?? 'task')
  let copied = false
  const clipboard = navigator.clipboard as Clipboard & {
    write?: (items: ClipboardItem[]) => Promise<void>
  }
  if (typeof ClipboardItem !== 'undefined' && clipboard?.write) {
    try {
      await clipboard.write([new ClipboardItem({ 'image/png': blob })])
      copied = true
    } catch {
      copied = false
    }
  }
  downloadBlob(blob, filename)
  return copied ? 'copied' : 'downloaded'
}
