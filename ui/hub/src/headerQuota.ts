import type { QuotaRouterStatus } from '@aaif/goose-hub-core'

export type HeaderQuotaTone = 'ok' | 'tight' | 'exhausted' | 'unknown'

export interface HeaderQuotaWindowSummary {
  name: string
  usedPercent: number
}

export interface HeaderQuotaWindowDetail {
  name: string
  usedPercent: number
  remainingPercent: number
  used: number | null
  limit: number | null
  unit: string
  resetAt: string | null
  windowSecs: number | null
}

export interface HeaderQuotaSummary {
  tone: HeaderQuotaTone
  primaryId: string
  secondaryId: string
  pressurePercent: number
  remainingPercent: number | null
  primaryWeightPercent: number
  secondaryWeightPercent: number
  hasSnapshot: boolean
  stale: boolean
  health: string
  windows: HeaderQuotaWindowSummary[]
  secondaryRpm: {
    currentRpm: number
    rpmLimit: number
  }
}

export interface HeaderQuotaDetails extends Omit<HeaderQuotaSummary, 'windows'> {
  mode: string
  primaryConfiguredId: string
  primaryModel: string
  secondaryModel: string
  primaryExhausted: boolean
  reason: string
  planStatus: string | null
  fetchedAt: string | null
  staleAfterSecs: number | null
  rawSummary: string | null
  refreshError: string | null
  windows: HeaderQuotaWindowDetail[]
  secondaryRpm: {
    currentRpm: number
    rpmLimit: number
    softRpm: number
    hardRpm: number
  }
}

function clampRatio(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.min(1, Math.max(0, value))
}

export function shouldShowHeaderQuota(
  status: QuotaRouterStatus | null | undefined,
  isConnected: boolean,
): status is QuotaRouterStatus {
  return isConnected && Boolean(status && status.enabled)
}

export function getHeaderQuotaSummary(status: QuotaRouterStatus): HeaderQuotaSummary {
  const snapshot = status.primarySnapshot ?? null
  const hasSnapshot = snapshot !== null
  const stale = snapshot?.stale ?? false
  const health = (snapshot?.health ?? 'unknown').toLowerCase()
  const pressurePercent = Math.round(clampRatio(status.primaryPressure) * 100)
  const remainingPercent = hasSnapshot ? Math.max(0, 100 - pressurePercent) : null
  const primaryWeightPercent = Math.round(clampRatio(status.primaryWeight) * 100)
  const secondaryWeightPercent = Math.round(clampRatio(status.secondaryWeight) * 100)

  let tone: HeaderQuotaTone
  if (status.primaryExhausted || health === 'exhausted') {
    tone = 'exhausted'
  } else if (health === 'tight' || status.primaryPressure >= 0.8) {
    tone = 'tight'
  } else if (!hasSnapshot || stale || health === 'unknown') {
    tone = 'unknown'
  } else {
    tone = 'ok'
  }

  const windows = (snapshot?.windows ?? []).map((w) => ({
    name: w.name,
    usedPercent: Math.round(clampRatio(w.usedRatio) * 1000) / 10,
  }))

  return {
    tone,
    primaryId: status.primaryActualId?.trim() || status.primaryId,
    secondaryId: status.secondaryId,
    pressurePercent,
    remainingPercent,
    primaryWeightPercent,
    secondaryWeightPercent,
    hasSnapshot,
    stale,
    health,
    windows,
    secondaryRpm: {
      currentRpm: status.secondaryRateLimit.currentRpm,
      rpmLimit: status.secondaryRateLimit.rpmLimit,
    },
  }
}

export function getHeaderQuotaDetails(status: QuotaRouterStatus): HeaderQuotaDetails {
  const summary = getHeaderQuotaSummary(status)
  const snapshot = status.primarySnapshot ?? null
  const windows: HeaderQuotaWindowDetail[] = (snapshot?.windows ?? []).map((w) => {
    const usedPercent = Math.round(clampRatio(w.usedRatio) * 1000) / 10
    const remainingPercent = Math.round(Math.max(0, 100 - usedPercent) * 10) / 10
    return {
      name: w.name,
      usedPercent,
      remainingPercent,
      used: w.used ?? null,
      limit: w.limit ?? null,
      unit: w.unit,
      resetAt: w.resetAt ?? null,
      windowSecs: w.windowSecs ?? null,
    }
  })

  return {
    ...summary,
    mode: status.mode,
    primaryConfiguredId: status.primaryId,
    primaryModel: status.primaryModel,
    secondaryModel: status.secondaryModel,
    primaryExhausted: status.primaryExhausted,
    reason: status.reason,
    planStatus: snapshot?.planStatus ?? null,
    fetchedAt: snapshot?.fetchedAt ?? null,
    staleAfterSecs: snapshot?.staleAfterSecs ?? null,
    rawSummary: snapshot?.rawSummary ?? null,
    refreshError: status.refreshError ?? null,
    windows,
    secondaryRpm: {
      currentRpm: status.secondaryRateLimit.currentRpm,
      rpmLimit: status.secondaryRateLimit.rpmLimit,
      softRpm: status.secondaryRateLimit.softRpm,
      hardRpm: status.secondaryRateLimit.hardRpm,
    },
  }
}
