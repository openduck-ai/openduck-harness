import type { QuotaRouterStatus } from '@aaif/goose-hub-core'

export type HeaderQuotaTone = 'ok' | 'tight' | 'exhausted' | 'unknown'

export interface HeaderQuotaWindowSummary {
  name: string
  usedPercent: number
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
