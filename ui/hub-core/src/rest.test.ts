import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import {
  apiUrl,
  createApi,
  DEFAULT_REQUEST_TIMEOUT_MS,
  GIT_COMMIT_MESSAGE_TIMEOUT_MS,
  GIT_COMMIT_TIMEOUT_MS,
  GIT_MUTATE_TIMEOUT_MS,
  GIT_READ_TIMEOUT_MS,
  normalizeHistoryResponse,
  readErrorMessage,
} from './rest.ts'
import { defaultJobId } from './cron.ts'

test('apiUrl joins server and route without duplicate slashes', () => {
  assert.equal(apiUrl(' https://host.example/ ', 'api/v1/projects'), 'https://host.example/api/v1/projects')
  assert.equal(apiUrl('http://localhost:3000', '/api/v1/projects/acme%2Fapi'), 'http://localhost:3000/api/v1/projects/acme%2Fapi')
  assert.equal(apiUrl('1.13.3.104', '/api/v1/projects'), 'http://1.13.3.104/api/v1/projects')
})

test('REST client sends auth and JSON request headers', async () => {
  const originalFetch = globalThis.fetch
  let request: Request | undefined
  globalThis.fetch = async (input, init) => {
    request = new Request(input, init)
    return new Response(JSON.stringify({ projects: [] }), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  try {
    await createApi('http://host', 'secret').listProjects()
    assert.equal(request?.url, 'http://host/api/v1/projects')
    assert.equal(request?.headers.get('X-Secret-Key'), 'secret')
    assert.equal(request?.headers.get('Accept'), 'application/json')
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('defaults job ids to slug-name', () => {
  assert.equal(defaultJobId('acme-api', 'Nightly Test'), 'acme-api-nightly-test')
})

test('REST client unwraps JSON error bodies from failed harness runs', async () => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () =>
    new Response(JSON.stringify({ error: 'Policy step 1 failed: Goose provider complete failed: Request failed: 401' }), {
      status: 500,
      headers: { 'content-type': 'application/json' },
    })
  try {
    await assert.rejects(
      () => createApi('http://host', 'secret').runProjectTask('zhanghu-keji', 'task-413704', {}),
      (err: unknown) => {
        assert.ok(err instanceof Error)
        assert.equal(
          err.message,
          'Policy step 1 failed: Goose provider complete failed: Request failed: 401',
        )
        return true
      },
    )
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('readErrorMessage prefers JSON error field and falls back to raw text', async () => {
  const jsonError = await readErrorMessage(
    new Response(JSON.stringify({ error: 'Policy step 1 failed' }), { status: 500 }),
  )
  assert.equal(jsonError, 'Policy step 1 failed')

  const raw = await readErrorMessage(new Response('plain failure', { status: 502 }))
  assert.equal(raw, 'plain failure')

  const empty = await readErrorMessage(new Response(null, { status: 503 }))
  assert.equal(empty, 'Request failed (503)')
})

test('REST client calls file management and terminal endpoints', async () => {
  const originalFetch = globalThis.fetch
  const calls: { url: string; method: string; body?: string }[] = []
  globalThis.fetch = async (input, init) => {
    const req = new Request(input, init)
    const body = init?.body ? String(init.body) : undefined
    calls.push({ url: req.url, method: req.method, body })
    if (req.method === 'DELETE') {
      return new Response(null, { status: 204 })
    }
    return new Response(JSON.stringify({ success: true, currentPath: '', entries: [] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }

  try {
    const api = createApi('http://host', 'secret')
    await api.listFiles('my-proj', 'src')
    await api.readFile('my-proj', 'src/main.rs')
    await api.writeFile('my-proj', 'src/main.rs', 'fn main() {}')
    await api.createFileOrDir('my-proj', { path: 'src/lib.rs', kind: 'file' })
    await api.deleteFile('my-proj', 'src/temp.txt')
    await api.renameFile('my-proj', { oldPath: 'a.txt', newPath: 'b.txt' })
    await api.execCommand('my-proj', { command: 'cargo check' })
    await api.getGitStatus('my-proj')
    await api.getGitRepositories('my-proj')
    await api.getGitLog('my-proj', 50)
    await api.getGitDiff('my-proj', 'src/main.rs', true)
    await api.getGitShow('my-proj', 'abc1234')
    await api.stageGitFiles('my-proj', ['src/main.rs'])
    await api.unstageGitFiles('my-proj', ['src/main.rs'])
    await api.discardGitFiles('my-proj', ['src/main.rs'])
    await api.commitGitChanges('my-proj', 'fix parser', ['src/main.rs'])
    await api.generateGitCommitMessage('my-proj', ['src/main.rs'])

    await api.readFileBytes('my-proj', 'assets/icon.png')

    assert.equal(calls[0].url, 'http://host/api/v1/projects/my-proj/files?path=src')
    assert.equal(calls[0].method, 'GET')

    assert.equal(calls[1].url, 'http://host/api/v1/projects/my-proj/files/content?path=src%2Fmain.rs')
    assert.equal(calls[1].method, 'GET')

    assert.equal(calls[2].url, 'http://host/api/v1/projects/my-proj/files/content')
    assert.equal(calls[2].method, 'PUT')
    assert.match(calls[2].body ?? '', /"fn main\(\) \{\}"/)

    assert.equal(calls[3].url, 'http://host/api/v1/projects/my-proj/files/create')
    assert.equal(calls[3].method, 'POST')

    assert.equal(calls[4].url, 'http://host/api/v1/projects/my-proj/files?path=src%2Ftemp.txt')
    assert.equal(calls[4].method, 'DELETE')

    assert.equal(calls[5].url, 'http://host/api/v1/projects/my-proj/files/rename')
    assert.equal(calls[5].method, 'POST')

    assert.equal(calls[6].url, 'http://host/api/v1/projects/my-proj/terminal/exec')
    assert.equal(calls[6].method, 'POST')
    assert.match(calls[6].body ?? '', /"cargo check"/)

    assert.equal(calls[7].url, 'http://host/api/v1/projects/my-proj/git/status')
    assert.equal(calls[7].method, 'GET')
    assert.equal(calls[8].url, 'http://host/api/v1/projects/my-proj/git/repositories')
    assert.equal(calls[8].method, 'GET')
    assert.equal(calls[9].url, 'http://host/api/v1/projects/my-proj/git/log?limit=50')
    assert.equal(calls[10].url, 'http://host/api/v1/projects/my-proj/git/diff?path=src%2Fmain.rs&staged=true')
    assert.equal(calls[11].url, 'http://host/api/v1/projects/my-proj/git/show?sha=abc1234')
    assert.equal(calls[12].url, 'http://host/api/v1/projects/my-proj/git/stage')
    assert.equal(calls[12].method, 'POST')
    assert.equal(calls[13].url, 'http://host/api/v1/projects/my-proj/git/unstage')
    assert.equal(calls[14].url, 'http://host/api/v1/projects/my-proj/git/discard')
    assert.equal(calls[15].url, 'http://host/api/v1/projects/my-proj/git/commit')
    assert.match(calls[15].body ?? '', /"fix parser"/)
    assert.equal(calls[16].url, 'http://host/api/v1/projects/my-proj/git/commit-message')
    assert.equal(calls[16].method, 'POST')
    assert.equal(calls[17].url, 'http://host/api/v1/projects/my-proj/files/bytes?path=assets%2Ficon.png')
    assert.equal(calls[17].method, 'GET')

    assert.equal(
      api.getFileBytesUrl('my-proj', 'assets/icon.png'),
      'http://host/api/v1/projects/my-proj/files/bytes?path=assets%2Ficon.png&token=secret',
    )
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('REST client calls harness endpoints with correct routes and methods', async () => {
  const originalFetch = globalThis.fetch
  const calls: { url: string; method: string; body?: string }[] = []
  globalThis.fetch = async (input, init) => {
    const req = new Request(input, init)
    const body = init?.body ? String(init.body) : undefined
    calls.push({ url: req.url, method: req.method, body })
    return new Response(JSON.stringify({ availableDatasets: [], reports: [], cassettes: [] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }

  try {
    const api = createApi('http://host', 'secret')
    await api.getHarnessOverview()
    await api.listActiveHarnessJobs()
    await api.inspectHarnessJob('job_1')
    await api.listHarnessHistory()
    await api.getHarnessHistoryDetail('run_1.json')
    await api.listHarnessReports()
    await api.getHarnessReport('eval_123')
    await api.listHarnessCassettes()
    await api.getHarnessCassette('cassette.json')
    await api.runHarnessEval({ dataset: 'test.yaml', concurrency: 2 })
    await api.runHarnessTask({ prompt: 'test prompt', maxTurns: 10 })
    await api.runHarnessReplay({ cassettePath: 'cassette.json' })
    await api.stopProjectTask('my-proj', 'task-1')
    await api.stopProjectHarnessJob('my-proj', 'job_1')
    await api.stopHarnessJob('job_2')
    await api.getProjectHarnessOverview('my-proj')
    await api.listProjectActiveJobs('my-proj')
    await api.inspectProjectHarnessJob('my-proj', 'job_1')
    await api.listProjectHistory('my-proj')
    await api.getProjectHistoryDetail('my-proj', 'run_1.json')

    assert.equal(calls[0].url, 'http://host/api/v1/harness/overview')
    assert.equal(calls[0].method, 'GET')

    assert.equal(calls[1].url, 'http://host/api/v1/harness/jobs')
    assert.equal(calls[1].method, 'GET')

    assert.equal(calls[2].url, 'http://host/api/v1/harness/jobs/job_1')
    assert.equal(calls[2].method, 'GET')

    assert.equal(calls[3].url, 'http://host/api/v1/harness/history')
    assert.equal(calls[3].method, 'GET')

    assert.equal(calls[4].url, 'http://host/api/v1/harness/history/run_1.json')
    assert.equal(calls[4].method, 'GET')

    assert.equal(calls[5].url, 'http://host/api/v1/harness/reports')
    assert.equal(calls[5].method, 'GET')

    assert.equal(calls[6].url, 'http://host/api/v1/harness/reports/eval_123')
    assert.equal(calls[6].method, 'GET')

    assert.equal(calls[7].url, 'http://host/api/v1/harness/cassettes')
    assert.equal(calls[7].method, 'GET')

    assert.equal(calls[8].url, 'http://host/api/v1/harness/cassettes/cassette.json')
    assert.equal(calls[8].method, 'GET')

    assert.equal(calls[9].url, 'http://host/api/v1/harness/eval')
    assert.equal(calls[9].method, 'POST')
    assert.match(calls[9].body ?? '', /"dataset":"test.yaml"/)

    assert.equal(calls[10].url, 'http://host/api/v1/harness/run')
    assert.equal(calls[10].method, 'POST')
    assert.match(calls[10].body ?? '', /"prompt":"test prompt"/)

    assert.equal(calls[11].url, 'http://host/api/v1/harness/replay')
    assert.equal(calls[11].method, 'POST')
    assert.match(calls[11].body ?? '', /"cassettePath":"cassette.json"/)

    assert.equal(calls[12].url, 'http://host/api/v1/projects/my-proj/harness/tasks/task-1/stop')
    assert.equal(calls[12].method, 'POST')

    assert.equal(calls[13].url, 'http://host/api/v1/projects/my-proj/harness/jobs/job_1/stop')
    assert.equal(calls[13].method, 'POST')

    assert.equal(calls[14].url, 'http://host/api/v1/harness/jobs/job_2/stop')
    assert.equal(calls[14].method, 'POST')

    assert.equal(calls[15].url, 'http://host/api/v1/projects/my-proj/harness/overview')
    assert.equal(calls[15].method, 'GET')

    assert.equal(calls[16].url, 'http://host/api/v1/projects/my-proj/harness/jobs')
    assert.equal(calls[16].method, 'GET')

    assert.equal(calls[17].url, 'http://host/api/v1/projects/my-proj/harness/jobs/job_1')
    assert.equal(calls[17].method, 'GET')

    assert.equal(calls[18].url, 'http://host/api/v1/projects/my-proj/harness/history')
    assert.equal(calls[18].method, 'GET')

    assert.equal(calls[19].url, 'http://host/api/v1/projects/my-proj/harness/history/run_1.json')
    assert.equal(calls[19].method, 'GET')
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('REST client passes trajectory paging options in query parameters', async () => {
  const originalFetch = globalThis.fetch
  const calls: { url: string; method: string }[] = []
  globalThis.fetch = async (input, init) => {
    const req = new Request(input, init)
    calls.push({ url: req.url, method: req.method })
    return new Response(JSON.stringify({}), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }

  try {
    const api = createApi('http://host', 'secret-token')
    await api.inspectHarnessJob('job_1', { page: 2, limit: 25 })
    await api.getHarnessHistoryDetail('run_1.json', { page: 3, pageSize: 50, offset: 100 })
    await api.inspectProjectHarnessJob('my-proj', 'job_1', { page: 1, limit: 10 })
    await api.getProjectHistoryDetail('my-proj', 'run_1.json', { page: 4, limit: 20 })

    assert.equal(calls[0].url, 'http://host/api/v1/harness/jobs/job_1?page=2&limit=25')
    assert.equal(
      calls[1].url,
      'http://host/api/v1/harness/history/run_1.json?page=3&pageSize=50&offset=100',
    )
    assert.equal(
      calls[2].url,
      'http://host/api/v1/projects/my-proj/harness/jobs/job_1?page=1&limit=10',
    )
    assert.equal(
      calls[3].url,
      'http://host/api/v1/projects/my-proj/harness/history/run_1.json?page=4&limit=20',
    )

    await api.listProjectHistory('my-proj', { page: 2, limit: 15 })
    await api.listHarnessHistory({ page: 1, pageSize: 30 })
    assert.equal(calls[4].url, 'http://host/api/v1/projects/my-proj/harness/history?page=2&limit=15')
    assert.equal(calls[5].url, 'http://host/api/v1/harness/history?page=1&pageSize=30')
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('REST client patches project task schedules', async () => {
  const originalFetch = globalThis.fetch
  let request: Request | undefined
  globalThis.fetch = async (input, init) => {
    request = new Request(input, init)
    return new Response(JSON.stringify({ id: 'nightly', cron: '0 2 * * *', schedulePaused: true }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }
  try {
    const updated = await createApi('http://host', 'secret').patchProjectTaskSchedule(
      'my-proj',
      'nightly',
      { paused: true },
    )
    assert.equal(request?.url, 'http://host/api/v1/projects/my-proj/harness/tasks/nightly/schedule')
    assert.equal(request?.method, 'PATCH')
    assert.equal(updated.schedulePaused, true)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('REST client drafts a project task from the chat', async () => {
  const originalFetch = globalThis.fetch
  let request: Request | undefined
  let timeoutSignal: AbortSignal | null | undefined
  globalThis.fetch = async (input, init) => {
    request = new Request(input, init)
    timeoutSignal = init?.signal
    return new Response(
      JSON.stringify({
        reply: 'Split into two subtasks.',
        source: 'heuristic',
        draft: { id: 'task-gps', largeTask: true, subtasks: [] },
      }),
      {
        status: 200,
        headers: { 'content-type': 'application/json' },
      },
    )
  }
  try {
    const drafted = await createApi('http://host', 'secret').draftProjectTask('my-proj', {
      messages: [{ role: 'user', content: 'Add GPS notifications' }],
    })
    assert.equal(request?.url, 'http://host/api/v1/projects/my-proj/harness/tasks/draft')
    assert.equal(request?.method, 'POST')
    assert.match(await request!.text(), /Add GPS notifications/)
    assert.equal(drafted.reply, 'Split into two subtasks.')
    assert.equal(drafted.draft?.id, 'task-gps')
    assert.equal(timeoutSignal ?? null, null)

    timeoutSignal = undefined
    await createApi('http://host', 'secret').draftProjectTask('my-proj', {
      messages: [{ role: 'user', content: 'Split the GPS work' }],
      agent: 'codex',
      sessionId: 'taskdraft_codex_my-proj',
    })
    assert.equal(timeoutSignal ?? null, null)
    const tuiBody = await request!.text()
    assert.match(tuiBody, /"agent":"codex"/)
    assert.match(tuiBody, /taskdraft_codex_my-proj/)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('TUI start and prompt calls can wait for a turn while screen polling keeps its timeout', async () => {
  const originalFetch = globalThis.fetch
  const calls: Request[] = []
  const signals: (AbortSignal | null | undefined)[] = []
  globalThis.fetch = async (input, init) => {
    calls.push(new Request(input, init))
    signals.push(init?.signal)
    return new Response('{}', { status: 200 })
  }
  try {
    const api = createApi('http://host', 'secret')
    await api.startTuiSession('my-proj', { agent: 'grok', initialPrompt: 'hello' })
    await api.promptTuiSession('my-proj', 'grok_123', { prompt: 'hello', wait: true })
    await api.listTuiSessions('my-proj')
    await api.readTuiSession('my-proj', 'grok_123')

    assert.equal(signals[0] ?? null, null)
    assert.equal(signals[1] ?? null, null)
    assert.ok(signals[2])
    assert.ok(signals[3])
    assert.equal(calls[1].url, 'http://host/api/v1/projects/my-proj/tui-sessions/grok_123/prompt')
    assert.equal(calls[1].method, 'POST')
    assert.equal(calls[1].headers.get('X-Secret-Key'), 'secret')
    assert.deepEqual(await calls[1].json(), { prompt: 'hello', wait: true })
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('TUI model catalog and switch methods call expected routes', async () => {
  const originalFetch = globalThis.fetch
  const calls: Request[] = []
  globalThis.fetch = async (input, init) => {
    calls.push(new Request(input, init))
    return new Response(JSON.stringify({ success: true }), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  try {
    const api = createApi('http://host', 'secret')
    await api.getTuiAgentModels('codex')
    await api.getTuiAgentModels('codex', true)
    await api.refreshTuiAgentModels('codex')
    await api.switchTuiSessionModel('sess_123', 'gpt-5-codex')
    await api.switchProjectTuiSessionModel('my-proj', 'sess_123', 'gpt-5-codex')

    assert.equal(calls[0].url, 'http://host/api/v1/tui-agents/codex/models')
    assert.equal(calls[0].method, 'GET')
    assert.equal(calls[1].url, 'http://host/api/v1/tui-agents/codex/models?refresh=true')
    assert.equal(calls[1].method, 'GET')
    assert.equal(calls[2].url, 'http://host/api/v1/tui-agents/codex/models/refresh')
    assert.equal(calls[2].method, 'POST')
    assert.equal(calls[3].url, 'http://host/api/v1/tui-sessions/sess_123/model')
    assert.equal(calls[3].method, 'POST')
    assert.deepEqual(await calls[3].json(), { model: 'gpt-5-codex' })
    assert.equal(calls[4].url, 'http://host/api/v1/projects/my-proj/tui-sessions/sess_123/model')
    assert.equal(calls[4].method, 'POST')
    assert.deepEqual(await calls[4].json(), { model: 'gpt-5-codex' })
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('ordinary REST calls still use the short timeout', async () => {
  const originalFetch = globalThis.fetch
  let signal: AbortSignal | null | undefined
  globalThis.fetch = async (_input, init) => {
    signal = init?.signal
    return new Response(JSON.stringify({ projects: [] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }
  try {
    await createApi('http://host', 'secret').listProjects()
    assert.ok(signal)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('timeout options allow configuring or disabling request timeouts', async () => {
  const originalFetch = globalThis.fetch
  const signals: (AbortSignal | null | undefined)[] = []
  globalThis.fetch = async (_input, init) => {
    signals.push(init?.signal)
    return new Response(JSON.stringify([]), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }
  try {
    // 0 means no timeout (signal should be null/undefined)
    const apiUnlimited = createApi('http://host', 'secret', {
      timeoutMs: 0,
      historyTimeoutMs: 0,
    })
    await apiUnlimited.listProjects()
    await apiUnlimited.listProjectHistory('my-proj')
    assert.equal(signals[0] ?? null, null)
    assert.equal(signals[1] ?? null, null)

    // Specific timeout provides an abort signal
    const apiCustom = createApi('http://host', 'secret', {
      timeoutMs: 25_000,
      historyTimeoutMs: 120_000,
    })
    await apiCustom.listProjects()
    await apiCustom.listProjectHistory('my-proj')
    assert.ok(signals[2])
    assert.ok(signals[3])
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('normalizeHistoryResponse formats arrays and paged objects uniformly', () => {
  const arrayRes = [
    { id: '1', fileName: '1.json', taskId: 't1', jobType: 'task', status: 'success', stepCount: 1, toolCallsCount: 0, durationMs: 10, startedAt: '' },
  ] as any
  const normalizedArray = normalizeHistoryResponse(arrayRes)
  assert.equal(normalizedArray.items.length, 1)
  assert.equal(normalizedArray.pagination.total, 1)
  assert.equal(normalizedArray.pagination.page, 1)

  const pagedRes = {
    items: arrayRes,
    pagination: { page: 2, limit: 10, total: 25, totalPages: 3 },
  }
  const normalizedPaged = normalizeHistoryResponse(pagedRes)
  assert.equal(normalizedPaged.items.length, 1)
  assert.equal(normalizedPaged.pagination.page, 2)
  assert.equal(normalizedPaged.pagination.totalPages, 3)
})

test('network monitoring authenticates the request and preserves cancellation', async () => {
  const originalFetch = globalThis.fetch
  const controller = new AbortController()
  let request: Request | undefined
  globalThis.fetch = async (input, init) => {
    request = new Request(input, init)
    return new Response(JSON.stringify({ checkedAt: '2026-10-14T00:00:00Z', endpoints: [], proxies: [] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }
  try {
    await createApi('http://host', 'secret').getNetworkStatus(controller.signal)
    assert.equal(request?.url, 'http://host/api/v1/network/status')
    assert.equal(request?.headers.get('X-Secret-Key'), 'secret')
    assert.equal(request?.signal.aborted, false)
    controller.abort()
    assert.equal(request?.signal.aborted, true)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('memory monitor log authenticates the request and preserves cancellation', async () => {
  const originalFetch = globalThis.fetch
  const controller = new AbortController()
  let request: Request | undefined
  globalThis.fetch = async (input, init) => {
    request = new Request(input, init)
    return new Response(JSON.stringify({ blocked: false, path: '/tmp/memory_monitor.jsonl', entries: [] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }
  try {
    await createApi('http://host', 'secret').getMemoryLog(25, controller.signal)
    assert.equal(request?.url, 'http://host/api/v1/harness/memory-log?limit=25')
    assert.equal(request?.headers.get('X-Secret-Key'), 'secret')
    assert.equal(request?.signal.aborted, false)
    controller.abort()
    assert.equal(request?.signal.aborted, true)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('REST client sends extraPrompt when running a dynamic-prompt task', async () => {
  const originalFetch = globalThis.fetch
  let request: Request | undefined
  globalThis.fetch = async (input, init) => {
    request = new Request(input, init)
    return new Response(JSON.stringify({ status: 'success' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }
  try {
    await createApi('http://host', 'secret').runProjectTask('my-proj', 'task-review', {
      extraPrompt: 'Look at the parser',
    })
    assert.equal(
      request?.url,
      'http://host/api/v1/projects/my-proj/harness/tasks/task-review/run',
    )
    assert.equal(request?.method, 'POST')
    assert.match(await request!.text(), /"extraPrompt":"Look at the parser"/)
  } finally {
    globalThis.fetch = originalFetch
  }
})

function bodyInitToBytes(body: BodyInit | undefined): Uint8Array {
  if (body instanceof Uint8Array) return body
  if (body instanceof ArrayBuffer) return new Uint8Array(body)
  throw new Error(`unexpected fetch body type: ${Object.prototype.toString.call(body)}`)
}

test('REST client writes original file bytes instead of a UTF-8 JSON string', async () => {
  const originalFetch = globalThis.fetch
  let request: Request | undefined
  let capturedBody: BodyInit | undefined
  globalThis.fetch = async (input, init) => {
    capturedBody = init?.body as BodyInit | undefined
    request = new Request(input, init)
    return new Response(JSON.stringify({ success: true, path: 'uploads/spec.pdf' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }
  try {
    const pdfBytes = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34, 0x0a, 0x89, 0x00])
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    const api = createApi('http://host', 'secret')

    await api.writeFileBytes('my-proj', 'uploads/spec.pdf', pdfBytes)
    assert.equal(
      request?.url,
      'http://host/api/v1/projects/my-proj/files/bytes?path=uploads%2Fspec.pdf',
    )
    assert.equal(request?.method, 'PUT')
    assert.equal(request?.headers.get('Content-Type'), 'application/octet-stream')
    assert.notEqual(request?.headers.get('Content-Type'), 'application/json')
    const sentPdf = bodyInitToBytes(capturedBody)
    assert.deepEqual(Array.from(sentPdf), Array.from(pdfBytes))
    const asText = new TextDecoder().decode(sentPdf)
    assert.equal(asText.startsWith('{'), false)
    assert.equal(asText.includes('"content"'), false)

    await api.writeFileBytes('my-proj', 'uploads/icon.png', pngBytes)
    assert.equal(
      request?.url,
      'http://host/api/v1/projects/my-proj/files/bytes?path=uploads%2Ficon.png',
    )
    const sentPng = bodyInitToBytes(capturedBody)
    assert.deepEqual(Array.from(sentPng), Array.from(pngBytes))
    assert.equal(sentPng[0], 0x89)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('REST client supports lazy getProject and getProjectInsight', async () => {
  const originalFetch = globalThis.fetch
  const urls: string[] = []
  globalThis.fetch = async input => {
    urls.push(String(input))
    return new Response(JSON.stringify({ project: {}, insight: { exists: true, entryCount: 0, entries: [], truncated: false } }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }
  try {
    const api = createApi('http://host', 'secret')
    await api.getProject('my-proj')
    await api.getProject('my-proj', { lazy: true })
    await api.getProjectInsight('my-proj')
    assert.equal(urls[0], 'http://host/api/v1/projects/my-proj')
    assert.equal(urls[1], 'http://host/api/v1/projects/my-proj?lazy=true')
    assert.equal(urls[2], 'http://host/api/v1/projects/my-proj/insight')
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('REST client reads and updates OpenDuck config', async () => {
  const originalFetch = globalThis.fetch
  const calls: { url: string; method: string; body?: string }[] = []
  globalThis.fetch = async (input, init) => {
    const req = new Request(input, init)
    calls.push({ url: req.url, method: req.method, body: init?.body ? String(init.body) : undefined })
    return new Response(JSON.stringify({ entries: [] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }
  try {
    const api = createApi('http://host', 'secret')
    await api.getAppConfig()
    await api.getProvidersConfig()
    await api.updateProvidersConfig({
      majorProvider: 'openai',
      secondaryProvider: null,
      providers: [
        {
          name: 'openai',
          enabled: true,
          model: 'gpt-4o',
          fastModel: null,
          secondaryModel: null,
        },
      ],
    })
    await api.getProxiesConfig()
    await api.getTuiAgentProxies()
    await api.updateTuiAgentProxies({
      agents: [{ agent: 'grok', httpsProxy: 'http://127.0.0.1:2087' }],
    })
    await api.updateProxiesConfig({
      proxies: [
        { id: 'clash', url: 'http://127.0.0.1:7890', description: 'Clash proxy' },
      ],
    })
    await api.upsertAppConfig('OLLAMA_HOST', 'http://127.0.0.1:11434')
    await api.updateHarnessConfig({
      maxTurns: 40,
      stagnationThreshold: null,
      explorationBudget: null,
      periodicReviewInterval: null,
      circuitBreakerEnabled: true,
    })
    await api.updateJudgeConfig({
      provider: 'laya',
      endpoint: 'http://localhost:8732/api/laya',
      timeoutMs: 350,
      fallbackOnError: true,
      points: [{ id: 'tool.risk', mode: 'off' }],
    })
    await api.removeAppConfig('OLLAMA_HOST')
    await api.removeJudgeConfig()
    await api.getProjectProvidersConfig('my-proj')
    await api.updateProjectProvidersConfig('my-proj', {
      majorProvider: 'openai',
      majorModel: 'gpt-4o',
      secondaryProvider: 'anthropic',
      secondaryModel: 'claude-3-5-sonnet',
      providers: {
        openai: { enabled: true, model: 'gpt-4o' },
      },
    })
    assert.deepEqual(
      calls.map(call => `${call.method} ${call.url}`),
      [
        'GET http://host/api/v1/config',
        'GET http://host/api/v1/config/providers',
        'PUT http://host/api/v1/config/providers',
        'GET http://host/api/v1/config/proxies',
        'GET http://host/api/v1/config/tui-sessions',
        'PUT http://host/api/v1/config/tui-sessions',
        'PUT http://host/api/v1/config/proxies',
        'PUT http://host/api/v1/config',
        'PUT http://host/api/v1/config/harness',
        'PUT http://host/api/v1/config/judge',
        'DELETE http://host/api/v1/config?key=OLLAMA_HOST',
        'DELETE http://host/api/v1/config/judge',
        'GET http://host/api/v1/projects/my-proj/providers',
        'PUT http://host/api/v1/projects/my-proj/providers',
      ],
    )
    assert.equal(JSON.parse(calls[2]?.body ?? '{}').majorProvider, 'openai')
    assert.equal(JSON.parse(calls[5]?.body ?? '{}').agents[0].httpsProxy, 'http://127.0.0.1:2087')
    assert.equal(JSON.parse(calls[6]?.body ?? '{}').proxies[0].id, 'clash')
    assert.equal(calls[7]?.body, JSON.stringify({ key: 'OLLAMA_HOST', value: 'http://127.0.0.1:11434' }))
    assert.equal(JSON.parse(calls[8]?.body ?? '{}').maxTurns, 40)
    assert.equal(JSON.parse(calls[13]?.body ?? '{}').majorProvider, 'openai')
    assert.equal(JSON.parse(calls[13]?.body ?? '{}').secondaryProvider, 'anthropic')
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('provider refresh posts the encoded route and v2 bodies are sent unchanged', async () => {
  const originalFetch = globalThis.fetch
  const calls: { url: string; method: string; body?: string }[] = []
  globalThis.fetch = async (input, init) => {
    const req = new Request(input, init)
    calls.push({ url: req.url, method: req.method, body: init?.body ? String(init.body) : undefined })
    if (req.method === 'POST') {
      return new Response(JSON.stringify({
        started: ['open ai'],
        skipped: [{ providerId: 'other', reason: 'alreadyRefreshing' }],
      }), { status: 202, headers: { 'content-type': 'application/json' } })
    }
    return new Response(JSON.stringify({ providers: [] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }
  try {
    const api = createApi('http://host', 'secret')
    const plan = await api.refreshProviderModels('open ai')
    await api.updateProvidersConfig({
      selectionVersion: 2,
      majorProvider: 'ark',
      majorModel: 'deepseek-v3',
      secondaryProvider: 'ark',
      secondaryProviderModel: null,
      providers: [
        { name: 'ark', enabled: true, fastModel: null, secondaryModel: null, proxy: null },
      ],
    })
    assert.equal(plan.started[0], 'open ai')
    assert.equal(plan.skipped[0]?.reason, 'alreadyRefreshing')
    assert.equal(calls[0]?.method, 'POST')
    assert.equal(calls[0]?.url, 'http://host/api/v1/config/providers/open%20ai/models/refresh')
    const put = JSON.parse(calls[1]?.body ?? '{}')
    assert.equal(put.selectionVersion, 2)
    assert.equal(put.majorModel, 'deepseek-v3')
    assert.equal(put.secondaryProviderModel, null)
    assert.equal('model' in put.providers[0], false)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('git routes get long git-specific timeouts', async () => {
  const originalFetch = globalThis.fetch
  const urls: string[] = []
  const signals: (AbortSignal | null | undefined)[] = []
  globalThis.fetch = async (input, init) => {
    urls.push(new Request(input, init).url)
    signals.push(init?.signal)
    return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
  }
  try {
    const api = createApi('http://host', 'secret')
    await api.commitGitChanges('my-proj', 'feat: thing', [])
    await api.generateGitCommitMessage('my-proj', [])
    await api.stageGitFiles('my-proj', ['a.txt'])
    await api.unstageGitFiles('my-proj', ['a.txt'])
    await api.discardGitFiles('my-proj', ['a.txt'])
    await api.getGitStatus('my-proj')
    await api.getGitRepositories('my-proj')
    await api.runGitRepositoryAction('my-proj', { path: 'packages/ui', action: 'pull' })

    assert.ok(signals[0], 'commit should carry an abort signal')
    assert.ok(signals[1], 'commit-message should carry an abort signal')
    assert.ok(signals[2], 'stage should carry an abort signal')
    assert.ok(signals[3], 'unstage should carry an abort signal')
    assert.ok(signals[4], 'discard should carry an abort signal')
    assert.ok(signals[5], 'status should carry an abort signal')
    assert.ok(signals[6], 'repositories should carry an abort signal')
    assert.ok(signals[7], 'repositories action should carry an abort signal')
    assert.ok(urls[0].endsWith('/git/commit'))
    assert.ok(urls[5].endsWith('/git/status'))
    assert.ok(urls[6].endsWith('/git/repositories'))
    assert.ok(urls[7].endsWith('/git/repositories/action'))
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('git request budgets use their dedicated tiers', () => {
  assert.equal(GIT_COMMIT_TIMEOUT_MS, 300_000)
  assert.ok(GIT_COMMIT_TIMEOUT_MS > (30 + 60 + 120 + 30) * 1_000)
  assert.equal(GIT_COMMIT_TIMEOUT_MS - 240_000, 60_000)
  assert.equal(GIT_COMMIT_MESSAGE_TIMEOUT_MS, 90_000)
  assert.equal(GIT_MUTATE_TIMEOUT_MS, 120_000)
  assert.equal(GIT_READ_TIMEOUT_MS, 30_000)
  assert.equal(DEFAULT_REQUEST_TIMEOUT_MS, 12_000)
})

function scheduledTimeouts(t: TestContext): number[] {
  const scheduled: number[] = []
  const originalSetTimeout = globalThis.setTimeout
  t.mock.method(globalThis, 'setTimeout', (...args: Parameters<typeof setTimeout>) => {
    scheduled.push(Number(args[1]))
    return originalSetTimeout(...args)
  })
  t.mock.method(globalThis, 'fetch', async () =>
    new Response('{}', {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }),
  )
  return scheduled
}

function installTimeoutSources(store: Record<string, string>): () => void {
  const windowDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'window')
  const hadEnv = Object.prototype.hasOwnProperty.call(process.env, 'VITE_API_TIMEOUT_MS')
  const previousEnv = process.env.VITE_API_TIMEOUT_MS
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    writable: true,
    value: {
      localStorage: {
        getItem(key: string) {
          return Object.prototype.hasOwnProperty.call(store, key) ? store[key] : null
        },
      },
    },
  })
  return () => {
    if (windowDescriptor) Object.defineProperty(globalThis, 'window', windowDescriptor)
    else Reflect.deleteProperty(globalThis, 'window')
    if (hadEnv) process.env.VITE_API_TIMEOUT_MS = previousEnv
    else delete process.env.VITE_API_TIMEOUT_MS
  }
}

test('git routes schedule their dedicated timeout tiers', async (t) => {
  const scheduled = scheduledTimeouts(t)
  const api = createApi('http://host', 'secret')
  await api.commitGitChanges('my-proj', 'feat: thing', [])
  await api.generateGitCommitMessage('my-proj', [])
  await api.stageGitFiles('my-proj', ['a.txt'])
  await api.unstageGitFiles('my-proj', ['a.txt'])
  await api.discardGitFiles('my-proj', ['a.txt'])
  await api.getGitStatus('my-proj')
  await api.getGitLog('my-proj', 150)
  await api.commitGitChanges('runner', 'feat: thing', [])
  assert.deepEqual(scheduled, [
    300_000, 90_000, 120_000, 120_000, 120_000, 30_000, 30_000, 300_000,
  ])
})

test('git route timeouts ignore generic overrides', async (t) => {
  const scheduled = scheduledTimeouts(t)
  const store: Record<string, string> = {}
  const restore = installTimeoutSources(store)
  const cases: Array<{
    name: string
    timeoutMs?: number
    stored?: string
    env?: string
    expected: number[]
  }> = [
    { name: 'no overrides', expected: [300_000, 30_000, 12_000] },
    { name: 'timeoutMs 12000', timeoutMs: 12_000, expected: [300_000, 30_000, 12_000] },
    { name: 'timeoutMs 0', timeoutMs: 0, expected: [300_000, 30_000] },
    { name: 'timeoutMs 600000', timeoutMs: 600_000, expected: [300_000, 30_000, 600_000] },
    { name: 'localStorage 12000', stored: '12000', expected: [300_000, 30_000, 12_000] },
    { name: 'localStorage 0', stored: '0', expected: [300_000, 30_000] },
    { name: 'localStorage 600000', stored: '600000', expected: [300_000, 30_000, 600_000] },
    { name: 'env 12000', env: '12000', expected: [300_000, 30_000, 12_000] },
    { name: 'env 0', env: '0', expected: [300_000, 30_000] },
    { name: 'env 600000', env: '600000', expected: [300_000, 30_000, 600_000] },
  ]
  try {
    for (const item of cases) {
      scheduled.length = 0
      for (const key of Object.keys(store)) delete store[key]
      if (item.stored !== undefined) store['openduck.api.timeoutMs'] = item.stored
      if (item.env === undefined) delete process.env.VITE_API_TIMEOUT_MS
      else process.env.VITE_API_TIMEOUT_MS = item.env
      const api = createApi(
        'http://host',
        'secret',
        item.timeoutMs === undefined ? {} : { timeoutMs: item.timeoutMs },
      )
      await api.commitGitChanges('my-proj', 'feat: thing', [])
      await api.getGitStatus('my-proj')
      await api.listProjects()
      assert.deepEqual(scheduled, item.expected, item.name)
    }
  } finally {
    restore()
  }
})

test('ordinary routes keep caller, storage, then environment timeout precedence', async (t) => {
  const scheduled = scheduledTimeouts(t)
  const store: Record<string, string> = { 'openduck.api.timeoutMs': '23000' }
  const restore = installTimeoutSources(store)
  process.env.VITE_API_TIMEOUT_MS = '34000'
  try {
    await createApi('http://host', '', { timeoutMs: 45_000 }).listProjects()
    await createApi('http://host').listProjects()
    delete store['openduck.api.timeoutMs']
    await createApi('http://host').listProjects()
    assert.deepEqual(scheduled, [45_000, 23_000, 34_000])
  } finally {
    restore()
  }
})

test('REST client calls git repository action endpoint with correct payload and method', async () => {
  const originalFetch = globalThis.fetch
  const calls: { url: string; method: string; body?: string }[] = []
  globalThis.fetch = async (input, init) => {
    calls.push({
      url: String(input),
      method: init?.method ?? 'GET',
      body: init?.body ? String(init.body) : undefined,
    })
    return new Response(JSON.stringify({ success: true, action: 'pull', path: 'packages/ui' }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })
  }

  try {
    const api = createApi('http://host', 'secret')
    await api.runGitRepositoryAction('my-proj', {
      path: 'packages/ui',
      action: 'pull',
    })
    await api.executeGitRepositoryAction('my-proj', {
      path: 'packages/ui',
      action: 'commit',
      message: 'feat: explicit commit',
    })
    await api.runGitRepositoryAction('my-proj', {
      path: 'packages/ui',
      action: 'push',
    })

    assert.equal(calls.length, 3)
    assert.equal(calls[0].url, 'http://host/api/v1/projects/my-proj/git/repositories/action')
    assert.equal(calls[0].method, 'POST')
    assert.deepEqual(JSON.parse(calls[0].body!), { path: 'packages/ui', action: 'pull' })

    assert.equal(calls[1].url, 'http://host/api/v1/projects/my-proj/git/repositories/action')
    assert.equal(calls[1].method, 'POST')
    assert.deepEqual(JSON.parse(calls[1].body!), {
      path: 'packages/ui',
      action: 'commit',
      message: 'feat: explicit commit',
    })

    assert.equal(calls[2].url, 'http://host/api/v1/projects/my-proj/git/repositories/action')
    assert.equal(calls[2].method, 'POST')
    assert.deepEqual(JSON.parse(calls[2].body!), { path: 'packages/ui', action: 'push' })
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('REST client calls git log, diff, and show with subdirectory repo path', async () => {
  const originalFetch = globalThis.fetch
  const calls: { url: string; method: string }[] = []

  globalThis.fetch = async (input, init) => {
    calls.push({
      url: String(input),
      method: init?.method ?? 'GET',
    })
    return new Response(JSON.stringify({ isRepo: true, commits: [] }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })
  }

  try {
    const api = createApi('http://host', 'secret')
    await api.getGitLog('my-proj', 100, 'packages/nested')
    await api.getGitShow('my-proj', 'c0ffee', 'packages/nested')
    await api.getGitDiff('my-proj', 'src/index.ts', false, 'packages/nested')

    assert.equal(calls.length, 3)
    assert.equal(calls[0].url, 'http://host/api/v1/projects/my-proj/git/log?limit=100&path=packages%2Fnested')
    assert.equal(calls[1].url, 'http://host/api/v1/projects/my-proj/git/show?sha=c0ffee&path=packages%2Fnested')
    assert.equal(calls[2].url, 'http://host/api/v1/projects/my-proj/git/diff?path=src%2Findex.ts&repo=packages%2Fnested')
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('listProjectHistory forwards caller AbortSignal and aborts without timeout message', async () => {
  const originalFetch = globalThis.fetch
  const controller = new AbortController()
  let receivedSignal: AbortSignal | null | undefined

  globalThis.fetch = async (_input, init) => {
    receivedSignal = init?.signal
    return new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => {
        reject(new DOMException('Aborted', 'AbortError'))
      })
    })
  }

  try {
    const api = createApi('http://host', 'secret', { historyTimeoutMs: 60_000 })
    const promise = api.listProjectHistory('my-proj', { page: 1, limit: 20 }, controller.signal)
    assert.ok(receivedSignal)
    controller.abort()
    await assert.rejects(promise, (err: Error) => {
      assert.equal(err.name, 'AbortError')
      assert.ok(!err.message.includes('timed out'))
      return true
    })
  } finally {
    globalThis.fetch = originalFetch
  }
})
