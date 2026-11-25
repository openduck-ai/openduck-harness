import assert from 'node:assert/strict'
import test from 'node:test'
import type { AppConfigDocument } from '@aaif/goose-hub-core'
import {
  QUOTA_ROUTER_CONFIG_KEYS,
  quotaRouterDraftFromDocument,
  quotaRouterEntriesToUpsert,
  quotaRouterModelOptions,
  quotaRouterProviderOptions,
  selectQuotaRouterProvider,
  validateQuotaRouterDraft,
} from './quotaRouterConfig.ts'
import type { ProviderConfigDraft } from './providerConfig.ts'
import { ConfigValidationError } from './configEditor.ts'

function makeDoc(
  entries: Array<{ key: string; value: string | number | boolean | null; fromEnv?: boolean }>,
): AppConfigDocument {
  return {
    configPath: '/tmp/config.yaml',
    entries: entries.map((entry) => ({
      key: entry.key,
      value: entry.value,
      fromEnv: entry.fromEnv ?? false,
    })),
    harness: {} as AppConfigDocument['harness'],
    judge: {} as AppConfigDocument['judge'],
  }
}

test('quotaRouterDraftFromDocument applies defaults and tracks fromEnv keys', () => {
  const doc = makeDoc([
    { key: QUOTA_ROUTER_CONFIG_KEYS.mode, value: 'pin:ark', fromEnv: true },
    { key: QUOTA_ROUTER_CONFIG_KEYS.secondaryRpm, value: '30' },
  ])
  const draft = quotaRouterDraftFromDocument(doc)
  assert.equal(draft.mode, 'pin:ark')
  assert.equal(draft.primaryProvider, 'ark')
  assert.equal(draft.secondaryRpm, '30')
  assert.equal(draft.readonlyOffloadPressure, '0.00')
  assert.equal(draft.auxiliaryOffloadPressure, '0.30')
  assert.equal(draft.mainLoopBoost, '0.20')
  assert.equal(draft.fromEnvKeys.has(QUOTA_ROUTER_CONFIG_KEYS.mode), true)
  assert.equal(draft.fromEnvKeys.has(QUOTA_ROUTER_CONFIG_KEYS.secondaryRpm), false)
})

test('validateQuotaRouterDraft validates pressure bands, RPM, poll interval, and mode', () => {
  const valid = quotaRouterDraftFromDocument(makeDoc([]))
  validateQuotaRouterDraft(valid)

  assert.throws(
    () => validateQuotaRouterDraft({ ...valid, mode: 'pin:' }),
    ConfigValidationError,
  )
  assert.throws(
    () => validateQuotaRouterDraft({ ...valid, softPressure: '0.90', tightPressure: '0.80' }),
    ConfigValidationError,
  )
  assert.throws(
    () => validateQuotaRouterDraft({ ...valid, secondarySoftRpm: '45', secondaryRpm: '40' }),
    ConfigValidationError,
  )
  assert.throws(
    () => validateQuotaRouterDraft({ ...valid, pollIntervalSeconds: '5' }),
    ConfigValidationError,
  )
  assert.throws(
    () => validateQuotaRouterDraft({ ...valid, readonlyOffloadPressure: '1.2' }),
    ConfigValidationError,
  )
})

test('quotaRouterEntriesToUpsert skips fromEnv keys and only emits changed entries', () => {
  const doc = makeDoc([
    { key: QUOTA_ROUTER_CONFIG_KEYS.mode, value: 'auto', fromEnv: true },
    { key: QUOTA_ROUTER_CONFIG_KEYS.secondaryRpm, value: '40' },
  ])
  const draft = {
    ...quotaRouterDraftFromDocument(doc),
    mode: 'pin:nvidia',
    secondaryRpm: '35',
  }
  const updates = quotaRouterEntriesToUpsert(draft, doc)
  assert.equal(
    updates.some((u) => u.key === QUOTA_ROUTER_CONFIG_KEYS.mode),
    false,
  )
  assert.deepEqual(
    updates.find((u) => u.key === QUOTA_ROUTER_CONFIG_KEYS.secondaryRpm),
    { key: QUOTA_ROUTER_CONFIG_KEYS.secondaryRpm, value: '35' },
  )
})

function makeProvidersDraft(): ProviderConfigDraft {
  return {
    selectionVersion: 2,
    majorProvider: 'ark',
    secondaryProvider: 'nvidia',
    majorModel: null,
    secondaryProviderModel: null,
    majorFileValue: null,
    majorFromEnv: false,
    secondaryFileValue: null,
    secondaryFromEnv: false,
    majorModelFileValue: null,
    majorModelEffective: null,
    majorModelFromEnv: false,
    majorModelSource: null,
    majorModelEffectiveProvider: null,
    secondaryModelFileValue: null,
    secondaryModelEffective: null,
    secondaryProviderModelFromEnv: false,
    secondaryModelSource: null,
    secondaryModelEffectiveProvider: null,
    modelFromEnv: false,
    fastModelFromEnv: false,
    secondaryModelFromEnv: false,
    availableProviders: ['openai', 'quota_router'],
    providers: [
      {
        name: 'ark',
        enabled: true,
        configured: true,
        model: 'doubao-seed-2.0-code',
        fastModel: '',
        secondaryModel: '',
        proxy: '',
        modelEnvValue: null,
        fastModelEnvValue: null,
        secondaryModelEnvValue: null,
        resolvedFastModel: '',
        fastModelUsesMain: true,
        suggestedFastModel: null,
        fileModel: '',
        fileFastModel: null,
        fileSecondaryModel: null,
        fileProxy: null,
        models: [
          { id: 'doubao-seed-2.0-code', name: 'Doubao Seed 2.0 Code', recommended: false },
          { id: 'doubao-pro', name: 'Doubao Pro', recommended: true },
        ],
        inventoryStatus: null,
        supportsRefresh: true,
        refreshing: false,
        lastUpdatedAt: null,
        lastRefreshError: null,
      },
      {
        name: 'quota_router',
        enabled: true,
        configured: true,
        model: 'auto',
        fastModel: '',
        secondaryModel: '',
        proxy: '',
        modelEnvValue: null,
        fastModelEnvValue: null,
        secondaryModelEnvValue: null,
        resolvedFastModel: '',
        fastModelUsesMain: true,
        suggestedFastModel: null,
        fileModel: '',
        fileFastModel: null,
        fileSecondaryModel: null,
        fileProxy: null,
        models: null,
        inventoryStatus: null,
        supportsRefresh: false,
        refreshing: false,
        lastUpdatedAt: null,
        lastRefreshError: null,
      },
      {
        name: 'nvidia',
        enabled: true,
        configured: true,
        model: 'z-ai/glm-4.7',
        fastModel: '',
        secondaryModel: '',
        proxy: '',
        modelEnvValue: null,
        fastModelEnvValue: null,
        secondaryModelEnvValue: null,
        resolvedFastModel: '',
        fastModelUsesMain: true,
        suggestedFastModel: null,
        fileModel: '',
        fileFastModel: null,
        fileSecondaryModel: null,
        fileProxy: null,
        models: [],
        inventoryStatus: null,
        supportsRefresh: false,
        refreshing: false,
        lastUpdatedAt: null,
        lastRefreshError: null,
      },
    ],
    proxies: [],
    modelDraftsByProvider: { major: {}, secondary: {} },
    dirty: false,
  }
}

test('quotaRouterProviderOptions excludes quota_router and sorts providers', () => {
  const providersDraft = makeProvidersDraft()
  assert.deepEqual(quotaRouterProviderOptions(providersDraft), ['ark', 'nvidia', 'openai'])
  assert.deepEqual(quotaRouterProviderOptions(null), [])
})

test('quotaRouterModelOptions returns default model plus sorted inventory for selected provider', () => {
  const providersDraft = makeProvidersDraft()
  assert.deepEqual(quotaRouterModelOptions(providersDraft, 'ark'), [
    { value: 'doubao-seed-2.0-code', label: 'Doubao Seed 2.0 Code (doubao-seed-2.0-code)' },
    { value: 'doubao-pro', label: 'Doubao Pro (doubao-pro)' },
  ])
  assert.deepEqual(quotaRouterModelOptions(providersDraft, 'nvidia'), [
    { value: 'z-ai/glm-4.7', label: 'z-ai/glm-4.7' },
  ])
  assert.deepEqual(quotaRouterModelOptions(providersDraft, 'openai'), [])
})

test('selectQuotaRouterProvider updates provider and auto-selects default model when needed', () => {
  const providersDraft = makeProvidersDraft()
  const draft = quotaRouterDraftFromDocument(makeDoc([]))
  const updated = selectQuotaRouterProvider(draft, 'primary', 'nvidia', providersDraft)
  assert.equal(updated.primaryProvider, 'nvidia')
  assert.equal(updated.primaryModel, 'z-ai/glm-4.7')
})
