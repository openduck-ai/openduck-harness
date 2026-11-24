/**
 * Social card for a finished harness task.
 * The picture leads with the single-flagship savings line, then at most
 * three proof lines: the economy model, the regular model, and TUI tokens.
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

export interface TuiAgentUsageShare {
  agent: string
  model: string
  calls: number
  sessions: number
  inputTokens: number
  outputTokens: number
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
  /** Settled tui_agent sessions. Empty when the run did not call one. */
  tuiAgents?: TuiAgentUsageShare[] | null
  /** Distinct TUI session ids. Omitted counts fall back to the sum of row sessions. */
  tuiSessions?: number | null
  /** Present only when this run cost less than the single-flagship estimate. */
  claim?: SocialShareClaim | null
}

export interface SocialShareClaim {
  totalCost: number
  singleFlagshipCost: number
  savingsRatio: number
}

const CARD_W = 1080
const CARD_H = 1350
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

interface ParsedTuiUsage {
  agent: string
  model: string
  inputTokens: number
  outputTokens: number
  cost: number | null
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function stringField(record: Record<string, unknown>, ...keys: string[]): string | null {
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return null
}

function numberField(record: Record<string, unknown>, ...keys: string[]): number | null {
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'number' && Number.isFinite(value)) return value
    if (typeof value === 'string' && value.trim() && Number.isFinite(Number(value))) return Number(value)
  }
  return null
}

function recordsOf(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) return []
  const records: Record<string, unknown>[] = []
  for (const item of value) {
    const record = asRecord(item)
    if (record) records.push(record)
  }
  return records
}

function toolCallsOf(step: Record<string, unknown>): Record<string, unknown>[] {
  const action = asRecord(step.agentAction) ?? asRecord(step.action) ?? step
  return recordsOf(action.CallTools ?? action.callTools ?? action.call_tools ?? action.tools)
}

function toolResultsOf(step: Record<string, unknown>): Record<string, unknown>[] {
  return recordsOf(step.toolResults ?? step.tool_results)
}

function isTuiAgentName(name: string): boolean {
  return name.toLowerCase().includes('tui_agent')
}

function callFailed(call: Record<string, unknown>): boolean {
  return Boolean(call.error) || call.isError === true || call.is_error === true
}

function resultFailed(result: Record<string, unknown>): boolean {
  return result.isError === true || result.is_error === true
}

function resultOutput(result: Record<string, unknown>): string {
  const output = result.output
  if (typeof output === 'string') return output
  if (output === undefined || output === null) return ''
  return JSON.stringify(output)
}

function argumentRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value === 'string') {
    try {
      return asRecord(JSON.parse(value))
    } catch {
      return null
    }
  }
  return asRecord(value)
}

function jsonObjectPrefix(text: string): unknown | null {
  if (!text.startsWith('{')) return null
  let depth = 0
  let inString = false
  let escape = false
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]
    if (inString) {
      if (escape) escape = false
      else if (char === '\\') escape = true
      else if (char === '"') inString = false
      continue
    }
    if (char === '"') inString = true
    else if (char === '{') depth += 1
    else if (char === '}') {
      depth -= 1
      if (depth === 0) {
        try {
          return JSON.parse(text.slice(0, index + 1))
        } catch {
          return null
        }
      }
    }
  }
  return null
}

function parseUsageItem(value: unknown): ParsedTuiUsage | null {
  const record = asRecord(value)
  if (!record) return null
  const agent = stringField(record, 'agent') ?? 'tui'
  const model = stringField(record, 'model') ?? agent
  const input = numberField(record, 'inputTokens', 'input_tokens')
  if (input === null) return null
  const output = numberField(record, 'outputTokens', 'output_tokens') ?? 0
  if (input <= 0 && output <= 0) return null
  const cost = numberField(record, 'costUsd', 'cost_usd')
  return {
    agent,
    model,
    inputTokens: input,
    outputTokens: output,
    cost: cost !== null && cost >= 0 ? cost : null,
  }
}

function usagesAt(value: Record<string, unknown>): ParsedTuiUsage[] {
  const usage = value.usage
  if (Array.isArray(usage)) return usage.flatMap((item) => parseUsageItem(item) ?? [])
  const one = parseUsageItem(usage)
  return one ? [one] : []
}

function usageFromValue(value: unknown): ParsedTuiUsage[] {
  const record = asRecord(value)
  if (!record) return []
  const direct = usagesAt(record)
  if (direct.length > 0) return direct
  const nested = record.initial_turn ?? record.initialTurn
  const nestedRecord = asRecord(nested)
  return nestedRecord ? usagesAt(nestedRecord) : []
}

function parseTuiUsageBlob(output: string): ParsedTuiUsage[] {
  if (!output.trim()) return []
  try {
    const parsed = usageFromValue(JSON.parse(output))
    if (parsed.length > 0) return parsed
  } catch {
    // The reply is prose with a trailing usage object.
  }
  let searchEnd = output.length
  while (searchEnd > 0) {
    const rel = output.lastIndexOf('{', searchEnd - 1)
    if (rel < 0) break
    const parsed = usageFromValue(jsonObjectPrefix(output.slice(rel).trimEnd()))
    if (parsed.length > 0) return parsed
    searchEnd = rel
  }
  return []
}

function decodedTexts(value: unknown, into: string[]) {
  if (typeof value === 'string') {
    into.push(value)
    return
  }
  if (Array.isArray(value)) {
    for (const item of value) decodedTexts(item, into)
    return
  }
  const record = asRecord(value)
  if (!record) return
  for (const item of Object.values(record)) decodedTexts(item, into)
}

function parseTuiUsageText(output: string): ParsedTuiUsage[] {
  const direct = parseTuiUsageBlob(output)
  if (direct.length > 0) return direct
  try {
    const nested: string[] = []
    decodedTexts(JSON.parse(output), nested)
    for (let index = nested.length - 1; index >= 0; index -= 1) {
      const found = parseTuiUsageBlob(nested[index])
      if (found.length > 0) return found
    }
  } catch {
    // Not a JSON wrapper.
  }
  return []
}

function sessionIdFromText(text: string): string | null {
  const match = text.match(/Session(?: started)?:\s*([^\s\n]+)/)
  return match?.[1] ?? null
}

function sessionIdFrom(value: unknown): string | null {
  const record = asRecord(value)
  if (!record) return null
  return (
    stringField(record, 'sessionId', 'session_id') ??
    sessionIdFrom(record.initial_turn ?? record.initialTurn) ??
    sessionIdFrom(record.state)
  )
}

export interface TuiAgentUsageReport {
  rows: TuiAgentUsageShare[]
  sessions: number
  calls: number
}

/** Sum tui_agent replies. Each trailer is the delta for that call. */
export function collectTuiAgentUsage(steps: unknown): TuiAgentUsageReport {
  const groups = new Map<
    string,
    TuiAgentUsageShare & { sessionIds: Set<string>; costKnown: boolean }
  >()
  const sessionIds = new Set<string>()
  if (!Array.isArray(steps)) return { rows: [], sessions: 0, calls: 0 }

  const add = (usage: ParsedTuiUsage, sessionId: string | null) => {
    const key = `${usage.agent}\u0000${usage.model}`
    const group = groups.get(key) ?? {
      agent: usage.agent,
      model: usage.model,
      calls: 0,
      sessions: 0,
      inputTokens: 0,
      outputTokens: 0,
      totalCost: null,
      sessionIds: new Set<string>(),
      costKnown: false,
    }
    group.calls += 1
    group.inputTokens += usage.inputTokens
    group.outputTokens += usage.outputTokens
    if (usage.cost !== null) {
      group.totalCost = (group.totalCost ?? 0) + usage.cost
      group.costKnown = true
    }
    if (sessionId) {
      group.sessionIds.add(sessionId)
      sessionIds.add(sessionId)
    }
    groups.set(key, group)
  }

  for (const step of steps) {
    const record = asRecord(step)
    if (!record) continue
    const results = toolResultsOf(record)
    for (const call of toolCallsOf(record)) {
      const name = stringField(call, 'name') ?? ''
      if (!isTuiAgentName(name) || callFailed(call)) continue
      const callId = stringField(call, 'id')
      const result = results.find((item) => callId !== null && stringField(item, 'id') === callId)
      if (!result || resultFailed(result)) continue
      const output = resultOutput(result)
      const args = argumentRecord(call.arguments ?? call.argumentsJson)
      let sessionId = sessionIdFrom(args) ?? sessionIdFromText(output)
      try {
        sessionId = sessionId ?? sessionIdFrom(JSON.parse(output))
      } catch {
        sessionId = sessionId ?? null
      }
      const usages = parseTuiUsageText(output)
      if (usages.length === 0) {
        const agent = stringField(args ?? {}, 'agent') ?? 'tui'
        add({ agent, model: agent, inputTokens: 0, outputTokens: 0, cost: null }, sessionId)
        continue
      }
      for (const usage of usages) add(usage, sessionId)
    }
  }

  const rows = [...groups.values()]
    .map(({ sessionIds: ids, costKnown, ...group }) => ({
      ...group,
      sessions: ids.size,
      totalCost: costKnown ? group.totalCost : null,
    }))
    .sort((a, b) => {
      const tokens = b.inputTokens + b.outputTokens - (a.inputTokens + a.outputTokens)
      if (tokens !== 0) return tokens
      return b.calls - a.calls || a.agent.localeCompare(b.agent) || a.model.localeCompare(b.model)
    })
  return {
    rows,
    sessions: sessionIds.size,
    calls: rows.reduce((total, row) => total + row.calls, 0),
  }
}

export interface TuiReceiptUsageLine {
  provider: string
  model: string
  calls?: number
  inputTokens: number
  outputTokens: number
  cost?: number | null
  source?: string | null
}

/** Receipt lines already aggregate tui_agent tokens when the trajectory still has the trailer. */
export function tuiUsageFromReceipt(lines: readonly TuiReceiptUsageLine[] | null | undefined): TuiAgentUsageReport {
  const rows = (lines ?? [])
    .filter((line) => line.source === 'tui' && line.inputTokens + line.outputTokens > 0)
    .map((line) => ({
      agent: line.provider || 'tui',
      model: line.model || line.provider || 'tui',
      calls: line.calls ?? 1,
      sessions: 0,
      inputTokens: line.inputTokens,
      outputTokens: line.outputTokens,
      totalCost: line.cost ?? null,
    }))
    .sort((a, b) => b.inputTokens + b.outputTokens - (a.inputTokens + a.outputTokens))
  return {
    rows,
    sessions: 0,
    calls: rows.reduce((total, row) => total + row.calls, 0),
  }
}

/** Prefer trajectory deltas. Fall back to the receipt when the stored tool text lost its usage trailer. */
export function resolveTuiUsage(
  steps: unknown,
  modelUsage: readonly TuiReceiptUsageLine[] | null | undefined,
): TuiAgentUsageReport {
  const fromSteps = collectTuiAgentUsage(steps)
  const stepTokens = fromSteps.rows.reduce((total, row) => total + row.inputTokens + row.outputTokens, 0)
  if (stepTokens > 0) return fromSteps
  const fromReceipt = tuiUsageFromReceipt(modelUsage)
  if (fromReceipt.rows.length === 0) return fromSteps
  return {
    rows: fromReceipt.rows,
    sessions: fromSteps.sessions,
    calls: Math.max(fromSteps.calls, fromReceipt.calls),
  }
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

export function socialShareClaim(receipt: {
  totalCost?: number | null
  singleFlagshipCost?: number | null
  savingsRatio?: number | null
} | null | undefined): SocialShareClaim | null {
  if (receipt?.totalCost == null || receipt.singleFlagshipCost == null) return null
  if (receipt.savingsRatio == null || receipt.savingsRatio <= 0) return null
  return {
    totalCost: receipt.totalCost,
    singleFlagshipCost: receipt.singleFlagshipCost,
    savingsRatio: receipt.savingsRatio,
  }
}

function busiestTierModel(stats: ProviderStatsShare, tier: 'economy' | 'regular'): string | null {
  let best: ProviderStatsModelShare | null = null
  for (const row of Object.values(stats.byModel ?? {})) {
    if (row.adaptiveTier !== tier || !row.model) continue
    if (!best || row.totalTokens > best.totalTokens) best = row
  }
  return best?.model ?? null
}

/** At most three proof lines: economy model, regular model, TUI session tokens. */
export function socialEvidenceLines(stats: ProviderStatsShare, localeInput?: string | null): string[] {
  const locale = providerStatsShareLocale(localeInput)
  const lines: string[] = []
  const economy = busiestTierModel(stats, 'economy')
  const regular = busiestTierModel(stats, 'regular')
  if (economy) lines.push(shareText(locale, 'economyLine', { model: economy }))
  if (regular) lines.push(shareText(locale, 'regularLine', { model: regular }))
  const tuiTokens = (stats.tuiAgents ?? []).reduce((total, row) => total + row.inputTokens + row.outputTokens, 0)
  if (tuiTokens > 0) {
    lines.push(shareText(locale, 'tuiTokenLine', { tokens: formatProviderStatsTokens(tuiTokens, locale) }))
  }
  return lines.slice(0, 3)
}

export function socialClaimLine(claim: SocialShareClaim, localeInput?: string | null): string {
  const locale = providerStatsShareLocale(localeInput)
  return shareText(locale, 'claim', {
    total: claim.totalCost.toFixed(2),
    flagship: claim.singleFlagshipCost.toFixed(2),
    percent: Math.round(claim.savingsRatio * 100),
  })
}

function appendSocialCaption(lines: string[], stats: ProviderStatsShare, locale: Locale) {
  const claim = stats.claim
  if (!claim || claim.savingsRatio <= 0) {
    lines.push(shareText(locale, 'notCheaper'))
    return
  }
  lines.push(socialClaimLine(claim, locale), '')
  for (const line of socialEvidenceLines(stats, locale)) lines.push(`- ${line}`)
  if (stats.taskId) {
    lines.push('', shareText(locale, 'task', { taskId: stats.taskId }))
  }
}

export function renderProviderStatsMarkdown(stats: ProviderStatsShare, localeInput?: string | null): string {
  const locale = providerStatsShareLocale(localeInput)
  const lines: string[] = []
  appendSocialCaption(lines, stats, locale)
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

function wrapText(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string[] {
  const lines: string[] = []
  let line = ''
  for (const char of text) {
    const next = line + char
    if (line && ctx.measureText(next).width > maxWidth) {
      lines.push(line)
      line = char.trim() === '' ? '' : char
    } else {
      line = next
    }
  }
  if (line) lines.push(line)
  return lines.length > 0 ? lines : ['']
}

/** Portrait card. The savings sentence stays inside the top 600px. */
export function drawProviderStatsCard(stats: ProviderStatsShare, localeInput?: string | null): HTMLCanvasElement {
  const locale = providerStatsShareLocale(localeInput)
  const canvas = document.createElement('canvas')
  canvas.width = CARD_W
  canvas.height = CARD_H
  const ctx = canvas.getContext('2d')
  if (!ctx) return canvas

  ctx.fillStyle = '#10140f'
  ctx.fillRect(0, 0, CARD_W, CARD_H)
  roundRect(ctx, 28, 28, CARD_W - 56, CARD_H - 56, 28)
  ctx.fillStyle = '#171d16'
  ctx.fill()
  ctx.strokeStyle = '#c6f135'
  ctx.lineWidth = 3
  ctx.stroke()

  ctx.fillStyle = '#c6f135'
  ctx.font = canvasFont(700, 22)
  ctx.fillText('OPENDUCK', 72, 110)
  ctx.fillStyle = '#9aa392'
  ctx.font = canvasFont(600, 22)
  ctx.fillText(shareText(locale, 'brand'), 250, 110)

  const claim = stats.claim
  const headline = claim && claim.savingsRatio > 0
    ? socialClaimLine(claim, locale)
    : shareText(locale, 'notCheaper')

  let fontSize = 58
  ctx.font = canvasFont(700, fontSize)
  let wrapped = wrapText(ctx, headline, CARD_W - 144)
  while (fontSize > 36 && wrapped.length > 3) {
    fontSize -= 4
    ctx.font = canvasFont(700, fontSize)
    wrapped = wrapText(ctx, headline, CARD_W - 144)
  }
  ctx.fillStyle = '#c6f135'
  ctx.font = canvasFont(700, fontSize)
  const lineHeight = Math.round(fontSize * 1.28)
  let y = 220
  for (const line of wrapped) {
    ctx.fillText(line, 72, y)
    y += lineHeight
  }

  const evidence = claim && claim.savingsRatio > 0 ? socialEvidenceLines(stats, locale) : []
  y += 56
  evidence.forEach((line) => {
    ctx.fillStyle = '#f4f7ef'
    ctx.font = canvasFont(700, 32)
    ctx.fillText(clipText(ctx, line, CARD_W - 144), 72, y)
    y += 78
  })

  ctx.fillStyle = '#9aa392'
  ctx.font = canvasFont(500, 22)
  const foot = stats.taskId ? stats.taskId : shareText(locale, 'footer')
  ctx.fillText(clipText(ctx, foot, CARD_W - 144), 72, CARD_H - 90)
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
