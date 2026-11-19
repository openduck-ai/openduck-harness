import test from 'node:test'
import assert from 'node:assert/strict'
import type { HarnessRunResponse } from '@aaif/goose-hub-core'
import {
  formatDuration,
  escapeHtml,
  formatInlineMarkdown,
  markdownToHtml,
  buildTaskPdfData,
  generateTaskPdfHtml,
  generateTaskPdfBinary,
  exportTaskPdf,
  encodePdfUtf16Hex,
  wrapLines,
  charWidth,
  stripMarkdownForPdf,
} from './taskPdfExport.ts'

test('formatDuration formats milliseconds into human-readable strings', () => {
  assert.equal(formatDuration(0), '0s')
  assert.equal(formatDuration(450), '450ms')
  assert.equal(formatDuration(1250), '1.25s')
  assert.equal(formatDuration(65000), '1m 5s')
  assert.equal(formatDuration(125000), '2m 5s')
})

test('escapeHtml prevents XSS characters', () => {
  assert.equal(escapeHtml('<script>alert("xss")</script>'), '&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;')
  assert.equal(escapeHtml("Tom & Jerry's"), 'Tom &amp; Jerry&#039;s')
})

test('formatInlineMarkdown converts inline markdown', () => {
  assert.equal(formatInlineMarkdown('Use `git status` command'), 'Use <code>git status</code> command')
  assert.equal(formatInlineMarkdown('This is **bold** and *italic*'), 'This is <strong>bold</strong> and <em>italic</em>')
  assert.equal(
    formatInlineMarkdown('[OpenDuck](https://openduck.ai)'),
    '<a href="https://openduck.ai" target="_blank" rel="noopener noreferrer">OpenDuck</a>',
  )
})

test('markdownToHtml converts headings, lists, code blocks, tables and quotes', () => {
  const md = [
    '# Conclusion Title',
    'Task finished cleanly.',
    '## Key Results',
    '- Verified unit tests',
    '- Deployed migration',
    '1. Step one',
    '2. Step two',
    '> Important notice',
    '```bash',
    'cargo test',
    '```',
    '| Feature | Status |',
    '|---|---|',
    '| Export | Ready |',
  ].join('\n')

  const html = markdownToHtml(md)
  assert.ok(html.includes('<h1>Conclusion Title</h1>'))
  assert.ok(html.includes('<p>Task finished cleanly.</p>'))
  assert.ok(html.includes('<h2>Key Results</h2>'))
  assert.ok(html.includes('<ul>'))
  assert.ok(html.includes('<li>Verified unit tests</li>'))
  assert.ok(html.includes('<ol>'))
  assert.ok(html.includes('<li>Step one</li>'))
  assert.ok(html.includes('<blockquote>Important notice</blockquote>'))
  assert.ok(html.includes('<pre><code>cargo test</code></pre>'))
  assert.ok(html.includes('<table class="pdf-table">'))
  assert.ok(html.includes('<th>Feature</th>'))
  assert.ok(html.includes('<td>Ready</td>'))
})

test('buildTaskPdfData extracts task basic info and conclusion', () => {
  const run: HarnessRunResponse = {
    taskId: 'task-build-index',
    status: 'success',
    stepCount: 12,
    toolCallsCount: 5,
    durationMs: 4200,
    finalAnswer: 'All index operations were completed.',
    projectSlug: 'analytics-svc',
    trajectory: {
      taskId: 'task-build-index',
      policyName: 'agent-fifo',
      startedAt: '2026-10-26T04:00:00Z',
      completedAt: '2026-10-26T04:00:04Z',
      steps: [
        {
          stepNumber: 1,
          agentAction: { kind: 'CallTools', toolCalls: [] },
          promptMessages: [],
          tokenUsage: { inputTokens: 500, outputTokens: 120, totalTokens: 620 },
        },
      ],
    },
    continuation: {
      taskId: 'task-build-index',
      createdAt: '2026-10-26T04:00:04Z',
      stopReason: 'completed',
      compactedSummary: 'Summary of steps',
      completedSubtasks: [
        {
          subtaskId: 'st-1',
          title: 'Build table schema',
          status: 'success',
          modifiedFiles: ['schema.sql'],
          summary: 'Schema applied successfully.',
          stepCount: 4,
        },
      ],
      subtaskPlan: [],
    },
  }

  const data = buildTaskPdfData(run, { taskName: 'Index Construction' })

  assert.equal(data.taskId, 'task-build-index')
  assert.equal(data.taskName, 'Index Construction')
  assert.equal(data.projectSlug, 'analytics-svc')
  assert.equal(data.status, 'SUCCESS')
  assert.equal(data.policyName, 'agent-fifo')
  assert.equal(data.durationMs, 4200)
  assert.equal(data.durationFormatted, '4.20s')
  assert.equal(data.totalSteps, 12)
  assert.equal(data.toolCallsCount, 5)
  assert.equal(data.finalAnswer, 'All index operations were completed.')
  assert.equal(data.subtasks.length, 1)
  assert.equal(data.subtasks[0].subtaskId, 'st-1')
  assert.equal(data.subtasks[0].summary, 'Schema applied successfully.')
  assert.equal(data.totalTokens, 620)
})

test('buildTaskPdfData carries the receipt and renders it in HTML and binary output', () => {
  const run: HarnessRunResponse = {
    taskId: 'task-orchestrated',
    status: 'success',
    stepCount: 20,
    toolCallsCount: 9,
    durationMs: 5400000,
    finalAnswer: 'Refactor complete.',
    projectSlug: 'openduck',
    trajectory: { taskId: 'task-orchestrated', policyName: 'orchestrator', steps: [] },
    receipt: {
      taskId: 'task-orchestrated',
      status: 'success',
      durationMs: 5400000,
      stepCount: 20,
      toolCallsCount: 9,
      filesModified: ['src/a.rs', 'src/b.rs', 'src/c.rs'],
      commitCount: 4,
      testPassRate: 0.98,
      testSummary: 'test result: ok. 98 passed; 2 failed',
      totalCost: 1.15,
      roleCosts: { scheduler: 0.08, design: 0.42, coding: 0.5, review: 0.15 },
      singleFlagshipCost: 9.8,
      savings: 8.65,
      savingsRatio: 0.882,
      modelCosts: { 'gpt-4o-mini': 0.08, 'claude-opus': 0.42, 'grok-code': 0.65 },
    },
  }

  const data = buildTaskPdfData(run)
  assert.equal(data.receipt?.totalCost, 1.15)
  assert.equal(data.receipt?.filesModified.length, 3)
  assert.equal(data.receipt?.commitCount, 4)

  const html = generateTaskPdfHtml(data)
  assert.ok(html.includes('$1.15'), 'html should show the actual total cost')
  assert.ok(html.includes('$9.80'), 'html should show the single-flagship baseline')
  assert.ok(html.includes('88%'), 'html should show the savings percentage')
  assert.ok(html.includes('98%'), 'html should show the test pass rate')

  const binary = generateTaskPdfBinary(data)
  assert.ok(binary.length > 0)
  // Text runs are stored as `<UTF-16BE hex>` strings, so decode them back
  // before asserting on the rendered receipt content.
  const text = Array.from(
    new TextDecoder('utf-8').decode(binary).matchAll(/<([0-9a-fA-F]+)>/g),
    m => {
      let decoded = ''
      for (let i = 0; i + 4 <= m[1].length; i += 4) {
        decoded += String.fromCharCode(parseInt(m[1].slice(i, i + 4), 16))
      }
      return decoded
    },
  ).join('\n')

  assert.ok(text.includes('$1.15'), 'binary pdf should embed the total cost')
  assert.ok(text.includes('$9.80'), 'binary pdf should embed the flagship baseline')
  assert.ok(text.includes('88%'), 'binary pdf should embed the savings percentage')
  assert.ok(text.includes('98%'), 'binary pdf should embed the test pass rate')
})

test('generateTaskPdfHtml generates complete HTML document with metadata and conclusion', () => {
  const data = {
    taskId: 'task-7788',
    taskName: 'Data Pipeline',
    projectSlug: 'etl-core',
    status: 'SUCCESS',
    policyName: 'agent',
    startedAt: '2026-10-26T04:10:00Z',
    completedAt: '2026-10-26T04:10:30Z',
    durationMs: 30000,
    durationFormatted: '30.00s',
    totalSteps: 8,
    toolCallsCount: 4,
    totalTokens: 2500,
    inputTokens: 2000,
    outputTokens: 500,
    finalAnswer: 'Pipeline executed with 10,000 rows processed.',
    subtasks: [
      {
        subtaskId: 'st-101',
        title: 'Extract from S3',
        status: 'success',
        summary: 'Extracted 10k rows cleanly.',
      },
    ],
    error: null,
    exportDate: '2026-10-26 05:00:00',
  }

  const html = generateTaskPdfHtml(data)
  assert.ok(html.includes('Task-task-7788-Report'))
  assert.ok(html.includes('task-7788'))
  assert.ok(html.includes('Data Pipeline'))
  assert.ok(html.includes('etl-core'))
  assert.ok(html.includes('SUCCESS'))
  assert.ok(html.includes('30.00s'))
  assert.ok(html.includes('Pipeline executed with 10,000 rows processed.'))
  assert.ok(html.includes('st-101'))
  assert.ok(html.includes('Extract from S3'))
  assert.ok(html.includes('Extracted 10k rows cleanly.'))
})

test('generateTaskPdfBinary produces a valid PDF 1.4 binary', () => {
  const data = {
    taskId: 'task-bin-pdf',
    taskName: 'Binary PDF Test',
    projectSlug: 'test-project',
    status: 'SUCCESS',
    policyName: 'agent',
    startedAt: '2026-10-26T04:20:00Z',
    completedAt: '2026-10-26T04:20:10Z',
    durationMs: 10000,
    durationFormatted: '10.00s',
    totalSteps: 5,
    toolCallsCount: 2,
    totalTokens: 1200,
    inputTokens: 1000,
    outputTokens: 200,
    finalAnswer: 'Validation passed successfully without warnings.',
    subtasks: [
      {
        subtaskId: 'st-1',
        title: 'Run Lint',
        status: 'success',
        summary: 'Zero warnings.',
      },
    ],
    error: null,
    exportDate: '2026-10-26 05:00:00',
  }

  const bytes = generateTaskPdfBinary(data)
  const text = new TextDecoder('latin1').decode(bytes)

  assert.ok(text.startsWith('%PDF-1.4'))
  assert.ok(text.includes('/Type /Catalog'))
  assert.ok(text.includes('/Type /Pages'))
  assert.ok(text.includes('/STSong-Light'))
  assert.ok(text.includes('/UniGB-UTF16-H'))
  const rawHex = (s: string) => encodePdfUtf16Hex(s).slice(1, -1)
  assert.ok(text.includes(rawHex('task-bin-pdf')))
  assert.ok(text.includes(encodePdfUtf16Hex('Validation passed successfully without warnings.')))
  assert.ok(text.includes('startxref'))
  assert.ok(text.trim().endsWith('%%EOF'))
})

test('generateTaskPdfBinary correctly encodes Chinese without garbled characters', () => {
  const data = {
    taskId: 'task-chinese-999',
    taskName: '知识库向量检索构建',
    projectSlug: 'rag-service',
    status: 'SUCCESS',
    policyName: 'agent',
    startedAt: '2026-10-26T04:20:00Z',
    completedAt: '2026-10-26T04:20:10Z',
    durationMs: 10000,
    durationFormatted: '10.00s',
    totalSteps: 5,
    toolCallsCount: 2,
    totalTokens: 1200,
    inputTokens: 1000,
    outputTokens: 200,
    finalAnswer: '已成功修复数据库索引问题并执行迁移验证。测试用例全部通过。',
    subtasks: [
      {
        subtaskId: 'st-01',
        title: '分词插件安装与表结构迁移',
        status: 'success',
        summary: 'pgvector 插件已加载，表结构迁移成功。',
      },
    ],
    error: null,
    exportDate: '2026-10-26 05:00:00',
  }

  const bytes = generateTaskPdfBinary(data)
  const text = new TextDecoder('latin1').decode(bytes)

  // Verify that Chinese characters are not converted into '????'
  assert.ok(!text.includes('????'))
  const rawHex = (s: string) => encodePdfUtf16Hex(s).slice(1, -1)
  // Verify Chinese text is properly encoded in UTF-16BE hex
  assert.ok(text.includes(rawHex('知识库向量检索构建')))
  assert.ok(text.includes(encodePdfUtf16Hex('已成功修复数据库索引问题并执行迁移验证。测试用例全部通过。')))
  assert.ok(text.includes(rawHex('分词插件安装与表结构迁移')))
  assert.ok(text.includes(rawHex('pgvector 插件已加载，表结构迁移成功。')))
})

test('charWidth measures CJK and ASCII widths accurately', () => {
  assert.equal(charWidth('a'), 1)
  assert.equal(charWidth('1'), 1)
  assert.equal(charWidth(' '), 1)
  assert.equal(charWidth('中'), 2)
  assert.equal(charWidth('文'), 2)
  assert.equal(charWidth('，'), 2)
  assert.equal(charWidth('。'), 2)
})

test('wrapLines wraps mixed CJK and English without stranding punctuation', () => {
  const text = '已成功修复数据库索引问题并执行迁移验证。所有数据均已对齐，测试用例全部通过。'
  const lines = wrapLines(text, 20)
  assert.ok(lines.length > 1)
  // Ensure lines do not start with Chinese comma or period
  for (const l of lines) {
    assert.ok(!l.startsWith('，') && !l.startsWith('。'))
  }
})

test('stripMarkdownForPdf removes markdown symbols', () => {
  const md = '### 总结\n**已完成**所有测试，请参见 [文档](https://openduck.ai)'
  const stripped = stripMarkdownForPdf(md)
  assert.ok(!stripped.includes('###'))
  assert.ok(!stripped.includes('**'))
  assert.ok(stripped.includes('已完成所有测试，请参见 文档 (https://openduck.ai)'))
})

test('exportTaskPdf routes to appropriate method without throwing', () => {
  const run: HarnessRunResponse = {
    taskId: 'task-route-test',
    status: 'success',
    stepCount: 1,
    toolCallsCount: 0,
    durationMs: 500,
    finalAnswer: 'All done',
    trajectory: {
      taskId: 'task-route-test',
      policyName: 'agent',
      startedAt: '2026-10-26T04:00:00Z',
      steps: [],
    },
  }

  // In test environment, window/document are absent so it gracefully uses binary fallback
  assert.doesNotThrow(() => {
    exportTaskPdf(run, { method: 'download' })
  })
  assert.doesNotThrow(() => {
    exportTaskPdf(run, { method: 'preview' })
  })
  assert.doesNotThrow(() => {
    exportTaskPdf(run, { method: 'print' })
  })
})
