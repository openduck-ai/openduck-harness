/**
 * Social receipt built from a task's Provider Stats.
 * The copy is the two panels a reader can check on the run:
 * LLM Provider Call Statistics, then Breakdown by Model
 * (adaptive tier is the routing mode: regular or economy).
 * Labels come from the Hub catalogs so zh-CN exports a Chinese card.
 */
import { resources } from './i18n/catalogs.ts'
import { normalizeLocale, type Locale } from './i18n/locales.ts'

export interface ProviderStatsModelShare {
  provider: string
  model?: string | null
  adaptiveTier?: string | null
  totalCalls: number
  successfulCalls: number
  avgDurationMs: number
  inputTokens: number
  outputTokens: number
  totalTokens: number
  totalCost?: number | null
}

export interface ProviderStatsShare {
  taskId?: string | null
  totalCalls: number
  successfulCalls: number
  failedCalls: number
  totalRetries: number
  avgDurationMs: number
  inputTokens: number
  outputTokens: number
  totalTokens: number
  totalCost?: number | null
  byModel?: Record<string, ProviderStatsModelShare> | null
}

const CARD_W = 1200
const MODEL_ROW_LIMIT = 8
const CARD_FONT =
  "'Space Grotesk', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei', 'Noto Sans SC', 'Noto Sans CJK SC', sans-serif"

export function providerStatsShareLocale(locale?: string | null): Locale {
  return normalizeLocale(locale ?? 'en')
}

function catalogMessage(locale: Locale, key: string): string {
  const message = key.split('.').reduce<unknown>((current, part) => {
    if (!current || typeof current !== 'object') return undefined
    return (current as Record<string, unknown>)[part]
  }, resources[locale].translation)
  if (typeof message !== 'string') throw new Error(key)
  return message
}

function fill(template: string, values: Record<string, string | number>): string {
  return template.replace(/\{\{\s*([^{}]+?)\s*\}\}/g, (match, token: string) =>
    token.trim() in values ? String(values[token.trim()]) : match,
  )
}

function shareText(locale: Locale, key: string, values: Record<string, string | number> = {}): string {
  return fill(catalogMessage(locale, `config.stats.share.${key}`), values)
}

function statsText(locale: Locale, key: string): string {
  return catalogMessage(locale, `config.stats.${key}`)
}

export function providerStatsCardFilename(taskId: string): string {
  const safe = taskId.replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'task'
  return `openduck-provider-stats-${safe}.png`
}

export function providerStatsSuccessRate(stats: Pick<ProviderStatsShare, 'totalCalls' | 'successfulCalls'>): number {
  if (stats.totalCalls <= 0) return 100
  return (stats.successfulCalls / stats.totalCalls) * 100
}

export function providerStatsModelRows(stats: ProviderStatsShare): ProviderStatsModelShare[] {
  return Object.values(stats.byModel ?? {}).sort((a, b) => {
    if (b.totalCalls !== a.totalCalls) return b.totalCalls - a.totalCalls
    const provider = a.provider.localeCompare(b.provider)
    if (provider !== 0) return provider
    return (a.model ?? '').localeCompare(b.model ?? '')
  })
}

/** Call counts per adaptive routing mode. Empty when the run did not record a tier. */
export function providerStatsModeCounts(rows: ProviderStatsModelShare[]): Array<{ mode: string; calls: number }> {
  const counts = new Map<string, number>()
  for (const row of rows) {
    if (!row.adaptiveTier) continue
    counts.set(row.adaptiveTier, (counts.get(row.adaptiveTier) ?? 0) + row.totalCalls)
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([mode, calls]) => ({ mode, calls }))
}

export function formatProviderStatsTokens(value: number, locale: Locale = 'en'): string {
  return Math.round(value).toLocaleString(locale === 'zh-CN' ? 'zh-CN' : 'en-US')
}

export function formatProviderStatsCost(value: number): string {
  return `$${value.toFixed(4)}`
}

function modeLabel(locale: Locale, tier?: string | null): string {
  if (tier === 'economy') return statsText(locale, 'economyModel')
  if (tier === 'regular') return statsText(locale, 'regularModel')
  return tier ?? ''
}

function callLabel(locale: Locale, count: number): string {
  return shareText(locale, count === 1 ? 'call' : 'calls', { count })
}

function latencyLabel(locale: Locale, ms: number): string {
  return shareText(locale, 'latencyValue', { ms: Math.round(ms) })
}

export function formatProviderStatsModelLine(row: ProviderStatsModelShare, locale: Locale = 'en'): string {
  const mode = modeLabel(locale, row.adaptiveTier)
  return shareText(locale, 'modelLine', {
    prefix: mode ? shareText(locale, 'modePrefix', { mode }) : '',
    provider: row.provider,
    model: row.model || shareText(locale, 'unknownModel'),
    calls: callLabel(locale, row.totalCalls),
    ok: row.successfulCalls,
    total: row.totalCalls,
    latency: latencyLabel(locale, row.avgDurationMs),
    input: formatProviderStatsTokens(row.inputTokens, locale),
    output: formatProviderStatsTokens(row.outputTokens, locale),
    costSuffix:
      row.totalCost != null ? shareText(locale, 'costSuffix', { cost: formatProviderStatsCost(row.totalCost) }) : '',
  })
}

export function renderProviderStatsMarkdown(stats: ProviderStatsShare, localeInput?: string | null): string {
  const locale = providerStatsShareLocale(localeInput)
  const rate = providerStatsSuccessRate(stats).toFixed(1)
  const lines = [
    `## ${statsText(locale, 'title')}`,
    '',
    stats.taskId ? shareText(locale, 'task', { taskId: stats.taskId }) : shareText(locale, 'taskPlain'),
    '',
    shareText(locale, 'invocations', {
      total: stats.totalCalls,
      succeeded: stats.successfulCalls,
      failed: stats.failedCalls,
    }),
    shareText(locale, 'successRate', { rate }),
    shareText(locale, 'retries', { count: stats.totalRetries }),
    shareText(locale, 'latency', { latency: latencyLabel(locale, stats.avgDurationMs) }),
    shareText(locale, 'tokens', {
      total: formatProviderStatsTokens(stats.totalTokens, locale),
      input: formatProviderStatsTokens(stats.inputTokens, locale),
      output: formatProviderStatsTokens(stats.outputTokens, locale),
    }),
  ]
  if (stats.totalCost != null && stats.totalCost > 0) {
    lines.push(shareText(locale, 'cost', { cost: formatProviderStatsCost(stats.totalCost) }))
  }
  lines.push('', `## ${statsText(locale, 'byModel')}`, '')
  const rows = providerStatsModelRows(stats)
  const modes = providerStatsModeCounts(rows)
  if (modes.length > 0) {
    lines.push(
      shareText(locale, 'routing', {
        modes: modes
          .map((item) =>
            shareText(locale, 'modeCount', { mode: modeLabel(locale, item.mode), count: item.calls }),
          )
          .join(', '),
      }),
      '',
    )
  }
  if (rows.length === 0) {
    lines.push(shareText(locale, 'noModels'), '')
  } else {
    for (const row of rows) lines.push(`- ${formatProviderStatsModelLine(row, locale)}`)
    lines.push('')
  }
  lines.push(shareText(locale, 'footer'))
  return `${lines.join('\n')}\n`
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

function clipText(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string {
  if (ctx.measureText(text).width <= maxWidth) return text
  let end = text.length
  while (end > 1 && ctx.measureText(`${text.slice(0, end)}…`).width > maxWidth) end -= 1
  return `${text.slice(0, end)}…`
}

function canvasFont(weight: number, size: number): string {
  return `${weight} ${size}px ${CARD_FONT}`
}

/** Draw the social card. Returns the canvas so callers can export it. */
export function drawProviderStatsCard(stats: ProviderStatsShare, localeInput?: string | null): HTMLCanvasElement {
  const locale = providerStatsShareLocale(localeInput)
  const rows = providerStatsModelRows(stats).slice(0, MODEL_ROW_LIMIT)
  const modes = providerStatsModeCounts(providerStatsModelRows(stats))
  const modeLine =
    modes.length > 0
      ? modes
          .map((item) => shareText(locale, 'modeCount', { mode: modeLabel(locale, item.mode), count: item.calls }))
          .join('   ·   ')
      : ''
  const cardH = 430 + (modeLine ? 36 : 0) + rows.length * 56 + 72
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
  ctx.font = canvasFont(700, 22)
  ctx.fillText('OPENDUCK', 72, 88)
  ctx.fillStyle = '#9aa392'
  ctx.font = canvasFont(600, 22)
  const brand = shareText(locale, 'brand')
  ctx.fillText(brand, 230, 88)

  ctx.fillStyle = '#f4f7ef'
  ctx.font = canvasFont(700, 32)
  const title = statsText(locale, 'title')
  if (ctx.measureText(title).width > CARD_W - 160) ctx.font = canvasFont(700, 26)
  ctx.fillText(clipText(ctx, title, CARD_W - 160), 72, 146)
  const task = stats.taskId ?? ''
  if (task) {
    ctx.fillStyle = '#9aa392'
    ctx.font = canvasFont(600, 20)
    ctx.fillText(clipText(ctx, task, CARD_W - 160), 72, 182)
  }

  const rate = providerStatsSuccessRate(stats)
  const kpis: Array<[string, string]> = [
    [shareText(locale, 'kpiInvocations'), String(stats.totalCalls)],
    [shareText(locale, 'kpiSuccess'), `${rate.toFixed(1)}%`],
    [shareText(locale, 'kpiRetries'), String(stats.totalRetries)],
    [shareText(locale, 'kpiLatency'), latencyLabel(locale, stats.avgDurationMs)],
    [shareText(locale, 'kpiTokens'), formatProviderStatsTokens(stats.totalTokens, locale)],
    [shareText(locale, 'kpiCost'), stats.totalCost != null && stats.totalCost > 0 ? formatProviderStatsCost(stats.totalCost) : '—'],
  ]
  kpis.forEach(([label, value], index) => {
    const col = index % 3
    const row = Math.floor(index / 3)
    const x = 72 + col * 352
    const y = 214 + row * 92
    roundRect(ctx, x, y, 332, 78, 14)
    ctx.fillStyle = '#10140f'
    ctx.fill()
    ctx.fillStyle = '#9aa392'
    ctx.font = canvasFont(700, 15)
    ctx.fillText(clipText(ctx, label, 300), x + 16, y + 28)
    ctx.fillStyle = '#f4f7ef'
    ctx.font = canvasFont(700, 26)
    ctx.fillText(clipText(ctx, value, 300), x + 16, y + 58)
  })

  let y = 418
  ctx.fillStyle = '#c6f135'
  ctx.font = canvasFont(700, 22)
  ctx.fillText(statsText(locale, 'byModel'), 72, y)
  y += 28
  if (modeLine) {
    ctx.fillStyle = '#d5dccb'
    ctx.font = canvasFont(600, 18)
    ctx.fillText(clipText(ctx, modeLine, CARD_W - 160), 72, y)
    y += 32
  }

  rows.forEach((row) => {
    const mode = modeLabel(locale, row.adaptiveTier)
    const title = `${mode ? `${mode} · ` : ''}${row.provider} / ${row.model || shareText(locale, 'unknownModel')}`
    const detail = shareText(locale, 'detail', {
      calls: callLabel(locale, row.totalCalls),
      ok: row.successfulCalls,
      total: row.totalCalls,
      latency: latencyLabel(locale, row.avgDurationMs),
      input: formatProviderStatsTokens(row.inputTokens, locale),
      output: formatProviderStatsTokens(row.outputTokens, locale),
    })
    ctx.fillStyle = '#f4f7ef'
    ctx.font = canvasFont(600, 20)
    ctx.fillText(clipText(ctx, title, 820), 72, y)
    ctx.textAlign = 'right'
    ctx.fillStyle = '#c6f135'
    ctx.fillText(row.totalCost != null ? formatProviderStatsCost(row.totalCost) : '', CARD_W - 72, y)
    ctx.textAlign = 'left'
    ctx.fillStyle = '#9aa392'
    ctx.font = canvasFont(500, 16)
    ctx.fillText(clipText(ctx, detail, CARD_W - 160), 72, y + 22)
    y += 56
  })

  ctx.fillStyle = '#9aa392'
  ctx.font = canvasFont(500, 18)
  ctx.fillText(shareText(locale, 'footer'), 72, cardH - 64)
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

/** Download a PNG of the provider-stats card. Also copies the image when the browser allows it. */
export async function exportProviderStatsCard(
  stats: ProviderStatsShare,
  locale?: string | null,
): Promise<'copied' | 'downloaded'> {
  const canvas = drawProviderStatsCard(stats, locale)
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'))
  if (!blob) throw new Error('card')
  const filename = providerStatsCardFilename(stats.taskId ?? 'task')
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
