import type {
  RequestPermissionRequest,
  ToolCallStatus,
  ToolKind,
} from '@agentclientprotocol/sdk'

export type ProjectKind = 'software' | 'docs' | 'automation' | 'other'
export type ProjectStatus = 'active' | 'paused' | 'archived'

export interface Project {
  slug: string
  title: string
  description: string
  path: string
  workingDirs: string[]
  kind: ProjectKind
  language?: string
  status: ProjectStatus
  tags: string[]
  emailRecipients?: string[]
  notes: string
  sourcePath: string
  lastActivityAt?: string | null
}

export interface InsightEntry {
  name: string
  kind: 'dir' | 'file'
}

export interface GitInsight {
  isRepo: boolean
  branch?: string
  dirty?: boolean
  ahead?: number
  behind?: number
  changed?: number
  lastCommit?: { sha: string; subject: string; at: string }
}

export interface SessionSummary {
  id: string
  name: string
  updatedAt: string
  sessionType: string
}

export interface JobRun {
  id: string
  jobId: string
  projectId?: string | null
  sessionId?: string | null
  trigger: string
  status: string
  startedAt: string
  finishedAt?: string | null
  error?: string | null
  durationMs?: number | null
}

export interface ProjectInsight {
  exists: boolean
  entryCount: number
  entries: InsightEntry[]
  truncated: boolean
  git?: GitInsight
}

export interface ProjectInsightResponse {
  insight: ProjectInsight
  recents?: {
    sessions: SessionSummary[]
    jobRuns: JobRun[]
  }
}

export interface ProjectDetail {
  project: Project
  insight: ProjectInsight
  recents?: {
    sessions: SessionSummary[]
    jobRuns: JobRun[]
  }
}

export interface ProjectInput {
  slug: string
  title?: string
  description: string
  path: string
  kind: ProjectKind
  language?: string
  status: ProjectStatus
  tags: string[]
  emailRecipients?: string[]
  notes: string
  allowUntrustedPath?: boolean
}

export interface ProjectRoot {
  path: string
  name: string
  available: boolean
}

export interface ProjectDirectory {
  name: string
  path: string
}

export type ConfigScalar = string | number | boolean

export interface ConfigField {
  value: string | null
  fromEnv: boolean
}

export interface ConfigEntry {
  key: string
  value: ConfigScalar
  fromEnv: boolean
}

export interface HarnessField<T> {
  value: T | null
  fromEnv: boolean
}

export interface HarnessSettingsView {
  maxTurns: HarnessField<number>
  stagnationThreshold: HarnessField<number>
  explorationBudget: HarnessField<number>
  periodicReviewInterval: HarnessField<number>
  circuitBreakerEnabled: HarnessField<boolean>
}

export interface HarnessSettingsUpdate {
  maxTurns: number | null
  stagnationThreshold: number | null
  explorationBudget: number | null
  periodicReviewInterval: number | null
  circuitBreakerEnabled: boolean | null
}

export interface TuiAgentProxyRow {
  agent: string
  httpsProxy: string | null
}

export interface TuiAgentProxyDocument {
  agents: TuiAgentProxyRow[]
}

export interface JudgePoint {
  id: string
  mode: string
}

export interface JudgeSettingsView {
  configured: boolean
  provider: string
  endpoint: string
  timeoutMs: number
  fallbackOnError: boolean
  points: JudgePoint[]
}

export interface JudgeSettingsUpdate {
  provider: string
  endpoint: string
  timeoutMs: number
  fallbackOnError: boolean
  points: JudgePoint[]
}

export interface AppConfigDocument {
  provider: ConfigField
  model: ConfigField
  mode: ConfigField
  harness: HarnessSettingsView
  judge: JudgeSettingsView
  entries: ConfigEntry[]
}

export interface ProviderSelectorField {
  value: string | null
  fileValue: string | null
  fromEnv: boolean
}

export type RoleModelSource =
  | 'environment'
  | 'role'
  | 'providerDefault'
  | 'legacy'
  | 'unset'

export interface RoleModelField {
  value: string | null
  fileValue: string | null
  fromEnv: boolean
  source: RoleModelSource
}

export type ProviderInventoryStatus = 'ready' | 'stale' | 'neverFetched' | 'unsupported'

export interface ModelDiscount {
  label: string
  rate?: number | null
  discountedInputCost?: number | null
  discountedOutputCost?: number | null
  startsAt?: string | null
  endsAt?: string | null
  timeWindow?: string | null
  scope?: string | null
}

export interface ProviderModelOption {
  id: string
  name: string
  recommended?: boolean
  /** USD per million input tokens. */
  inputCost?: number | null
  /** USD per million output tokens. */
  outputCost?: number | null
  /** Limited-time discount or promotional pricing metadata. */
  discount?: ModelDiscount | null
}

export interface ProviderDetail {
  name: string
  enabled: boolean
  configured: boolean
  model: string
  modelEnvValue: string | null
  fastModel: string | null
  fastModelEnvValue: string | null
  secondaryModel: string | null
  secondaryModelEnvValue: string | null
  resolvedFastModel: string
  fastModelUsesMain: boolean
  suggestedFastModel: string | null
  proxy?: string | null
  models?: ProviderModelOption[] | null
  inventoryStatus?: ProviderInventoryStatus | null
  supportsRefresh?: boolean | null
  refreshing?: boolean | null
  lastUpdatedAt?: string | null
  lastRefreshError?: string | null
}

export interface ProxyItem {
  id: string
  url: string
  description?: string | null
}

export interface ProxiesConfigResponse {
  proxies: ProxyItem[]
}

export interface ProxiesConfigPutBody {
  proxies: ProxyItem[]
}

export interface ProvidersConfigResponse {
  selectionVersion?: 2
  majorProvider: ProviderSelectorField
  secondaryProvider: ProviderSelectorField
  majorModel?: RoleModelField
  secondaryProviderModel?: RoleModelField
  modelFromEnv: boolean
  fastModelFromEnv: boolean
  secondaryModelFromEnv: boolean
  availableProviders: string[]
  providers: ProviderDetail[]
  proxies?: ProxyItem[]
}

export interface ProviderEntryPutItem {
  name: string
  enabled: boolean
  model: string
  fastModel: string | null
  secondaryModel: string | null
  proxy?: string | null
}

export interface ProviderConfigPutBodyV1 {
  majorProvider: string | null
  secondaryProvider: string | null
  providers: ProviderEntryPutItem[]
}

/** Omitted `model` keeps the stored default. `""` clears it. `null` is rejected. */
export interface ProviderEntryPutItemV2 {
  name: string
  enabled: boolean
  model?: string
  fastModel: string | null
  secondaryModel: string | null
  proxy: string | null
}

export interface ProviderConfigPutBodyV2 {
  selectionVersion: 2
  majorProvider: string | null
  majorModel: string | null
  secondaryProvider: string | null
  secondaryProviderModel: string | null
  providers: ProviderEntryPutItemV2[]
}

export type ProviderConfigPutBody = ProviderConfigPutBodyV1 | ProviderConfigPutBodyV2

export interface ProviderModelRefreshSkip {
  providerId: string
  reason: string
}

export interface ProviderModelsRefreshResponse {
  started: string[]
  skipped: ProviderModelRefreshSkip[]
}

export interface Job {
  id: string
  source: string
  cron: string
  lastRun?: string | null
  currentlyRunning: boolean
  paused: boolean
  currentSessionId?: string | null
  processStartTime?: string | null
  projectId?: string | null
  workingDir?: string | null
  recipe?: {
    version?: string
    title?: string
    description?: string
    prompt?: string
  } | null
  nextRunAt?: string | null
}

export interface CreateJobInput {
  id: string
  cron: string
  recipe: {
    version: string
    title: string
    description: string
    prompt: string
  }
}

export type PermissionAction =
  | 'allow_once'
  | 'always_allow'
  | 'deny_once'
  | 'always_deny'
  | 'cancel'

export type ChatRole = 'user' | 'assistant' | 'system'

export type ToolCallEntry = {
  toolCallId: string
  title: string
  status: ToolCallStatus
  kind?: ToolKind
  summary?: string
}

export type ChatMessage = {
  id: string
  role: ChatRole
  text: string
  streaming?: boolean
  toolCalls?: ToolCallEntry[]
}

export type PendingPermission = {
  key: string
  request: RequestPermissionRequest
}

export interface ProjectFileEntry {
  name: string
  path: string
  kind: 'dir' | 'file'
  size?: number
  modifiedAt?: string
  extension?: string
}

export interface FileListResponse {
  currentPath: string
  parentPath?: string | null
  entries: ProjectFileEntry[]
}

export interface FileSearchResponse {
  query: string
  entries: ProjectFileEntry[]
}

export interface FileContentResponse {
  path: string
  content: string
  size: number
  isBinary: boolean
}

export interface CreateFileInput {
  path: string
  kind: 'dir' | 'file'
  content?: string
}

export interface RenameFileInput {
  oldPath: string
  newPath: string
}

export interface ExecCommandInput {
  command: string
  cwd?: string
  timeoutSecs?: number
}

export interface ExecCommandOutput {
  stdout: string
  stderr: string
  exitCode: number | null
  success: boolean
  durationMs: number
  cwd: string
}

export type AgentCliKind = 'agy' | 'grok' | 'codex' | 'claude' | 'custom'

export interface TuiSessionState {
  status: 'initializing' | 'idle_prompt' | 'working' | 'waiting_approval' | 'exited'
  statusLine?: string
  promptSnippet?: string
  exitCode?: number
}

export interface TuiSessionSummary {
  sessionId: string
  kind: AgentCliKind
  pid?: number
  cwd: string
  model?: string
  activeModel?: string
  currentModel?: string
  state: TuiSessionState
  attachCommand: string
  createdAtUnixSecs: number
  lastActivityUnixSecs?: number
  exitedAtUnixSecs?: number
  screenPreview?: string
}

export type TuiModelSource = 'static_fallback' | 'dynamic_loader' | 'custom'

export interface TuiCatalogModelEntry {
  id: string
  displayName?: string
  display_name?: string
  description?: string | null
  isDefault?: boolean
  is_default?: boolean
  source?: TuiModelSource
}

export interface TuiAgentModelCatalog {
  agent: string
  models: TuiCatalogModelEntry[]
  defaultModel?: string | null
  default_model?: string | null
  discoveryCommand?: string | null
  discovery_command?: string | null
  cliDiscoveryCommand?: string | null
  cli_discovery_command?: string | null
  supportsFreeText?: boolean
  supports_free_text?: boolean
  isFallback?: boolean
  is_fallback?: boolean
  cachedAtUnixSecs?: number
  cached_at_unix_secs?: number
}

export interface SwitchTuiSessionModelInput {
  model: string
}

export interface SwitchTuiSessionModelResult {
  success: boolean
  activeModel?: string
  error?: string
  message?: string
}

export interface StartTuiSessionInput {
  agent: AgentCliKind
  cwd?: string
  model?: string
  effort?: string
  autoApprove?: boolean
  resumeId?: string
  initialPrompt?: string
  sessionId?: string
  extraArgs?: string[]
  proxyMode?: string
  proxyId?: string
  httpsProxy?: string
  accountId?: string
  idleTimeoutMins?: number
  exitedRetentionMins?: number
}

export interface PromptTuiSessionInput {
  prompt: string
  wait?: boolean
  timeoutSecs?: number
}

export interface TuiTurnResult {
  sessionId: string
  agent: AgentCliKind
  state: TuiSessionState
  response: string
  screenSnapshot: string
  extractionSource: string
  durationMs: number
  attachCommand: string
}

export interface GitFileChange {
  path: string
  originalPath?: string
  indexStatus: string
  worktreeStatus: string
  staged: boolean
  unstaged: boolean
  untracked: boolean
  conflict: boolean
}

export interface GitStatusResponse {
  isRepo: boolean
  branch?: string
  detached: boolean
  ahead: number
  behind: number
  files: GitFileChange[]
}

export interface GitRepositoryEntry {
  path: string
  status: GitStatusResponse
  custom?: boolean
  statusError?: string
}

export interface GitRepositoriesResponse {
  repositories: GitRepositoryEntry[]
}

export interface AddGitRepositoryRequest {
  path: string
  allowUntrustedPath?: boolean
}

export interface AddGitRepositoryResponse {
  repository: GitRepositoryEntry
}

export type GitRepositoryActionType = 'pull' | 'commit' | 'push'

export interface GitRepositoryActionRequest {
  path: string
  action: GitRepositoryActionType
  message?: string
  paths?: string[]
}

export interface GitRepositoryActionResponse {
  success: boolean
  action: GitRepositoryActionType
  path: string
  message?: string
  commit?: GitCommitResponse
  status?: GitStatusResponse
}

export interface GitCommitEntry {
  sha: string
  shortSha: string
  parents: string[]
  authorName: string
  authorEmail: string
  authoredAt: string
  subject: string
  refs: string[]
}

export interface GitLogResponse {
  isRepo: boolean
  head?: string
  branch?: string
  detached: boolean
  commits: GitCommitEntry[]
  truncated: boolean
}

export interface GitDiffResponse {
  path: string
  staged: boolean
  diff: string
  truncated: boolean
}

export interface GitShowResponse {
  commit: GitCommitEntry
  body: string
  diff: string
  truncated: boolean
}

export interface GitCommitResponse {
  sha: string
  subject: string
}

export interface GitCommitMessageResponse {
  message: string
  source: 'model' | 'heuristic' | string
}

// ---------------- Harness Types ----------------

export type HarnessRunStatus =
  | 'success'
  | 'failure'
  | 'timeout'
  | 'error'
  | 'running'
  | 'cancelled'
  | 'skipped'
  | string

export interface HarnessTaskSpec {
  id: string
  dataset: string
  repo?: string | null
  baseCommit?: string | null
  problemStatement: string
  environment?: {
    baseImage?: string | null
    setupCommands: string[]
    envVars: Record<string, string>
  }
  maxTurns?: number
  timeoutSeconds?: number
}

export interface HarnessVerificationResult {
  passed: boolean
  verifierType: string
  stdout?: string | null
  stderr?: string | null
  details?: Record<string, unknown>
}

export interface HarnessTaskResult {
  taskId: string
  dataset: string
  status: HarnessRunStatus
  passed: boolean
  stepCount: number
  toolCallsCount: number
  durationMs: number
  verification?: HarnessVerificationResult | null
  error?: string | null
}

export interface HarnessEvalMetrics {
  totalTasks: number
  passedTasks: number
  failedTasks: number
  errorTasks: number
  passRate: number
  avgDurationMs: number
  avgSteps: number
  totalToolCalls: number
}

export interface HarnessEvaluationReport {
  suiteName: string
  policyName: string
  startedAt: string
  completedAt: string
  metrics: HarnessEvalMetrics
  taskResults: HarnessTaskResult[]
  metadata: Record<string, string>
}

export interface HarnessReportSummary {
  id: string
  fileName: string
  path: string
  suiteName: string
  timestamp: string
  totalTasks: number
  passedTasks: number
  failedTasks: number
  passRate: number
  avgDurationMs: number
  totalToolCalls: number
}

export interface HarnessCassetteFrame {
  key: string
  query: string
  response: string
  isTool: boolean
  timestamp: string
}

export interface HarnessCassetteSummary {
  name: string
  fileName: string
  path: string
  createdAt: string
  frameCount: number
  taskId?: string | null
  problemStatement?: string | null
}

export interface HarnessCassetteDetail {
  name: string
  createdAt: string
  taskSpec?: HarnessTaskSpec | null
  frames: Record<string, HarnessCassetteFrame>
}

export interface ActiveRuleSummary {
  name: string
  description?: string
  global: boolean
  path: string
}

export interface TokenUsageSummary {
  inputTokens?: number
  outputTokens?: number
  totalTokens?: number
}

export interface NetworkTiming {
  dnsMs?: number | null
  tcpConnectMs?: number | null
  tlsHandshakeMs?: number | null
  connectionMs: number
  connectionReused: boolean
  sendMs: number
  waitMs: number
  receiveMs: number
  totalMs: number
}

export interface ProviderCallRecord {
  provider: string
  model: string
  latencyMs: number
  success: boolean
  error?: string | null
  tokenUsage?: TokenUsageSummary | null
  cost?: number | null
  retryAttempt?: number | null
  retryReason?: string | null
  isSecondary?: boolean | null
  networkTiming?: NetworkTiming | null
  adaptiveTier?: string | null
}

export interface ProviderCallStats {
  provider: string
  model?: string | null
  adaptiveTier?: string | null
  totalCalls: number
  successfulCalls: number
  failedCalls: number
  totalDurationMs: number
  avgDurationMs: number
  inputTokens: number
  outputTokens: number
  totalTokens: number
  totalCost?: number | null
  retries: number
  errors: string[]
  avgConnectionMs?: number | null
  avgSendMs?: number | null
  avgWaitMs?: number | null
  avgReceiveMs?: number | null
}

export interface TaskProviderStats {
  totalCalls: number
  successfulCalls: number
  failedCalls: number
  totalRetries: number
  totalDurationMs: number
  avgDurationMs: number
  inputTokens: number
  outputTokens: number
  totalTokens: number
  totalCost?: number | null
  avgConnectionMs?: number | null
  avgSendMs?: number | null
  avgWaitMs?: number | null
  avgReceiveMs?: number | null
  byProvider: Record<string, ProviderCallStats>
  byModel?: Record<string, ProviderCallStats>
}

export interface HarnessJudgmentRecord {
  point: string
  mode: 'off' | 'shadow' | 'active'
  stateDigest?: string
  questionType?: string
  criteria?: Record<string, string>
  verdict: {
    kind: string
    value?: number
    threshold?: number
    triggered?: boolean
    selected?: string
    reason?: string
    message?: string
  }
  confidence?: number
  probabilities?: Record<string, number>
  latencyMs: number
  timestamp: string
}

export interface HarnessTrajectoryStep {
  stepIndex: number
  timestamp: string
  agentAction: unknown
  toolResults?: unknown[]
  durationMs: number
  tokenUsage?: TokenUsageSummary | null
  llmRequest?: Record<string, unknown> | null
  llmResponse?: Record<string, unknown> | null
  judgments?: HarnessJudgmentRecord[]
  providerCalls?: ProviderCallRecord[] | null
}

export interface HarnessTrajectoryRecord {
  taskId: string
  policyName: string
  startedAt: string
  completedAt?: string | null
  steps: HarnessTrajectoryStep[]
  finalStatus?: HarnessRunStatus | null
  systemPrompt?: string | null
  activeRules?: ActiveRuleSummary[] | null
  providerStats?: TaskProviderStats | null
}

export interface HarnessJobActivity {
  phase: 'starting' | 'thinking' | 'tool' | 'answer' | 'waiting' | string
  toolName?: string | null
  toolArguments?: Record<string, unknown> | null
  detail?: string | null
}

export interface HarnessActiveJob {
  jobId: string
  taskId: string
  jobType: string
  description: string
  startedAt: string
  currentStatus: string
  provider?: string | null
  model?: string | null
  projectSlug?: string | null
  stepCount?: number | null
  activity?: HarnessJobActivity | null
}

export interface HarnessHistorySummary {
  id: string
  fileName: string
  taskId: string
  taskName?: string | null
  jobType: string
  status: HarnessRunStatus
  stepCount: number
  toolCallsCount: number
  durationMs: number
  finalAnswer?: string | null
  startedAt: string
  recordedCassettePath?: string | null
  projectSlug?: string | null
  error?: string | null
  continuable?: boolean
  progressSummary?: string | null
  resumeSubtaskId?: string | null
  resumeSubtaskTitle?: string | null
  providerStats?: TaskProviderStats | null
}

export interface HarnessHistoryPageResponse {
  items: HarnessHistorySummary[]
  pagination: HarnessPagination
}

export type HarnessHistoryResponse = HarnessHistorySummary[] | HarnessHistoryPageResponse

export interface ApiOptions {
  timeoutMs?: number | null
  historyTimeoutMs?: number | null
}

export interface ContinuationCheckpoint {
  taskId: string
  sourceJobId?: string
  createdAt: string
  stopReason: string
  error?: string | null
  compactedSummary: string
  completedSubtasks: Array<{
    subtaskId: string
    title: string
    status: HarnessRunStatus
    modifiedFiles: string[]
    summary: string
    stepCount: number
    stepsTaken?: number
  }>
  resumeSubtaskId?: string | null
  subtaskPlan: Array<{
    id: string
    title: string
    description: string
    targetFiles?: string[] | null
    maxTurns?: number | null
  }>
  stepCount: number
}

export interface HarnessOverview {
  availableDatasets: string[]
  reports: HarnessReportSummary[]
  cassettes: HarnessCassetteSummary[]
  activeJobs: HarnessActiveJob[]
  history: HarnessHistorySummary[]
  defaultProvider?: string | null
  defaultModel?: string | null
}

export interface HarnessEvalRequest {
  dataset: string
  concurrency?: number
  maxTurns?: number
  provider?: string
  model?: string
  echo?: boolean
  outputDir?: string
}

export interface HarnessRunRequest {
  taskFile?: string
  prompt?: string
  maxTurns?: number
  provider?: string
  model?: string
  echo?: boolean
  recordPath?: string
  sandbox?: 'local' | 'container'
}

export interface HarnessReplayRequest {
  cassettePath: string
  taskFile?: string
}

export interface HarnessRunResponse {
  taskId: string
  status: HarnessRunStatus
  stepCount: number
  toolCallsCount: number
  durationMs: number
  finalAnswer?: string | null
  error?: string | null
  trajectory: HarnessTrajectoryRecord
  recordedCassettePath?: string | null
  systemPrompt?: string | null
  activeRules?: ActiveRuleSummary[] | null
  continuation?: ContinuationCheckpoint | null
  projectSlug?: string | null
  providerStats?: TaskProviderStats | null
  partialThinking?: string | null
  partialText?: string | null
  pagination?: HarnessPagination | null
  receipt?: CostQualityReceipt | null
}

export interface HarnessPagination {
  page: number
  limit: number
  total: number
  totalPages: number
}

export interface TrajectoryPagingOptions {
  page?: number
  limit?: number
  pageSize?: number
  offset?: number
}

export interface HarnessJobInspect {
  job: HarnessActiveJob
  live: boolean
  snapshot?: HarnessRunResponse | null
}

// ---------------- Project Harness Types ----------------

export interface ProjectHarnessOverview {
  config: ProjectHarnessConfig
  tasks: ProjectTaskSummary[]
  reports: HarnessReportSummary[]
  cassettes: HarnessCassetteSummary[]
  activeJobs: HarnessActiveJob[]
  history: HarnessHistorySummary[]
  maxTurnsLimit?: number
}

export interface ProjectProviderEntry {
  enabled?: boolean
  model?: string
  fastModel?: string
  secondaryModel?: string
  proxy?: string
}

export interface ProjectProvidersConfigResponse {
  majorProvider?: string
  majorModel?: string
  secondaryProvider?: string
  secondaryModel?: string
  providers: Record<string, ProjectProviderEntry>
  globalMajorProvider?: string
  globalMajorModel?: string
  globalSecondaryProvider?: string
  globalSecondaryModel?: string
  availableProviders?: string[]
  providerModels?: Record<string, string[]>
}

export interface ProjectProvidersConfigPutBody {
  majorProvider?: string
  majorModel?: string
  secondaryProvider?: string
  secondaryModel?: string
  providers: Record<string, ProjectProviderEntry>
}

export interface ProjectHarnessConfig {
  version: string
  policy: {
    provider?: string
    model?: string
    secondaryProvider?: string
    secondaryModel?: string
    systemPrompt?: string
  }
  sandbox: {
    kind: string
    containerImage?: string
    setupCommands: string[]
    envVars: Record<string, string>
  }
  execution: {
    autoCommit?: boolean
    maxTurns: number
    timeoutSeconds: number
    concurrency: number
  }
  /** Upper bound for turn budgets. Comes from the global max-turns config. */
  maxTurnsLimit?: number
  paths: {
    tasksDir: string
    resultsDir: string
    cassettesDir: string
  }
  providers?: Record<string, ProjectProviderEntry>
}

export type TaskVerifierSpec =
  | {
      type?: 'command'
      command: string
      expectedExitCode?: number
      expectedStdout?: string
    }
  | {
      type: 'diff'
      filePath: string
      expectedContent: string
    }

export interface SubtaskExpectedOutput {
  description: string
  /** note passes when the subtask finishes with a final answer. file and command are checked in the workspace. */
  kind?: 'note' | 'file' | 'command' | string
  command?: string
  expectedExitCode?: number
  expectedStdout?: string
  filePath?: string
  expectedContent?: string
}

export interface SubtaskSpec {
  id: string
  title: string
  description: string
  targetFiles?: string[]
  maxTurns?: number
  explorationBudget?: number
  expectedOutputs?: SubtaskExpectedOutput[]
}

export interface ProjectTaskDefinition {
  id: string
  name?: string
  category?: string
  tags: string[]
  prompt: string
  environment?: {
    baseImage?: string
    setupCommands: string[]
    envVars: Record<string, string>
  }
  verifier?: TaskVerifierSpec
  maxTurns?: number
  timeoutSeconds?: number
  cron?: string
  schedulePaused?: boolean
  subtasks?: SubtaskSpec[]
  /** When true, a run can append extra instructions without rewriting the saved prompt. */
  dynamicPrompt?: boolean
  /** Major provider. Blank inherits the project provider, then the global provider. */
  provider?: string
  /** Model for `provider`. Blank uses that provider's configured model. */
  model?: string
  /** Fallback provider. Blank inherits the project fallback, then the global fallback. */
  secondaryProvider?: string
  /** Model for `secondaryProvider`. Blank uses that provider's configured model. */
  secondaryModel?: string
}

export interface ProjectTaskSummary {
  id: string
  name: string
  category?: string
  tags: string[]
  filePath: string
  hasVerifier: boolean
  createdAt: string
  promptPreview?: string
  cron?: string
  schedulePaused?: boolean
  nextRunAt?: string
  currentlyRunning?: boolean
  dynamicPrompt?: boolean
  provider?: string
  model?: string
  secondaryProvider?: string
  secondaryModel?: string
}

export interface ProjectTaskSchedulePatch {
  cron?: string
  paused?: boolean
}

export interface ProjectTaskRunRequest {
  provider?: string
  model?: string
  secondaryProvider?: string
  secondaryModel?: string
  maxTurns?: number
  echo?: boolean
  record?: boolean
  recordPath?: string
  continueFromRunId?: string
  extraTurns?: number
  /**
   * One-run instructions. A fresh run requires dynamicPrompt on the task.
   * With continueFromRunId on a finished or cancelled run, this is the follow-up
   * prompt and the new run keeps that conversation.
   */
  extraPrompt?: string
}

export interface ProjectHarnessEvalRequest {
  category?: string
  tags?: string[]
  taskIds?: string[]
  concurrency?: number
  maxTurns?: number
  provider?: string
  model?: string
  secondaryProvider?: string
  secondaryModel?: string
  echo?: boolean
  outputDir?: string
}

export interface ProjectTaskEstimateRequest {
  prompt: string
  category?: string
  feedback?: string
  previousEstimate?: ProjectTaskEstimateResponse
}

export interface ProjectTaskEstimateResponse {
  suggestedMaxTurns: number
  suggestedTimeoutSeconds: number
  complexity: 'simple' | 'medium' | 'complex' | 'multi-step' | string
  reasoning: string
  source: 'model' | 'heuristic' | string
}

export interface TaskDraftMessage {
  role: 'user' | 'assistant' | string
  content: string
}

export interface TaskDraft {
  id: string
  name: string
  category?: string
  tags: string[]
  prompt: string
  maxTurns: number
  timeoutSeconds: number
  largeTask: boolean
  complexity: string
  reasoning: string
  subtasks: SubtaskSpec[]
}

export interface ProjectTaskDraftRequest {
  messages: TaskDraftMessage[]
  current?: TaskDraft
  /** TUI CLI kind. Omit to draft with the project model. */
  agent?: 'codex' | 'grok' | 'agy' | 'claude' | string
  /** Session returned by the previous TUI draft turn. */
  sessionId?: string
}

export interface ProjectTaskDraftResponse {
  reply: string
  source: 'model' | 'heuristic' | 'tui' | string
  draft?: TaskDraft | null
  sessionId?: string | null
  agent?: string | null
  /** Present when the selected TUI agent did not produce a draft. */
  warning?: string | null
}

// ---------------- SSE Real-Time Event Types ----------------

export type HarnessProjectEvent =
  | {
      type: 'task_status_changed'
      projectSlug: string
      taskId: string
      jobId?: string
      status: string
    }
  | {
      type: 'task_upserted'
      projectSlug: string
      taskId: string
    }
  | {
      type: 'task_deleted'
      projectSlug: string
      taskId: string
    }
  | {
      type: 'report_generated'
      projectSlug: string
      reportId: string
      report: HarnessReportSummary
    }
  | {
      type: 'overview_invalidated'
      projectSlug: string
    }

export type HarnessJobLiveEvent =
  | {
      type: 'step_update'
      jobId: string
      stepIndex: number
      step: HarnessTrajectoryStep
      durationMs: number
      providerStats?: TaskProviderStats | null
    }
  | {
      type: 'partial_update'
      jobId: string
      durationMs: number
      partialThinking: string | null
      partialText: string | null
    }
  | {
      type: 'snapshot'
      jobId: string
      snapshot: HarnessRunResponse
    }
  | {
      type: 'finished'
      jobId: string
      status: HarnessRunStatus
      durationMs: number
      finalAnswer?: string | null
    }



export interface NetworkProbe {
  status: 'reachable' | 'failed' | 'timeout' | 'unavailable'
  latencyMs: number | null
  detail: string
  httpStatus: number | null
}

export interface NetworkEndpointStatus {
  provider: string
  url: string
  dns: NetworkProbe
  addresses: string[]
  ping: NetworkProbe
  tcp: NetworkProbe
  directHttp: NetworkProbe
  providerHttp: NetworkProbe
  proxy: string | null
}

export interface NetworkProxyStatus {
  source: string
  url: string
  tcp: NetworkProbe
  tunnel: NetworkProbe
  target: string
}

export interface NetworkStatus {
  checkedAt: string
  refreshIntervalSeconds: number
  endpoints: NetworkEndpointStatus[]
  proxies: NetworkProxyStatus[]
  noProxy: string | null
}

export interface MemoryLogEntry {
  at: string
  level: string
  event: string
  message: string
  availableMib?: number
  limitMib?: number
  processRssMib?: number
  cgroupLimited?: boolean
  blocked?: boolean
  pausedTasks?: number
  stoppedSchedules?: number
}

export interface MemoryLog {
  blocked: boolean
  path: string
  entries: MemoryLogEntry[]
}


export interface CostQualityReceipt {
  taskId: string
  status: HarnessRunStatus
  durationMs: number
  stepCount: number
  toolCallsCount: number
  filesModified: string[]
  /** Named paths, or a higher count taken from `git diff --stat`. */
  filesChanged?: number | null
  commitCount: number
  testPassRate?: number | null
  testSummary?: string | null
  totalCost?: number | null
  roleCosts: Record<string, number>
  singleFlagshipCost?: number | null
  /** Published model id used for `singleFlagshipCost`. */
  flagshipModel?: string | null
  savings?: number | null
  savingsRatio?: number | null
  modelCosts: Record<string, number>
  /** Token counts per model, including tui_agent sessions. */
  modelUsage?: ModelUsageLine[] | null
  /** Dollars spent on adaptive-router economy-tier calls. */
  economyCost?: number | null
  /** What those tokens would have cost on the regular-tier model. */
  economyRegularCost?: number | null
  economySavings?: number | null
  economySavingsRatio?: number | null
  economyBaselineModel?: string | null
}

export interface ModelUsageLine {
  provider: string
  model: string
  adaptiveTier?: string | null
  calls: number
  inputTokens: number
  outputTokens: number
  cost?: number | null
  /** `provider` for a billed call, `tui` for a tui_agent session. */
  source?: string | null
}

export interface QuotaRouterWindow {
  name: string
  usedRatio: number
  used?: number | null
  limit?: number | null
  unit: string
  resetAt?: string | null
  windowSecs?: number | null
}

export interface QuotaRouterSnapshot {
  providerId: string
  planStatus?: string | null
  health: string
  stale: boolean
  fetchedAt: string
  staleAfterSecs: number
  rawSummary?: string | null
  windows: QuotaRouterWindow[]
}

export interface QuotaRouterRateLimit {
  currentRpm: number
  rpmLimit: number
  softRpm: number
  hardRpm: number
}

export interface QuotaRouterStatus {
  enabled: boolean
  mode: string
  primaryId: string
  primaryActualId?: string | null
  primaryModel: string
  secondaryId: string
  secondaryModel: string
  primaryPressure: number
  primaryExhausted: boolean
  primaryWeight: number
  secondaryWeight: number
  reason: string
  stateFile: string
  primarySnapshot?: QuotaRouterSnapshot | null
  secondaryRateLimit: QuotaRouterRateLimit
  refreshError?: string | null
}
