import assert from 'node:assert/strict'
import test from 'node:test'
import {
  economyHeadline,
  formatReceiptDuration,
  receiptFileCount,
  receiptRoleRows,
  renderReceiptMarkdown,
  savingsHeadline,
} from './receiptCard.ts'

const receipt = {
  taskId: 'overnight',
  status: 'Success',
  durationMs: 754_000,
  stepCount: 12,
  toolCallsCount: 7,
  filesModified: ['src/a.rs'],
  filesChanged: 4,
  commitCount: 2,
  testPassRate: 0.75,
  testSummary: 'test result: ok. 3 passed; 1 failed',
  totalCost: 1.15,
  roleCosts: { scheduler: 0.08, design: 0.42, coding: 0.5, review: 0.15 },
  singleFlagshipCost: 9.8,
  flagshipModel: 'gpt-5-pro',
  savings: 8.65,
  savingsRatio: 0.882,
  modelCosts: { 'deepseek:deepseek-chat': 0.08 },
}

test('savings headline matches the share line', () => {
  assert.equal(
    savingsHeadline(receipt),
    'Total: $1.15 vs Single-Flagship Est: $9.80 — Saved 88%',
  )
  assert.equal(
    savingsHeadline({ ...receipt, savingsRatio: 0, totalCost: 2, singleFlagshipCost: 1 }),
    'Total: $2.00 vs Single-Flagship Est: $1.00',
  )
  assert.equal(savingsHeadline({ ...receipt, totalCost: null }), null)
})

test('duration, file count, and role scoreboard', () => {
  assert.equal(formatReceiptDuration(754_000), '12.6m')
  assert.equal(formatReceiptDuration(12_000), '12.0s')
  assert.equal(receiptFileCount(receipt), 4)
  assert.equal(receiptFileCount({ filesModified: ['a', 'b'], filesChanged: 1 }), 2)
  const roles = receiptRoleRows({ design: 1.2 })
  assert.deepEqual(
    roles.map((role) => role.role),
    ['scheduler', 'design', 'coding', 'review'],
  )
  assert.equal(roles[0].cost, 0)
  assert.equal(roles[1].cost, 1.2)
})

test('markdown copy includes the headline, roles, and diff file count', () => {
  const md = renderReceiptMarkdown(receipt)
  assert.ok(md.includes('## 🧾 Task Settlement Receipt'))
  assert.ok(md.includes('- **Duration**: 12.6m'))
  assert.ok(md.includes('- **Files modified**: 4'))
  assert.ok(md.includes('- **Commits**: 2'))
  assert.ok(md.includes('- **Tests**: 75% pass'))
  assert.ok(md.includes('- Scheduler: $0.08'))
  assert.ok(md.includes('- Review: $0.15'))
  assert.ok(md.includes('> 💰 **Total: $1.15 vs Single-Flagship Est: $9.80 — Saved 88%**'))
  assert.ok(md.includes('> Baseline `gpt-5-pro` at $15 / $120 per 1M tokens'))
})

test('markdown copy shows per-model tokens and the economy route', () => {
  const md = renderReceiptMarkdown({
    ...receipt,
    modelUsage: [
      {
        provider: 'adaptive',
        model: 'gpt-4o-mini',
        adaptiveTier: 'economy',
        inputTokens: 1_000_000,
        outputTokens: 0,
        cost: 0.15,
        source: 'provider',
      },
      {
        provider: 'codex',
        model: 'gpt-5.3-codex',
        inputTokens: 80_000,
        outputTokens: 2_000,
        cost: 0.4,
        source: 'tui',
      },
    ],
    economyCost: 0.15,
    economyRegularCost: 2.5,
    economySavings: 2.35,
    economySavingsRatio: 0.94,
    economyBaselineModel: 'sibling-regular',
  })
  assert.equal(
    economyHeadline({
      economyCost: 0.15,
      economyRegularCost: 2.5,
      economySavingsRatio: 0.94,
    }),
    'Economy route: $0.15 vs Regular Est: $2.50 — Saved 94%',
  )
  assert.ok(md.includes('**Tokens by model**'))
  assert.ok(md.includes('`adaptive:economy:gpt-4o-mini`: 1,000,000 in / 0 out · $0.15'))
  assert.ok(md.includes('`codex:gpt-5.3-codex`: 80,000 in / 2,000 out · $0.40 · tui'))
  assert.ok(md.includes('> 🪙 **Economy route: $0.15 vs Regular Est: $2.50 — Saved 94%**'))
  assert.ok(md.includes('> Regular model `sibling-regular`'))
})
