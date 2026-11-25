import type { AppConfigDocument } from '@aaif/goose-hub-core'
import { ConfigValidationError } from './configEditor.ts'
import { sortModelInventory, type ProviderConfigDraft } from './providerConfig.ts'

export const QUOTA_ROUTER_CONFIG_KEYS = {
  mode: 'QUOTA_ROUTER_MODE',
  primaryProvider: 'QUOTA_ROUTER_PRIMARY_PROVIDER',
  primaryModel: 'QUOTA_ROUTER_PRIMARY_MODEL',
  secondaryProvider: 'QUOTA_ROUTER_SECONDARY_PROVIDER',
  secondaryModel: 'QUOTA_ROUTER_SECONDARY_MODEL',
  primaryProbeType: 'QUOTA_ROUTER_PRIMARY_PROBE_TYPE',
  primaryProbeEndpoint: 'QUOTA_ROUTER_PRIMARY_PROBE_ENDPOINT',
  secondaryRpm: 'QUOTA_ROUTER_SECONDARY_RPM',
  secondarySoftRpm: 'QUOTA_ROUTER_SECONDARY_SOFT_RPM',
  secondaryHardRpm: 'QUOTA_ROUTER_SECONDARY_HARD_RPM',
  softPressure: 'QUOTA_ROUTER_SOFT_PRESSURE',
  tightPressure: 'QUOTA_ROUTER_TIGHT_PRESSURE',
  exhaustPressure: 'QUOTA_ROUTER_EXHAUST_PRESSURE',
  mainLoopBoost: 'QUOTA_ROUTER_MAIN_LOOP_BOOST',
  auxiliaryOffloadPressure: 'QUOTA_ROUTER_AUXILIARY_OFFLOAD_PRESSURE',
  readonlyOffloadPressure: 'QUOTA_ROUTER_READONLY_OFFLOAD_PRESSURE',
  pollIntervalSeconds: 'QUOTA_ROUTER_POLL_INTERVAL_SECONDS',
  stateFile: 'QUOTA_ROUTER_STATE_FILE',
} as const

export interface QuotaRouterDraft {
  mode: string
  primaryProvider: string
  primaryModel: string
  secondaryProvider: string
  secondaryModel: string
  primaryProbeType: string
  primaryProbeEndpoint: string
  secondaryRpm: string
  secondarySoftRpm: string
  secondaryHardRpm: string
  softPressure: string
  tightPressure: string
  exhaustPressure: string
  mainLoopBoost: string
  auxiliaryOffloadPressure: string
  readonlyOffloadPressure: string
  pollIntervalSeconds: string
  stateFile: string
  fromEnvKeys: ReadonlySet<string>
}

export interface QuotaRouterConfigUpdateItem {
  key: string
  value: string | null
}

function readEntryString(doc: AppConfigDocument, key: string, fallback = ''): string {
  const entry = doc.entries.find((item) => item.key === key)
  if (!entry || entry.value === null || entry.value === undefined) return fallback
  return String(entry.value)
}

export function quotaRouterDraftFromDocument(doc: AppConfigDocument): QuotaRouterDraft {
  const fromEnvKeys = new Set<string>()
  for (const key of Object.values(QUOTA_ROUTER_CONFIG_KEYS)) {
    if (doc.entries.find((item) => item.key === key)?.fromEnv) {
      fromEnvKeys.add(key)
    }
  }
  return {
    mode: readEntryString(doc, QUOTA_ROUTER_CONFIG_KEYS.mode, 'auto') || 'auto',
    primaryProvider: readEntryString(doc, QUOTA_ROUTER_CONFIG_KEYS.primaryProvider, 'ark'),
    primaryModel: readEntryString(
      doc,
      QUOTA_ROUTER_CONFIG_KEYS.primaryModel,
      'doubao-seed-2.0-code',
    ),
    secondaryProvider: readEntryString(doc, QUOTA_ROUTER_CONFIG_KEYS.secondaryProvider, 'nvidia'),
    secondaryModel: readEntryString(doc, QUOTA_ROUTER_CONFIG_KEYS.secondaryModel, 'z-ai/glm-4.7'),
    primaryProbeType: readEntryString(doc, QUOTA_ROUTER_CONFIG_KEYS.primaryProbeType, 'ark'),
    primaryProbeEndpoint: readEntryString(doc, QUOTA_ROUTER_CONFIG_KEYS.primaryProbeEndpoint, ''),
    secondaryRpm: readEntryString(doc, QUOTA_ROUTER_CONFIG_KEYS.secondaryRpm, '40'),
    secondarySoftRpm: readEntryString(doc, QUOTA_ROUTER_CONFIG_KEYS.secondarySoftRpm, '34'),
    secondaryHardRpm: readEntryString(doc, QUOTA_ROUTER_CONFIG_KEYS.secondaryHardRpm, '38'),
    softPressure: readEntryString(doc, QUOTA_ROUTER_CONFIG_KEYS.softPressure, '0.50'),
    tightPressure: readEntryString(doc, QUOTA_ROUTER_CONFIG_KEYS.tightPressure, '0.80'),
    exhaustPressure: readEntryString(doc, QUOTA_ROUTER_CONFIG_KEYS.exhaustPressure, '0.92'),
    mainLoopBoost: readEntryString(doc, QUOTA_ROUTER_CONFIG_KEYS.mainLoopBoost, '0.20'),
    auxiliaryOffloadPressure: readEntryString(
      doc,
      QUOTA_ROUTER_CONFIG_KEYS.auxiliaryOffloadPressure,
      '0.30',
    ),
    readonlyOffloadPressure: readEntryString(
      doc,
      QUOTA_ROUTER_CONFIG_KEYS.readonlyOffloadPressure,
      '0.00',
    ),
    pollIntervalSeconds: readEntryString(
      doc,
      QUOTA_ROUTER_CONFIG_KEYS.pollIntervalSeconds,
      '90',
    ),
    stateFile: readEntryString(doc, QUOTA_ROUTER_CONFIG_KEYS.stateFile, ''),
    fromEnvKeys,
  }
}

export function validateQuotaRouterDraft(draft: QuotaRouterDraft): void {
  const mode = draft.mode.trim()
  if (mode !== 'auto' && (!mode.startsWith('pin:') || mode.length <= 4)) {
    throw new ConfigValidationError('config.quotaRouter.invalidMode')
  }
  if (!draft.primaryProvider.trim() || !draft.primaryModel.trim()) {
    throw new ConfigValidationError('config.quotaRouter.primaryRequired')
  }
  if (!draft.secondaryProvider.trim() || !draft.secondaryModel.trim()) {
    throw new ConfigValidationError('config.quotaRouter.secondaryRequired')
  }

  const soft = Number(draft.softPressure.trim())
  const tight = Number(draft.tightPressure.trim())
  const exhaust = Number(draft.exhaustPressure.trim())
  if (
    Number.isNaN(soft) ||
    Number.isNaN(tight) ||
    Number.isNaN(exhaust) ||
    soft <= 0 ||
    soft >= tight ||
    tight >= exhaust ||
    exhaust > 1
  ) {
    throw new ConfigValidationError('config.quotaRouter.invalidPressure')
  }

  const mainLoopBoost = Number(draft.mainLoopBoost.trim())
  const auxiliaryOffload = Number(draft.auxiliaryOffloadPressure.trim())
  const readonlyOffload = Number(draft.readonlyOffloadPressure.trim())
  for (const ratio of [mainLoopBoost, auxiliaryOffload, readonlyOffload]) {
    if (Number.isNaN(ratio) || ratio < 0 || ratio > 1) {
      throw new ConfigValidationError('config.quotaRouter.invalidPolicyRatio')
    }
  }

  const rpm = Number(draft.secondaryRpm.trim())
  const softRpm = Number(draft.secondarySoftRpm.trim())
  const hardRpm = Number(draft.secondaryHardRpm.trim())
  if (
    !Number.isInteger(rpm) ||
    !Number.isInteger(softRpm) ||
    !Number.isInteger(hardRpm) ||
    rpm < 1 ||
    softRpm < 1 ||
    softRpm > hardRpm ||
    hardRpm > rpm
  ) {
    throw new ConfigValidationError('config.quotaRouter.invalidRpm')
  }

  const poll = Number(draft.pollIntervalSeconds.trim())
  if (!Number.isInteger(poll) || poll < 10) {
    throw new ConfigValidationError('config.quotaRouter.invalidPollInterval')
  }
}

export function quotaRouterEntriesToUpsert(
  draft: QuotaRouterDraft,
  doc: AppConfigDocument,
): QuotaRouterConfigUpdateItem[] {
  const desired: Array<[string, string | null]> = [
    [QUOTA_ROUTER_CONFIG_KEYS.mode, draft.mode.trim() || 'auto'],
    [QUOTA_ROUTER_CONFIG_KEYS.primaryProvider, draft.primaryProvider.trim() || null],
    [QUOTA_ROUTER_CONFIG_KEYS.primaryModel, draft.primaryModel.trim() || null],
    [QUOTA_ROUTER_CONFIG_KEYS.secondaryProvider, draft.secondaryProvider.trim() || null],
    [QUOTA_ROUTER_CONFIG_KEYS.secondaryModel, draft.secondaryModel.trim() || null],
    [QUOTA_ROUTER_CONFIG_KEYS.primaryProbeType, draft.primaryProbeType.trim() || 'ark'],
    [QUOTA_ROUTER_CONFIG_KEYS.primaryProbeEndpoint, draft.primaryProbeEndpoint.trim() || null],
    [QUOTA_ROUTER_CONFIG_KEYS.secondaryRpm, draft.secondaryRpm.trim() || '40'],
    [QUOTA_ROUTER_CONFIG_KEYS.secondarySoftRpm, draft.secondarySoftRpm.trim() || '34'],
    [QUOTA_ROUTER_CONFIG_KEYS.secondaryHardRpm, draft.secondaryHardRpm.trim() || '38'],
    [QUOTA_ROUTER_CONFIG_KEYS.softPressure, draft.softPressure.trim() || '0.50'],
    [QUOTA_ROUTER_CONFIG_KEYS.tightPressure, draft.tightPressure.trim() || '0.80'],
    [QUOTA_ROUTER_CONFIG_KEYS.exhaustPressure, draft.exhaustPressure.trim() || '0.92'],
    [QUOTA_ROUTER_CONFIG_KEYS.mainLoopBoost, draft.mainLoopBoost.trim() || '0.20'],
    [
      QUOTA_ROUTER_CONFIG_KEYS.auxiliaryOffloadPressure,
      draft.auxiliaryOffloadPressure.trim() || '0.30',
    ],
    [
      QUOTA_ROUTER_CONFIG_KEYS.readonlyOffloadPressure,
      draft.readonlyOffloadPressure.trim() || '0.00',
    ],
    [QUOTA_ROUTER_CONFIG_KEYS.pollIntervalSeconds, draft.pollIntervalSeconds.trim() || '90'],
    [QUOTA_ROUTER_CONFIG_KEYS.stateFile, draft.stateFile.trim() || null],
  ]

  const updates: QuotaRouterConfigUpdateItem[] = []
  for (const [key, nextVal] of desired) {
    if (draft.fromEnvKeys.has(key)) continue
    const existing = doc.entries.find((item) => item.key === key)
    const prevVal =
      existing && existing.value !== null && existing.value !== undefined
        ? String(existing.value)
        : null
    if (nextVal !== prevVal) {
      updates.push({ key, value: nextVal })
    }
  }
  return updates
}

export interface QuotaRouterModelOption {
  value: string
  label: string
}

export function quotaRouterProviderOptions(
  providersDraft: ProviderConfigDraft | null,
): string[] {
  if (!providersDraft) return []
  const names = new Set<string>()
  for (const row of providersDraft.providers) {
    if (row.name !== 'quota_router') names.add(row.name)
  }
  for (const name of providersDraft.availableProviders) {
    if (name !== 'quota_router') names.add(name)
  }
  return Array.from(names).sort()
}

export function quotaRouterModelOptions(
  providersDraft: ProviderConfigDraft | null,
  providerName: string,
): QuotaRouterModelOption[] {
  if (!providersDraft) return []
  const target = providerName.trim()
  if (!target) return []
  const row = providersDraft.providers.find((provider) => provider.name === target)
  if (!row) return []

  const seen = new Set<string>()
  const options: QuotaRouterModelOption[] = []
  const add = (modelId: string, modelName?: string | null) => {
    const id = modelId.trim()
    if (!id || seen.has(id)) return
    seen.add(id)
    const display = modelName?.trim() && modelName.trim() !== id ? `${modelName.trim()} (${id})` : id
    options.push({ value: id, label: display })
  }

  if (row.model.trim()) {
    const defaultEntry = (row.models ?? []).find((m) => m.id.trim() === row.model.trim())
    add(row.model, defaultEntry?.name)
  }
  for (const model of sortModelInventory(row.models ?? [])) {
    add(model.id, model.name)
  }

  return options
}

export function selectQuotaRouterProvider(
  draft: QuotaRouterDraft,
  target: 'primary' | 'secondary',
  nextProvider: string,
  providersDraft: ProviderConfigDraft | null,
): QuotaRouterDraft {
  const providerKey = target === 'primary' ? 'primaryProvider' : 'secondaryProvider'
  const modelKey = target === 'primary' ? 'primaryModel' : 'secondaryModel'
  const modelOptions = quotaRouterModelOptions(providersDraft, nextProvider)
  const currentModel = draft[modelKey].trim()
  const keepsCurrentModel = currentModel !== '' && modelOptions.some((opt) => opt.value === currentModel)
  const nextModel = keepsCurrentModel
    ? draft[modelKey]
    : (modelOptions[0]?.value ?? draft[modelKey])

  return {
    ...draft,
    [providerKey]: nextProvider,
    [modelKey]: nextModel,
  }
}
