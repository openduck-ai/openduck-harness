import assert from 'node:assert/strict'
import test from 'node:test'
import {
  collectTuiAgentUsage,
  formatProviderStatsModelLine,
  resolveTuiUsage,
  providerStatsModeCounts,
  providerStatsModelRows,
  renderProviderStatsMarkdown,
  type ProviderStatsShare,
} from './providerStatsShare.ts'

const stats: ProviderStatsShare = {
  taskId: 'overnight-routing',
  totalCalls: 12,
  successfulCalls: 11,
  failedCalls: 1,
  totalRetries: 2,
  avgDurationMs: 840.4,
  inputTokens: 100_000,
  outputTokens: 20_000,
  totalTokens: 120_000,
  totalCost: 0.0421,
  byModel: {
    'anthropic:regular:claude-sonnet': {
      provider: 'anthropic',
      model: 'claude-sonnet',
      adaptiveTier: 'regular',
      totalCalls: 4,
      successfulCalls: 4,
      avgDurationMs: 1200,
      inputTokens: 40_000,
      outputTokens: 8_000,
      totalTokens: 48_000,
      totalCost: 0.03,
    },
    'openai:economy:gpt-4o-mini': {
      provider: 'openai',
      model: 'gpt-4o-mini',
      adaptiveTier: 'economy',
      totalCalls: 8,
      successfulCalls: 7,
      avgDurationMs: 420.2,
      inputTokens: 60_000,
      outputTokens: 12_000,
      totalTokens: 72_000,
      totalCost: 0.0121,
    },
  },
}

test('model rows sort by call count and mode counts follow the tier', () => {
  const rows = providerStatsModelRows(stats)
  assert.deepEqual(
    rows.map((row) => row.model),
    ['gpt-4o-mini', 'claude-sonnet'],
  )
  assert.deepEqual(providerStatsModeCounts(rows), [
    { mode: 'economy', calls: 8 },
    { mode: 'regular', calls: 4 },
  ])
  assert.equal(
    formatProviderStatsModelLine(rows[0]),
    'Economy model · `openai` / `gpt-4o-mini` — 8 calls, 7/8 ok, 420 ms, 60,000 / 12,000 tokens, $0.0121',
  )
})

const claim = { totalCost: 1.15, singleFlagshipCost: 9.8, savingsRatio: 0.882 }

test('markdown is the savings line plus at most three proof lines', () => {
  const md = renderProviderStatsMarkdown({
    ...stats,
    claim,
    tuiAgents: [
      {
        agent: 'codex',
        model: 'gpt-5.3-codex',
        calls: 2,
        sessions: 1,
        inputTokens: 80_000,
        outputTokens: 2_000,
      },
    ],
  })
  assert.equal(
    md.split('\n')[0],
    'Total: $1.15 vs Single-Flagship Est: $9.80 — Saved 88%',
  )
  assert.ok(md.includes('- Economy route · gpt-4o-mini'))
  assert.ok(md.includes('- Regular route · claude-sonnet'))
  assert.ok(md.includes('- TUI session · 82,000 tokens'))
  assert.equal(md.includes('Success rate'), false)
  assert.equal(md.includes('Avg latency'), false)
  assert.equal(md.includes('Retries'), false)
  assert.ok(md.includes('Task `overnight-routing`'))
})

test('a run that did not cost less has no share card copy', () => {
  const md = renderProviderStatsMarkdown({ ...stats, claim: { ...claim, savingsRatio: 0 } })
  assert.equal(md, 'This run did not cost less than the single-flagship estimate.\n')
})

test('zh-CN card copy uses the Chinese savings sentence', () => {
  const md = renderProviderStatsMarkdown(
    {
      ...stats,
      claim,
      tuiAgents: [
        {
          agent: 'codex',
          model: 'gpt-5.3-codex',
          calls: 1,
          sessions: 1,
          inputTokens: 80_000,
          outputTokens: 2_000,
        },
      ],
    },
    'zh-CN',
  )
  assert.ok(md.startsWith('这次任务 $1.15，单旗舰模型估算 $9.80，省了 88%\n'))
  assert.ok(md.includes('- 经济路由 · gpt-4o-mini'))
  assert.ok(md.includes('- 常规路由 · claude-sonnet'))
  assert.ok(md.includes('- TUI 会话 · 82,000 token'))
  assert.equal(md.includes('成功率'), false)
  assert.equal(md.includes('平均延迟'), false)
})

const tuiSteps = [
  {
    agentAction: {
      CallTools: [
        { id: 't1', name: 'tui_agent', arguments: { agent: 'codex', session_id: 'codex_1', prompt: 'design' } },
        { id: 't2', name: 'tui_agent_start', arguments: { agent: 'grok', prompt: 'code' } },
        { id: 'skip', name: 'shell', arguments: { command: 'true' } },
      ],
    },
    toolResults: [
      {
        id: 't1',
        name: 'tui_agent',
        output:
          'Session ready\n\n{"usage":[{"agent":"codex","model":"gpt-5.3-codex","inputTokens":80,"outputTokens":8,"costUsd":0.02}]}',
      },
      {
        id: 't2',
        name: 'tui_agent_start',
        output:
          '{"session_id":"grok_1","initial_turn":{"usage":[{"agent":"grok","model":"grok-4.7","inputTokens":40,"outputTokens":4}]}}',
      },
      { id: 'skip', name: 'shell', output: 'ok' },
    ],
  },
  {
    agentAction: {
      CallTools: [{ id: 't3', name: 'tui_agent__tui_agent_prompt', arguments: { agent: 'codex', session_id: 'codex_1' } }],
    },
    toolResults: [
      {
        id: 't3',
        name: 'tui_agent_prompt',
        output: '{"usage":[{"agent":"codex","model":"gpt-5.3-codex","inputTokens":20,"outputTokens":2,"costUsd":0.01}]}',
      },
    ],
  },
]

test('tui agent usage sums session deltas and ignores other tools', () => {
  const usage = collectTuiAgentUsage(tuiSteps)
  assert.equal(usage.calls, 3)
  assert.equal(usage.sessions, 2)
  assert.equal(usage.rows[0]?.model, 'gpt-5.3-codex')
  assert.equal(usage.rows[0]?.inputTokens, 100)
  assert.equal(usage.rows[0]?.outputTokens, 10)
  assert.equal(usage.rows[0]?.calls, 2)
  assert.equal(usage.rows[0]?.sessions, 1)
  assert.ok(Math.abs((usage.rows[0]?.totalCost ?? 0) - 0.03) < 1e-9)
  assert.equal(usage.rows[1]?.agent, 'grok')
  assert.equal(usage.rows[1]?.inputTokens, 40)
  assert.equal(usage.rows[1]?.totalCost, null)
})

test('the share card keeps one TUI token total and the busiest model in each tier', () => {
  const usage = collectTuiAgentUsage(tuiSteps)
  const md = renderProviderStatsMarkdown({
    ...stats,
    claim,
    byModel: {
      ...stats.byModel,
      'openai:economy:small': {
        provider: 'openai',
        model: 'small-economy',
        adaptiveTier: 'economy',
        totalCalls: 1,
        successfulCalls: 1,
        avgDurationMs: 10,
        inputTokens: 10,
        outputTokens: 1,
        totalTokens: 11,
      },
    },
    tuiAgents: usage.rows,
    tuiSessions: usage.sessions,
  })
  assert.ok(md.includes('- Economy route · gpt-4o-mini'))
  assert.equal(md.includes('small-economy'), false)
  assert.ok(md.includes('- TUI session · 154 tokens'))
  assert.equal(md.includes('gpt-5.3-codex'), false)
  assert.equal(md.includes('grok-4.7'), false)
})

test('usage nested in a text block and a receipt fallback still count', () => {
  const wrapped = collectTuiAgentUsage([
    {
      agentAction: {
        CallTools: [{ id: 't1', name: 'tui_agent__tui_agent', arguments: { agent: 'codex' } }],
      },
      toolResults: [
        {
          id: 't1',
          output: JSON.stringify({
            content: [
              {
                type: 'text',
                text: 'Session: codex_9\n\n{"usage":[{"agent":"codex","model":"gpt-5.3-codex","inputTokens":12,"outputTokens":3}]}',
              },
            ],
          }),
        },
      ],
    },
  ])
  assert.equal(wrapped.rows[0]?.inputTokens, 12)
  assert.equal(wrapped.sessions, 1)

  const resolved = resolveTuiUsage(
    [{ agentAction: { CallTools: [] }, toolResults: [] }],
    [
      {
        provider: 'codex',
        model: 'gpt-5.3-codex',
        calls: 2,
        inputTokens: 80,
        outputTokens: 8,
        cost: 0.4,
        source: 'tui',
      },
      { provider: 'openai', model: 'gpt-4o', calls: 1, inputTokens: 10, outputTokens: 1, source: 'provider' },
    ],
  )
  assert.equal(resolved.rows.length, 1)
  assert.equal(resolved.rows[0]?.inputTokens, 80)
  assert.equal(resolved.calls, 2)
})

test('a tui call without a usage trailer still counts and does not invent tokens', () => {
  const usage = collectTuiAgentUsage([
    {
      action: {
        call_tools: [{ id: 't1', name: 'tui_agent', arguments: { agent: 'agy', sessionId: 'agy_1' } }],
      },
      tool_results: [{ id: 't1', name: 'tui_agent', output: 'session started', is_error: false }],
    },
  ])
  assert.equal(usage.calls, 1)
  assert.equal(usage.sessions, 1)
  assert.equal(usage.rows[0]?.inputTokens, 0)
  const md = renderProviderStatsMarkdown({
    ...stats,
    claim,
    tuiAgents: usage.rows,
    tuiSessions: usage.sessions,
  })
  assert.equal(md.includes('TUI session'), false)
  assert.equal(md.includes('agy'), false)
})
