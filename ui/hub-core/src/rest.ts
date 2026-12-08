import type {
  AddGitRepositoryRequest,
  AddGitRepositoryResponse,
  CreateFileInput,
  CreateJobInput,
  ExecCommandInput,
  ExecCommandOutput,
  FileContentResponse,
  GitCommitMessageResponse,
  GitCommitResponse,
  GitDiffResponse,
  GitLogResponse,
  GitRepositoriesResponse,
  GitRepositoryActionRequest,
  GitRepositoryActionResponse,
  GitShowResponse,
  GitStatusResponse,
  FileListResponse,
  FileSearchResponse,
  HarnessActiveJob,
  HarnessCassetteDetail,
  HarnessCassetteSummary,
  HarnessEvalRequest,
  HarnessEvaluationReport,
  HarnessHistoryPageResponse,
  HarnessHistoryResponse,
  HarnessJobInspect,
  HarnessOverview,
  ApiOptions,
  HarnessReplayRequest,
  HarnessReportSummary,
  HarnessRunRequest,
  HarnessRunResponse,
  Job,
  JobRun,
  AppConfigDocument,
  ConfigScalar,
  HarnessSettingsUpdate,
  JudgeSettingsUpdate,
  QuotaRouterStatus,
  TuiAgentProxyDocument,
  MemoryLog,
  NetworkStatus,
  Project,
  ProjectDetail,
  ProjectDirectory,
  ProjectInsightResponse,
  ProjectRoot,
  ProjectHarnessConfig,
  ProjectHarnessEvalRequest,
  ProjectHarnessOverview,
  ProjectInput,
  ProjectProvidersConfigPutBody,
  ProjectProvidersConfigResponse,
  ProjectTaskDefinition,
  ProjectTaskDraftRequest,
  ProjectTaskDraftResponse,
  ProjectTaskEstimateRequest,
  ProjectTaskEstimateResponse,
  ProjectTaskRunRequest,
  ProjectTaskSummary,
  ProxiesConfigPutBody,
  ProxiesConfigResponse,
  ProviderConfigPutBody,
  ProviderModelsRefreshResponse,
  ProvidersConfigResponse,
  RenameFileInput,
  SessionSummary,
  HarnessProjectEvent,
  HarnessJobLiveEvent,
  TrajectoryPagingOptions,
  TuiSessionSummary,
  StartTuiSessionInput,
  PromptTuiSessionInput,
  TuiTurnResult,
  TuiAgentModelCatalog,
  SwitchTuiSessionModelResult,
} from './types.ts'

function formatPagingQuery(paging?: TrajectoryPagingOptions): string {
  if (!paging) return ''
  const params = new URLSearchParams()
  if (paging.page !== undefined) params.set('page', String(paging.page))
  if (paging.limit !== undefined) params.set('limit', String(paging.limit))
  if (paging.pageSize !== undefined) params.set('pageSize', String(paging.pageSize))
  if (paging.offset !== undefined) params.set('offset', String(paging.offset))
  const qs = params.toString()
  return qs ? `?${qs}` : ''
}
import {
  subscribeJobLiveStream,
  subscribeProjectEvents,
} from './events.ts'
import { absoluteServerBase } from './url.ts'

export function apiUrl(baseUrl: string, path: string): string {
  const base = absoluteServerBase(baseUrl)
  const route = path.startsWith('/') ? path : `/${path}`
  return `${base}${route}`
}

export async function readErrorMessage(response: Response): Promise<string> {
  const fallback = `Request failed (${response.status})`
  const text = (await response.text()).trim()
  if (!text) return fallback
  try {
    const parsed = JSON.parse(text) as { error?: unknown }
    if (typeof parsed?.error === 'string' && parsed.error.trim()) {
      return parsed.error
    }
  } catch {
    // Response body is not JSON; surface the raw text.
  }
  return text
}

export const DEFAULT_REQUEST_TIMEOUT_MS = 12_000
// Git routes use dedicated request budgets. The core commit subprocesses
// total 240s (ensure-repo 30 + add 60 + commit 120 + post-commit log 30);
// allow 300s for that subtotal plus response overhead. This is not a bound
// on git-side lock waiting.
export const GIT_COMMIT_TIMEOUT_MS = 300_000
export const GIT_COMMIT_MESSAGE_TIMEOUT_MS = 90_000
export const GIT_MUTATE_TIMEOUT_MS = 120_000
export const GIT_READ_TIMEOUT_MS = 45_000
export const DEFAULT_HISTORY_TIMEOUT_MS = 60_000

export function normalizeHistoryResponse(
  res: HarnessHistoryResponse,
): HarnessHistoryPageResponse {
  if (Array.isArray(res)) {
    return {
      items: res,
      pagination: {
        page: 1,
        limit: res.length || 20,
        total: res.length,
        totalPages: 1,
      },
    }
  }
  return res
}

function resolveConfiguredTimeout(
  key: string,
  envKey: string,
  fallback: number,
): number {
  if (typeof window !== 'undefined' && window.localStorage) {
    try {
      const stored = window.localStorage.getItem(key)
      if (stored) {
        const parsed = parseInt(stored, 10)
        if (!Number.isNaN(parsed) && parsed >= 0) {
          return parsed
        }
      }
    } catch {
      // ignore storage errors
    }
  }
  try {
    const envVal =
      (typeof process !== 'undefined' && process.env?.[envKey]) ||
      // @ts-ignore
      (typeof import.meta !== 'undefined' && import.meta.env?.[envKey])
    if (envVal) {
      const parsed = parseInt(envVal, 10)
      if (!Number.isNaN(parsed) && parsed >= 0) {
        return parsed
      }
    }
  } catch {
    // ignore environment lookup errors
  }
  return fallback
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number | null,
): Promise<Response> {
  if (!timeoutMs) {
    return fetch(url, init)
  }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const signal = init.signal
      ? AbortSignal.any([init.signal, controller.signal])
      : controller.signal
    return await fetch(url, { ...init, signal })
  } catch (err) {
    if (controller.signal.aborted) {
      throw new Error(`Request timed out after ${timeoutMs}ms`)
    }
    throw err
  } finally {
    clearTimeout(timer)
  }
}

export function createApi(baseUrl: string, secret = '', options: ApiOptions = {}) {
  function gitRouteTimeoutMs(route: string): number {
    if (route.endsWith('/git/commit') || route.endsWith('/git/repositories/action')) return GIT_COMMIT_TIMEOUT_MS
    if (route.endsWith('/git/commit-message')) return GIT_COMMIT_MESSAGE_TIMEOUT_MS
    if (['/git/stage', '/git/unstage', '/git/discard'].some((r) => route.endsWith(r))) {
      return GIT_MUTATE_TIMEOUT_MS
    }
    return GIT_READ_TIMEOUT_MS
  }

  function requestTimeoutMs(path: string, method = 'GET'): number | null {
    const route = path.toLowerCase()
    const pathname = route.split('?')[0]
    if (/^\/api\/v1\/projects\/[^/]+\/git\//.test(pathname)) return gitRouteTimeoutMs(pathname)
    if (route === '/api/v1/network/status') return 40_000
    if (method === 'POST' && /\/tui-sessions(?:\/[^/]+\/prompt)?$/.test(route)) {
      return null
    }
    if (
      route.includes('/run') ||
      route.includes('/eval') ||
      route.includes('/replay') ||
      route.includes('/exec') ||
      route.includes('/estimate') ||
      route.includes('/draft') ||
      route.includes('/stream')
    ) {
      return null
    }

    if (route.includes('/harness/history') || route.includes('/harness/reports')) {
      if (options.historyTimeoutMs !== undefined) {
        return options.historyTimeoutMs === 0 ? null : options.historyTimeoutMs
      }
      const historyMs = resolveConfiguredTimeout(
        'openduck.harness.historyTimeoutMs',
        'VITE_HARNESS_HISTORY_TIMEOUT_MS',
        DEFAULT_HISTORY_TIMEOUT_MS,
      )
      return historyMs === 0 ? null : historyMs
    }

    if (options.timeoutMs !== undefined) {
      return options.timeoutMs === 0 ? null : options.timeoutMs
    }
    const defaultMs = resolveConfiguredTimeout(
      'openduck.api.timeoutMs',
      'VITE_API_TIMEOUT_MS',
      DEFAULT_REQUEST_TIMEOUT_MS,
    )
    return defaultMs === 0 ? null : defaultMs
  }

  async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
    const headers = new Headers(init.headers)
    headers.set('Accept', 'application/json')
    if (secret) headers.set('X-Secret-Key', secret)
    if (init.body) headers.set('Content-Type', 'application/json')
    const response = await fetchWithTimeout(
      apiUrl(baseUrl, path),
      { ...init, headers },
      requestTimeoutMs(path, init.method),
    )
    if (!response.ok) throw new Error(await readErrorMessage(response))
    return response.status === 204 ? (undefined as T) : response.json() as Promise<T>
  }
  return {
    listProjects: () => request<{ projects: Project[] }>('/api/v1/projects'),
    getProject: (slug: string, options?: { lazy?: boolean }) =>
      request<ProjectDetail>(
        `/api/v1/projects/${encodeURIComponent(slug)}${options?.lazy ? '?lazy=true' : ''}`,
      ),
    getProjectInsight: (slug: string) =>
      request<ProjectInsightResponse>(
        `/api/v1/projects/${encodeURIComponent(slug)}/insight`,
      ),
    createProject: (input: ProjectInput) => request<{ project: Project }>('/api/v1/projects', { method: 'POST', body: JSON.stringify(input) }),
    getAppConfig: () => request<AppConfigDocument>('/api/v1/config'),
    getNetworkStatus: (signal?: AbortSignal) =>
      request<NetworkStatus>('/api/v1/network/status', { signal }),
    getMemoryLog: (limit = 100, signal?: AbortSignal) =>
      request<MemoryLog>(
        `/api/v1/harness/memory-log?limit=${encodeURIComponent(String(limit))}`,
        { signal },
      ),
    getProvidersConfig: () => request<ProvidersConfigResponse>('/api/v1/config/providers'),
    updateProvidersConfig: (body: ProviderConfigPutBody) =>
      request<ProvidersConfigResponse>('/api/v1/config/providers', {
        method: 'PUT',
        body: JSON.stringify(body),
      }),
    refreshProviderModels: (providerId: string) =>
      request<ProviderModelsRefreshResponse>(
        `/api/v1/config/providers/${encodeURIComponent(providerId)}/models/refresh`,
        { method: 'POST' },
      ),
    getProxiesConfig: () => request<ProxiesConfigResponse>('/api/v1/config/proxies'),
    updateProxiesConfig: (body: ProxiesConfigPutBody) =>
      request<ProxiesConfigResponse>('/api/v1/config/proxies', {
        method: 'PUT',
        body: JSON.stringify(body),
      }),
    getTuiAgentProxies: () => request<TuiAgentProxyDocument>('/api/v1/config/tui-sessions'),
    updateTuiAgentProxies: (body: TuiAgentProxyDocument) =>
      request<TuiAgentProxyDocument>('/api/v1/config/tui-sessions', {
        method: 'PUT',
        body: JSON.stringify(body),
      }),
    upsertAppConfig: (key: string, value: ConfigScalar) =>
      request<AppConfigDocument>('/api/v1/config', {
        method: 'PUT',
        body: JSON.stringify({ key, value }),
      }),
    removeAppConfig: (key: string) =>
      request<AppConfigDocument>(`/api/v1/config?key=${encodeURIComponent(key)}`, {
        method: 'DELETE',
      }),
    updateHarnessConfig: (update: HarnessSettingsUpdate) =>
      request<AppConfigDocument>('/api/v1/config/harness', {
        method: 'PUT',
        body: JSON.stringify(update),
      }),
    updateJudgeConfig: (update: JudgeSettingsUpdate) =>
      request<AppConfigDocument>('/api/v1/config/judge', {
        method: 'PUT',
        body: JSON.stringify(update),
      }),
    removeJudgeConfig: () =>
      request<AppConfigDocument>('/api/v1/config/judge', { method: 'DELETE' }),
    getQuotaRouterStatus: () => request<QuotaRouterStatus>('/api/v1/config/quota-router/status'),
    refreshQuotaRouterStatus: () =>
      request<QuotaRouterStatus>('/api/v1/config/quota-router/refresh', { method: 'POST' }),
    listProjectRoots: () => request<{ roots: ProjectRoot[] }>('/api/v1/project-roots'),
    addProjectRoot: (input: { path: string; allowUntrustedPath?: boolean }) =>
      request<{ root: ProjectRoot }>('/api/v1/project-roots', {
        method: 'POST',
        body: JSON.stringify(input),
      }),
    removeProjectRoot: (path: string) =>
      request<void>(`/api/v1/project-roots?path=${encodeURIComponent(path)}`, { method: 'DELETE' }),
    listProjectRootDirectories: (root: string) =>
      request<{ root: string; directories: ProjectDirectory[]; truncated: boolean }>(
        `/api/v1/project-roots/directories?root=${encodeURIComponent(root)}`,
      ),
    createProjectRootDirectory: (input: { root: string; name: string }) =>
      request<{ directory: ProjectDirectory; created: boolean }>(
        '/api/v1/project-roots/directories',
        { method: 'POST', body: JSON.stringify(input) },
      ),
    patchProject: (slug: string, patch: Partial<ProjectInput>) =>
      request<{ project: Project }>(`/api/v1/projects/${encodeURIComponent(slug)}`, {
        method: 'PATCH',
        body: JSON.stringify(patch),
      }),
    archiveProject: (slug: string) => request<{ project: Project }>(`/api/v1/projects/${encodeURIComponent(slug)}`, { method: 'PATCH', body: JSON.stringify({ status: 'archived' }) }),
    deleteProject: (slug: string) => request<void>(`/api/v1/projects/${encodeURIComponent(slug)}`, { method: 'DELETE' }),
    listProjectSessions: (slug: string) => request<{ sessions: SessionSummary[] }>(`/api/v1/projects/${encodeURIComponent(slug)}/sessions`),
    listJobs: () => request<{ jobs: Job[] }>('/api/v1/jobs'),
    listProjectJobs: (slug: string) => request<{ jobs: Job[] }>(`/api/v1/projects/${encodeURIComponent(slug)}/jobs`),
    createJob: (slug: string, input: CreateJobInput) => request<{ job: Job }>(`/api/v1/projects/${encodeURIComponent(slug)}/jobs`, { method: 'POST', body: JSON.stringify(input) }),
    patchJob: (jobId: string, body: { cron?: string; paused?: boolean }) => request<{ job: Job }>(`/api/v1/jobs/${encodeURIComponent(jobId)}`, { method: 'PATCH', body: JSON.stringify(body) }),
    deleteJob: (jobId: string) => request<void>(`/api/v1/jobs/${encodeURIComponent(jobId)}`, { method: 'DELETE' }),
    runJob: (jobId: string) => request<{ runId: string; sessionId: string }>(`/api/v1/jobs/${encodeURIComponent(jobId)}/run`, { method: 'POST' }),
    killJob: (jobId: string) => request<{ message: string }>(`/api/v1/jobs/${encodeURIComponent(jobId)}/kill`, { method: 'POST' }),
    listJobRuns: (jobId: string) => request<{ runs: JobRun[] }>(`/api/v1/jobs/${encodeURIComponent(jobId)}/runs`),
    listFiles: (slug: string, path?: string) =>
      request<FileListResponse>(
        `/api/v1/projects/${encodeURIComponent(slug)}/files${path ? `?path=${encodeURIComponent(path)}` : ''}`,
      ),
    searchFiles: (slug: string, q: string, limit?: number) =>
      request<FileSearchResponse>(
        `/api/v1/projects/${encodeURIComponent(slug)}/files/search?q=${encodeURIComponent(q)}${limit ? `&limit=${limit}` : ''}`,
      ),
    readFile: (slug: string, path: string) =>
      request<FileContentResponse>(
        `/api/v1/projects/${encodeURIComponent(slug)}/files/content?path=${encodeURIComponent(path)}`,
      ),
    writeFile: (slug: string, path: string, content: string) =>
      request<{ success: boolean; path: string }>(
        `/api/v1/projects/${encodeURIComponent(slug)}/files/content`,
        { method: 'PUT', body: JSON.stringify({ path, content }) },
      ),
    writeFileBytes: async (slug: string, path: string, content: Uint8Array | ArrayBuffer) => {
      const headers = new Headers()
      headers.set('Accept', 'application/json')
      headers.set('Content-Type', 'application/octet-stream')
      if (secret) headers.set('X-Secret-Key', secret)
      const bytes = content instanceof Uint8Array ? content : new Uint8Array(content)
      const payload = new ArrayBuffer(bytes.byteLength)
      new Uint8Array(payload).set(bytes)
      const response = await fetchWithTimeout(
        apiUrl(
          baseUrl,
          `/api/v1/projects/${encodeURIComponent(slug)}/files/bytes?path=${encodeURIComponent(path)}`,
        ),
        { method: 'PUT', headers, body: payload },
        30_000,
      )
      if (!response.ok) throw new Error(await readErrorMessage(response))
      return response.json() as Promise<{ success: boolean; path: string }>
    },
    getFileBytesUrl: (slug: string, path: string) => {
      const params = new URLSearchParams({ path })
      if (secret) {
        params.set('token', secret)
      }
      return apiUrl(
        baseUrl,
        `/api/v1/projects/${encodeURIComponent(slug)}/files/bytes?${params.toString()}`,
      )
    },
    readFileBytes: async (slug: string, path: string) => {
      const headers = new Headers()
      if (secret) headers.set('X-Secret-Key', secret)
      const response = await fetchWithTimeout(
        apiUrl(
          baseUrl,
          `/api/v1/projects/${encodeURIComponent(slug)}/files/bytes?path=${encodeURIComponent(path)}`,
        ),
        { method: 'GET', headers },
        30_000,
      )
      if (!response.ok) throw new Error(await readErrorMessage(response))
      return response.blob()
    },
    createFileOrDir: (slug: string, input: CreateFileInput) =>
      request<{ success: boolean; path: string }>(
        `/api/v1/projects/${encodeURIComponent(slug)}/files/create`,
        { method: 'POST', body: JSON.stringify(input) },
      ),
    deleteFile: (slug: string, path: string) =>
      request<void>(
        `/api/v1/projects/${encodeURIComponent(slug)}/files?path=${encodeURIComponent(path)}`,
        { method: 'DELETE' },
      ),
    renameFile: (slug: string, input: RenameFileInput) =>
      request<{ success: boolean; oldPath: string; newPath: string }>(
        `/api/v1/projects/${encodeURIComponent(slug)}/files/rename`,
        { method: 'POST', body: JSON.stringify(input) },
      ),
    execCommand: (slug: string, input: ExecCommandInput) =>
      request<ExecCommandOutput>(
        `/api/v1/projects/${encodeURIComponent(slug)}/terminal/exec`,
        { method: 'POST', body: JSON.stringify(input) },
      ),
    listTuiSessions: (slug: string, preview = true) =>
      request<TuiSessionSummary[]>(
        `/api/v1/projects/${encodeURIComponent(slug)}/tui-sessions?preview=${preview}`,
      ),
    startTuiSession: (slug: string, input: StartTuiSessionInput) =>
      request<{
        sessionId: string
        agent: string
        pid: number
        attachCommand: string
        initialScreen: string
        initialTurn?: TuiTurnResult
      }>(`/api/v1/projects/${encodeURIComponent(slug)}/tui-sessions`, {
        method: 'POST',
        body: JSON.stringify(input),
      }),
    promptTuiSession: (slug: string, id: string, input: PromptTuiSessionInput) =>
      request<TuiTurnResult>(
        `/api/v1/projects/${encodeURIComponent(slug)}/tui-sessions/${encodeURIComponent(id)}/prompt`,
        { method: 'POST', body: JSON.stringify(input) },
      ),
    keysTuiSession: (slug: string, id: string, keys: string[]) =>
      request<{ success: boolean }>(
        `/api/v1/projects/${encodeURIComponent(slug)}/tui-sessions/${encodeURIComponent(id)}/keys`,
        { method: 'POST', body: JSON.stringify({ keys }) },
      ),
    readTuiSession: (slug: string, id: string, scrollback = 120, ansi = false) =>
      request<TuiTurnResult>(
        `/api/v1/projects/${encodeURIComponent(slug)}/tui-sessions/${encodeURIComponent(id)}?scrollback=${scrollback}&ansi=${ansi}`,
      ),
    stopTuiSession: (slug: string, id: string) =>
      request<{ success: boolean }>(
        `/api/v1/projects/${encodeURIComponent(slug)}/tui-sessions/${encodeURIComponent(id)}`,
        { method: 'DELETE' },
      ),
    getTuiAgentModels: (agent: string, refresh = false) =>
      request<TuiAgentModelCatalog>(
        `/api/v1/tui-agents/${encodeURIComponent(agent)}/models${refresh ? '?refresh=true' : ''}`,
      ),
    refreshTuiAgentModels: (agent: string) =>
      request<TuiAgentModelCatalog>(
        `/api/v1/tui-agents/${encodeURIComponent(agent)}/models/refresh`,
        { method: 'POST' },
      ),
    switchTuiSessionModel: (sessionId: string, model: string) =>
      request<SwitchTuiSessionModelResult>(
        `/api/v1/tui-sessions/${encodeURIComponent(sessionId)}/model`,
        { method: 'POST', body: JSON.stringify({ model }) },
      ),
    switchProjectTuiSessionModel: (slug: string, id: string, model: string) =>
      request<SwitchTuiSessionModelResult>(
        `/api/v1/projects/${encodeURIComponent(slug)}/tui-sessions/${encodeURIComponent(id)}/model`,
        { method: 'POST', body: JSON.stringify({ model }) },
      ),
    getGitStatus: (slug: string, repo?: string) => {
      const qs = repo && repo !== '.' ? `?repo=${encodeURIComponent(repo)}` : ''
      return request<GitStatusResponse>(
        `/api/v1/projects/${encodeURIComponent(slug)}/git/status${qs}`,
      )
    },
    getGitRepositories: (slug: string) =>
      request<GitRepositoriesResponse>(
        `/api/v1/projects/${encodeURIComponent(slug)}/git/repositories`,
      ),
    addGitRepository: (slug: string, body: AddGitRepositoryRequest) =>
      request<AddGitRepositoryResponse>(
        `/api/v1/projects/${encodeURIComponent(slug)}/git/repositories`,
        { method: 'POST', body: JSON.stringify(body) },
      ),
    removeGitRepository: (slug: string, path: string) =>
      request<void>(
        `/api/v1/projects/${encodeURIComponent(slug)}/git/repositories?path=${encodeURIComponent(path)}`,
        { method: 'DELETE' },
      ),
    executeGitRepositoryAction: (slug: string, body: GitRepositoryActionRequest) =>
      request<GitRepositoryActionResponse>(
        `/api/v1/projects/${encodeURIComponent(slug)}/git/repositories/action`,
        { method: 'POST', body: JSON.stringify(body) },
      ),
    runGitRepositoryAction: (slug: string, body: GitRepositoryActionRequest) =>
      request<GitRepositoryActionResponse>(
        `/api/v1/projects/${encodeURIComponent(slug)}/git/repositories/action`,
        { method: 'POST', body: JSON.stringify(body) },
      ),
    getGitLog: (slug: string, limit?: number, path?: string) => {
      const params = new URLSearchParams()
      if (typeof limit === 'number') params.set('limit', String(limit))
      if (path && path !== '.') params.set('path', path)
      const qs = params.toString()
      return request<GitLogResponse>(
        `/api/v1/projects/${encodeURIComponent(slug)}/git/log${qs ? `?${qs}` : ''}`,
      )
    },
    getGitDiff: (slug: string, path: string, staged = false, repo?: string) =>
      request<GitDiffResponse>(
        `/api/v1/projects/${encodeURIComponent(slug)}/git/diff?path=${encodeURIComponent(path)}${
          staged ? '&staged=true' : ''
        }${repo && repo !== '.' ? `&repo=${encodeURIComponent(repo)}` : ''}`,
      ),
    getGitShow: (slug: string, sha: string, path?: string) =>
      request<GitShowResponse>(
        `/api/v1/projects/${encodeURIComponent(slug)}/git/show?sha=${encodeURIComponent(sha)}${
          path && path !== '.' ? `&path=${encodeURIComponent(path)}` : ''
        }`,
      ),
    stageGitFiles: (slug: string, paths: string[], repo?: string) =>
      request<GitStatusResponse>(
        `/api/v1/projects/${encodeURIComponent(slug)}/git/stage`,
        {
          method: 'POST',
          body: JSON.stringify({
            paths,
            repo: repo && repo !== '.' ? repo : undefined,
          }),
        },
      ),
    unstageGitFiles: (slug: string, paths: string[], repo?: string) =>
      request<GitStatusResponse>(
        `/api/v1/projects/${encodeURIComponent(slug)}/git/unstage`,
        {
          method: 'POST',
          body: JSON.stringify({
            paths,
            repo: repo && repo !== '.' ? repo : undefined,
          }),
        },
      ),
    discardGitFiles: (slug: string, paths: string[], repo?: string) =>
      request<GitStatusResponse>(
        `/api/v1/projects/${encodeURIComponent(slug)}/git/discard`,
        {
          method: 'POST',
          body: JSON.stringify({
            paths,
            repo: repo && repo !== '.' ? repo : undefined,
          }),
        },
      ),
    commitGitChanges: (
      slug: string,
      message: string,
      paths: string[] = [],
      repo?: string,
    ) =>
      request<GitCommitResponse>(
        `/api/v1/projects/${encodeURIComponent(slug)}/git/commit`,
        {
          method: 'POST',
          body: JSON.stringify({
            message,
            paths,
            repo: repo && repo !== '.' ? repo : undefined,
          }),
        },
      ),
    generateGitCommitMessage: (
      slug: string,
      paths: string[] = [],
      repo?: string,
    ) =>
      request<GitCommitMessageResponse>(
        `/api/v1/projects/${encodeURIComponent(slug)}/git/commit-message`,
        {
          method: 'POST',
          body: JSON.stringify({
            paths,
            repo: repo && repo !== '.' ? repo : undefined,
          }),
        },
      ),
    getHarnessOverview: () => request<HarnessOverview>('/api/v1/harness/overview'),
    listActiveHarnessJobs: () => request<HarnessActiveJob[]>('/api/v1/harness/jobs'),
    inspectHarnessJob: (jobId: string, paging?: TrajectoryPagingOptions) =>
      request<HarnessJobInspect>(
        `/api/v1/harness/jobs/${encodeURIComponent(jobId)}${formatPagingQuery(paging)}`,
      ),
    listHarnessHistory: (paging?: TrajectoryPagingOptions) =>
      request<HarnessHistoryResponse>(
        `/api/v1/harness/history${formatPagingQuery(paging)}`,
      ),
    getHarnessHistoryDetail: (runId: string, paging?: TrajectoryPagingOptions) =>
      request<HarnessRunResponse>(
        `/api/v1/harness/history/${encodeURIComponent(runId)}${formatPagingQuery(paging)}`,
      ),
    listHarnessReports: (dir?: string) =>
      request<HarnessReportSummary[]>(
        `/api/v1/harness/reports${dir ? `?dir=${encodeURIComponent(dir)}` : ''}`,
      ),
    getHarnessReport: (reportId: string, dir?: string) =>
      request<HarnessEvaluationReport>(
        `/api/v1/harness/reports/${encodeURIComponent(reportId)}${dir ? `?dir=${encodeURIComponent(dir)}` : ''}`,
      ),
    listHarnessCassettes: () => request<HarnessCassetteSummary[]>('/api/v1/harness/cassettes'),
    getHarnessCassette: (name: string) =>
      request<HarnessCassetteDetail>(`/api/v1/harness/cassettes/${encodeURIComponent(name)}`),
    runHarnessEval: (input: HarnessEvalRequest) =>
      request<HarnessEvaluationReport>('/api/v1/harness/eval', {
        method: 'POST',
        body: JSON.stringify(input),
      }),
    runHarnessTask: (input: HarnessRunRequest) =>
      request<HarnessRunResponse>('/api/v1/harness/run', {
        method: 'POST',
        body: JSON.stringify(input),
      }),
    runHarnessReplay: (input: HarnessReplayRequest) =>
      request<HarnessRunResponse>('/api/v1/harness/replay', {
        method: 'POST',
        body: JSON.stringify(input),
      }),
    // Project Harness
    getProjectHarnessOverview: (slug: string) =>
      request<ProjectHarnessOverview>(
        `/api/v1/projects/${encodeURIComponent(slug)}/harness/overview`,
      ),
    getProjectHarnessConfig: (slug: string) =>
      request<ProjectHarnessConfig>(`/api/v1/projects/${encodeURIComponent(slug)}/harness/config`),
    updateProjectHarnessConfig: (slug: string, config: ProjectHarnessConfig) =>
      request<ProjectHarnessConfig>(`/api/v1/projects/${encodeURIComponent(slug)}/harness/config`, {
        method: 'PUT',
        body: JSON.stringify(config),
      }),
    getProjectProvidersConfig: (slug: string) =>
      request<ProjectProvidersConfigResponse>(
        `/api/v1/projects/${encodeURIComponent(slug)}/providers`,
      ),
    updateProjectProvidersConfig: (
      slug: string,
      body: ProjectProvidersConfigPutBody,
    ) =>
      request<ProjectProvidersConfigResponse>(
        `/api/v1/projects/${encodeURIComponent(slug)}/providers`,
        {
          method: 'PUT',
          body: JSON.stringify(body),
        },
      ),
    listProjectTasks: (slug: string) =>
      request<ProjectTaskSummary[]>(`/api/v1/projects/${encodeURIComponent(slug)}/harness/tasks`),
    estimateProjectTask: (slug: string, req: ProjectTaskEstimateRequest) =>
      request<ProjectTaskEstimateResponse>(
        `/api/v1/projects/${encodeURIComponent(slug)}/harness/tasks/estimate`,
        {
          method: 'POST',
          body: JSON.stringify(req),
        },
      ),
    draftProjectTask: (slug: string, req: ProjectTaskDraftRequest) =>
      request<ProjectTaskDraftResponse>(
        `/api/v1/projects/${encodeURIComponent(slug)}/harness/tasks/draft`,
        {
          method: 'POST',
          body: JSON.stringify(req),
        },
      ),
    createProjectTask: (slug: string, task: ProjectTaskDefinition) =>
      request<ProjectTaskDefinition>(`/api/v1/projects/${encodeURIComponent(slug)}/harness/tasks`, {
        method: 'POST',
        body: JSON.stringify(task),
      }),
    getProjectTask: (slug: string, taskId: string) =>
      request<ProjectTaskDefinition>(
        `/api/v1/projects/${encodeURIComponent(slug)}/harness/tasks/${encodeURIComponent(taskId)}`,
      ),
    updateProjectTask: (slug: string, taskId: string, task: ProjectTaskDefinition) =>
      request<ProjectTaskDefinition>(
        `/api/v1/projects/${encodeURIComponent(slug)}/harness/tasks/${encodeURIComponent(taskId)}`,
        {
          method: 'PUT',
          body: JSON.stringify(task),
        },
      ),
    deleteProjectTask: (slug: string, taskId: string) =>
      request<{ success: boolean; deleted: string }>(
        `/api/v1/projects/${encodeURIComponent(slug)}/harness/tasks/${encodeURIComponent(taskId)}`,
        {
          method: 'DELETE',
        },
      ),
    patchProjectTaskSchedule: (
      slug: string,
      taskId: string,
      body: { cron?: string; paused?: boolean },
    ) =>
      request<ProjectTaskDefinition>(
        `/api/v1/projects/${encodeURIComponent(slug)}/harness/tasks/${encodeURIComponent(taskId)}/schedule`,
        {
          method: 'PATCH',
          body: JSON.stringify(body),
        },
      ),
    runProjectTask: (slug: string, taskId: string, input: ProjectTaskRunRequest) =>
      request<HarnessRunResponse>(
        `/api/v1/projects/${encodeURIComponent(slug)}/harness/tasks/${encodeURIComponent(taskId)}/run`,
        {
          method: 'POST',
          body: JSON.stringify(input),
        },
      ),
    stopProjectTask: (slug: string, taskId: string) =>
      request<{ success: boolean; message: string; taskId: string; jobId: string }>(
        `/api/v1/projects/${encodeURIComponent(slug)}/harness/tasks/${encodeURIComponent(taskId)}/stop`,
        {
          method: 'POST',
        },
      ),
    runProjectHarnessEval: (slug: string, input: ProjectHarnessEvalRequest) =>
      request<HarnessEvaluationReport>(
        `/api/v1/projects/${encodeURIComponent(slug)}/harness/eval`,
        {
          method: 'POST',
          body: JSON.stringify(input),
        },
      ),
    listProjectReports: (slug: string) =>
      request<HarnessReportSummary[]>(
        `/api/v1/projects/${encodeURIComponent(slug)}/harness/reports`,
      ),
    getProjectReport: (slug: string, reportId: string) =>
      request<HarnessEvaluationReport>(
        `/api/v1/projects/${encodeURIComponent(slug)}/harness/reports/${encodeURIComponent(reportId)}`,
      ),
    listProjectCassettes: (slug: string) =>
      request<HarnessCassetteSummary[]>(
        `/api/v1/projects/${encodeURIComponent(slug)}/harness/cassettes`,
      ),
    listProjectActiveJobs: (slug: string) =>
      request<HarnessActiveJob[]>(
        `/api/v1/projects/${encodeURIComponent(slug)}/harness/jobs`,
      ),
    inspectProjectHarnessJob: (
      slug: string,
      jobId: string,
      paging?: TrajectoryPagingOptions,
    ) =>
      request<HarnessJobInspect>(
        `/api/v1/projects/${encodeURIComponent(slug)}/harness/jobs/${encodeURIComponent(jobId)}${formatPagingQuery(paging)}`,
      ),
    stopProjectHarnessJob: (slug: string, jobId: string) =>
      request<{ success: boolean; message: string; taskId: string; jobId: string }>(
        `/api/v1/projects/${encodeURIComponent(slug)}/harness/jobs/${encodeURIComponent(jobId)}/stop`,
        {
          method: 'POST',
        },
      ),
    stopHarnessJob: (jobId: string) =>
      request<{ success: boolean; message: string; taskId: string; jobId: string }>(
        `/api/v1/harness/jobs/${encodeURIComponent(jobId)}/stop`,
        {
          method: 'POST',
        },
      ),
    listProjectHistory: (
      slug: string,
      paging?: TrajectoryPagingOptions,
      signal?: AbortSignal,
    ) =>
      request<HarnessHistoryResponse>(
        `/api/v1/projects/${encodeURIComponent(slug)}/harness/history${formatPagingQuery(paging)}`,
        { signal },
      ),
    getProjectHistoryDetail: (
      slug: string,
      runId: string,
      paging?: TrajectoryPagingOptions,
    ) =>
      request<HarnessRunResponse>(
        `/api/v1/projects/${encodeURIComponent(slug)}/harness/history/${encodeURIComponent(runId)}${formatPagingQuery(paging)}`,
      ),
    subscribeProjectEvents: (
      slug: string,
      onEvent: (event: HarnessProjectEvent) => void,
      onError?: (err: globalThis.Event) => void,
    ) => subscribeProjectEvents(baseUrl, secret, slug, onEvent, onError),
    subscribeJobLiveStream: (
      slug: string,
      jobId: string,
      onEvent: (event: HarnessJobLiveEvent) => void,
      onComplete?: () => void,
      onError?: (err: globalThis.Event) => void,
    ) => subscribeJobLiveStream(baseUrl, secret, slug, jobId, onEvent, onComplete, onError),
  }
}


