import assert from 'node:assert/strict'
import test from 'node:test'
import type { QuotaRouterStatus } from '@aaif/goose-hub-core'
import {
  getHeaderQuotaDetails,
  getHeaderQuotaSummary,
  shouldShowHeaderQuota,
} from './headerQuota.ts'

function makeStatus(overrides: Partial<QuotaRouterStatus> = {}): QuotaRouterStatus {
  return {
    enabled: true,
    mode: 'auto',
    primaryId: 'ark',
    primaryModel: 'doubao-seed-2.0-code',
    secondaryId: 'nvidia',
    secondaryModel: 'z-ai/glm-4.7',
    primaryPressure: 0.25,
    primaryExhausted: false,
    primaryWeight: 0.9,
    secondaryWeight: 0.1,
    reason: 'healthy primary quota',
    stateFile: '/tmp/quota_state.json',
    primarySnapshot: {
      providerId: 'ark',
      planStatus: 'active',
      health: 'healthy',
      stale: false,
      fetchedAt: '2026-11-21T10:00:00Z',
      staleAfterSecs: 300,
      rawSummary: null,
      windows: [
        { name: '5h', usedRatio: 0.25, unit: 'percent' },
        { name: 'weekly', usedRatio: 0.125, unit: 'percent' },
      ],
    },
    secondaryRateLimit: {
      currentRpm: 3,
      rpmLimit: 40,
      softRpm: 34,
      hardRpm: 38,
    },
    refreshError: null,
    ...overrides,
  }
}

test('shouldShowHeaderQuota only returns true when connected and quota router is enabled', () => {
  assert.equal(shouldShowHeaderQuota(null, true), false)
  assert.equal(shouldShowHeaderQuota(undefined, true), false)
  assert.equal(shouldShowHeaderQuota(makeStatus({ enabled: false }), true), false)
  assert.equal(shouldShowHeaderQuota(makeStatus({ enabled: true }), false), false)
  assert.equal(shouldShowHeaderQuota(makeStatus({ enabled: true }), true), true)
})

test('getHeaderQuotaSummary computes healthy remaining percent, weights, and windows', () => {
  const summary = getHeaderQuotaSummary(makeStatus())
  assert.equal(summary.tone, 'ok')
  assert.equal(summary.primaryId, 'ark')
  assert.equal(summary.secondaryId, 'nvidia')
  assert.equal(summary.pressurePercent, 25)
  assert.equal(summary.remainingPercent, 75)
  assert.equal(summary.primaryWeightPercent, 90)
  assert.equal(summary.secondaryWeightPercent, 10)
  assert.equal(summary.hasSnapshot, true)
  assert.equal(summary.stale, false)
  assert.deepEqual(summary.windows, [
    { name: '5h', usedPercent: 25 },
    { name: 'weekly', usedPercent: 12.5 },
  ])
})

test('getHeaderQuotaSummary maps tight, exhausted, and missing/stale snapshots to expected tones', () => {
  assert.equal(
    getHeaderQuotaSummary(
      makeStatus({
        primaryPressure: 0.85,
        primarySnapshot: {
          providerId: 'ark',
          health: 'tight',
          stale: false,
          fetchedAt: '2026-11-21T10:00:00Z',
          staleAfterSecs: 300,
          windows: [],
        },
      }),
    ).tone,
    'tight',
  )

  assert.equal(
    getHeaderQuotaSummary(makeStatus({ primaryExhausted: true, primaryPressure: 0.95 })).tone,
    'exhausted',
  )

  const noSnap = getHeaderQuotaSummary(makeStatus({ primarySnapshot: null, primaryPressure: 0 }))
  assert.equal(noSnap.tone, 'unknown')
  assert.equal(noSnap.remainingPercent, null)
  assert.equal(noSnap.hasSnapshot, false)

  const staleSnap = getHeaderQuotaSummary(
    makeStatus({
      primarySnapshot: {
        providerId: 'ark',
        health: 'healthy',
        stale: true,
        fetchedAt: '2026-11-21T09:00:00Z',
        staleAfterSecs: 300,
        windows: [],
      },
    }),
  )
  assert.equal(staleSnap.tone, 'unknown')
  assert.equal(staleSnap.stale, true)
})

test('getHeaderQuotaSummary prefers primaryActualId when primaryId is adaptive', () => {
  const resolved = getHeaderQuotaSummary(
    makeStatus({
      primaryId: 'adaptive',
      primaryActualId: 'ark',
    }),
  )
  assert.equal(resolved.primaryId, 'ark')

  const fallback = getHeaderQuotaSummary(
    makeStatus({
      primaryId: 'adaptive',
      primaryActualId: '   ',
    }),
  )
  assert.equal(fallback.primaryId, 'adaptive')
})

test('getHeaderQuotaDetails returns models, thresholds, metadata, and window details', () => {
  const details = getHeaderQuotaDetails(
    makeStatus({
      primaryId: 'adaptive',
      primaryActualId: 'ark',
      refreshError: 'temporary probe timeout',
      primarySnapshot: {
        providerId: 'ark',
        planStatus: 'pro',
        health: 'healthy',
        stale: false,
        fetchedAt: '2026-11-21T10:00:00Z',
        staleAfterSecs: 300,
        rawSummary: '5h: 25% used',
        windows: [
          {
            name: '5h',
            usedRatio: 0.25,
            used: 250,
            limit: 1000,
            unit: 'requests',
            resetAt: '2026-11-21T15:00:00Z',
            windowSecs: 18000,
          },
        ],
      },
    }),
  )

  assert.equal(details.mode, 'auto')
  assert.equal(details.primaryConfiguredId, 'adaptive')
  assert.equal(details.primaryId, 'ark')
  assert.equal(details.primaryModel, 'doubao-seed-2.0-code')
  assert.equal(details.secondaryModel, 'z-ai/glm-4.7')
  assert.equal(details.planStatus, 'pro')
  assert.equal(details.fetchedAt, '2026-11-21T10:00:00Z')
  assert.equal(details.rawSummary, '5h: 25% used')
  assert.equal(details.refreshError, 'temporary probe timeout')
  assert.deepEqual(details.secondaryRpm, {
    currentRpm: 3,
    rpmLimit: 40,
    softRpm: 34,
    hardRpm: 38,
  })
  assert.deepEqual(details.windows, [
    {
      name: '5h',
      usedPercent: 25,
      remainingPercent: 75,
      used: 250,
      limit: 1000,
      unit: 'requests',
      resetAt: '2026-11-21T15:00:00Z',
      windowSecs: 18000,
    },
  ])
})
