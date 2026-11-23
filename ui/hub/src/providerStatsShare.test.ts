import assert from 'node:assert/strict'
import test from 'node:test'
import {
  formatProviderStatsModelLine,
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

test('markdown receipt is the call statistics plus the model breakdown', () => {
  const md = renderProviderStatsMarkdown(stats)
  assert.ok(md.startsWith('## LLM Provider Call Statistics\n'))
  assert.ok(md.includes('Task `overnight-routing`'))
  assert.ok(md.includes('- **Invocations**: 12 (11 succeeded, 1 failed)'))
  assert.ok(md.includes('- **Success rate**: 91.7%'))
  assert.ok(md.includes('- **Retries**: 2'))
  assert.ok(md.includes('- **Avg latency**: 840 ms'))
  assert.ok(md.includes('- **Tokens**: 120,000 (100,000 prompt / 20,000 output)'))
  assert.ok(md.includes('- **Estimated cost**: $0.0421'))
  assert.ok(md.includes('## Breakdown by Model'))
  assert.ok(md.includes('**Routing mode**: Economy model ×8, Regular model ×4'))
  assert.ok(md.includes('Regular model · `anthropic` / `claude-sonnet`'))
  assert.ok(md.endsWith('OpenDuck harness\n'))
})

test('markdown omits cost and routing when the run has neither', () => {
  const md = renderProviderStatsMarkdown({
    ...stats,
    totalCost: null,
    byModel: {
      'ollama:llama': {
        provider: 'ollama',
        model: 'llama',
        totalCalls: 1,
        successfulCalls: 1,
        avgDurationMs: 10,
        inputTokens: 1,
        outputTokens: 1,
        totalTokens: 2,
      },
    },
  })
  assert.equal(md.includes('Estimated cost'), false)
  assert.equal(md.includes('Routing mode'), false)
  assert.ok(md.includes('`ollama` / `llama` — 1 call, 1/1 ok, 10 ms, 1 / 1 tokens'))
})

test('zh-CN markdown uses the Chinese provider-stats labels', () => {
  const md = renderProviderStatsMarkdown(stats, 'zh-CN')
  assert.ok(md.startsWith('## LLM 提供商调用统计\n'))
  assert.ok(md.includes('任务 `overnight-routing`'))
  assert.ok(md.includes('- **调用次数**: 12（11 次成功，1 次失败）'))
  assert.ok(md.includes('- **成功率**: 91.7%'))
  assert.ok(md.includes('- **平均延迟**: 840 毫秒'))
  assert.ok(md.includes('- **token**: 120,000（100,000 提示 / 20,000 输出）'))
  assert.ok(md.includes('- **预估费用**: $0.0421'))
  assert.ok(md.includes('## 按模型分类'))
  assert.ok(md.includes('**路由模式**: Economy 模型 ×8, Regular 模型 ×4'))
  assert.ok(
    md.includes(
      'Economy 模型 · `openai` / `gpt-4o-mini` — 8 次调用，7/8 成功，420 毫秒，60,000 / 12,000 token，$0.0121',
    ),
  )
  assert.ok(md.endsWith('OpenDuck 任务调度\n'))
  assert.equal(
    formatProviderStatsModelLine(
      {
        provider: 'ollama',
        model: null,
        totalCalls: 1,
        successfulCalls: 1,
        avgDurationMs: 10,
        inputTokens: 1,
        outputTokens: 1,
        totalTokens: 2,
      },
      'zh-CN',
    ),
    '`ollama` / `未知模型` — 1 次调用，1/1 成功，10 毫秒，1 / 1 token',
  )
})
