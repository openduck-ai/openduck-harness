import { translate } from './i18n/index.ts'
import type {
  HarnessJudgmentRecord,
  HarnessRunResponse,
  HarnessTrajectoryStep,
  ProviderCallRecord,
  ProviderCallStats,
  TaskProviderStats,
} from '@aaif/goose-hub-core'

export type { HarnessJudgmentRecord, ProviderCallRecord, ProviderCallStats, TaskProviderStats }

export interface ParsedToolCall {
  id?: string
  name: string
  arguments?: Record<string, unknown> | string
}

export interface ParsedAgentAction {
  kind: 'final_answer' | 'call_tools' | 'yield_control' | 'request_input' | 'raw'
  finalAnswer?: string
  toolCalls?: ParsedToolCall[]
  yieldReason?: string
  prompt?: string
  raw: unknown
}

/**
 * Parses any agentAction representation (Rust enum serialized to JSON, camelCase, snake_case, etc.)
 * into a structured normalized format for trajectory UI rendering.
 */
export function parseAgentAction(action: unknown): ParsedAgentAction {
  if (action === null || action === undefined) {
    return { kind: 'raw', raw: action }
  }

  let obj = action
  if (typeof action === 'string') {
    const trimmed = action.trim()
    if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
      try {
        obj = JSON.parse(trimmed)
      } catch {
        return { kind: 'raw', raw: action }
      }
    } else {
      return { kind: 'raw', raw: action }
    }
  }

  if (typeof obj !== 'object' || obj === null) {
    return { kind: 'raw', raw: action }
  }

  const record = obj as Record<string, unknown>

  // 1. FinalAnswer / final_answer / finalAnswer
  const finalAns = record.FinalAnswer ?? record.finalAnswer ?? record.final_answer
  if (finalAns !== undefined && finalAns !== null) {
    const text = typeof finalAns === 'string' ? finalAns : JSON.stringify(finalAns, null, 2)
    return { kind: 'final_answer', finalAnswer: text, raw: action }
  }
  if (record.type === 'FinalAnswer' || record.type === 'final_answer') {
    const text = record.answer ?? record.content ?? record.text ?? record.prompt
    if (text !== undefined && text !== null) {
      return {
        kind: 'final_answer',
        finalAnswer: typeof text === 'string' ? text : JSON.stringify(text, null, 2),
        raw: action,
      }
    }
  }

  // 2. CallTools / call_tools / callTools
  const tools = record.CallTools ?? record.callTools ?? record.call_tools ?? record.tools
  if (Array.isArray(tools)) {
    const toolCalls: ParsedToolCall[] = tools.map(t => parseToolCallRecord(t))
    return { kind: 'call_tools', toolCalls, raw: action }
  }

  // 3. YieldControl / yield_control / yieldControl
  const yieldCtrl = record.YieldControl ?? record.yieldControl ?? record.yield_control
  if (yieldCtrl !== undefined && yieldCtrl !== null) {
    const reason =
      typeof yieldCtrl === 'object' && yieldCtrl !== null
        ? ((yieldCtrl as Record<string, unknown>).reason as string) ?? JSON.stringify(yieldCtrl)
        : String(yieldCtrl)
    return { kind: 'yield_control', yieldReason: reason, raw: action }
  }

  // 4. RequestInput / request_input / requestInput
  const reqInput = record.RequestInput ?? record.requestInput ?? record.request_input
  if (reqInput !== undefined && reqInput !== null) {
    const prompt =
      typeof reqInput === 'object' && reqInput !== null
        ? ((reqInput as Record<string, unknown>).prompt as string) ?? JSON.stringify(reqInput)
        : String(reqInput)
    return { kind: 'request_input', prompt, raw: action }
  }

  return { kind: 'raw', raw: action }
}

export type TranscriptConclusionTone = 'success' | 'failure' | 'warning' | 'neutral'

export function describeTranscriptConclusion(options: {
  status: string
  hasFailureReason: boolean
}): { title: string; tone: TranscriptConclusionTone } {
  const status = options.status.toLowerCase()
  switch (status) {
    case 'success':
      return { title: translate('trajectory.helper.completed'), tone: 'success' }
    case 'failure':
    case 'error':
      return { title: translate('trajectory.helper.failed'), tone: 'failure' }
    case 'timeout':
      return { title: translate('trajectory.helper.timedOut'), tone: 'warning' }
    case 'cancelled':
      return { title: translate('trajectory.helper.cancelled'), tone: 'warning' }
    case 'skipped':
      return { title: translate('trajectory.helper.skipped'), tone: 'neutral' }
    case 'running':
      return { title: translate('trajectory.helper.inProgress'), tone: 'neutral' }
    default:
      return { title: translate('trajectory.helper.conclusion'), tone: 'neutral' }
  }
}

/**
 * Extracts a concise failure reason from a run's continuation checkpoint or metadata.
 */
export function extractFailureReason(run: HarnessRunResponse | null | undefined): string | null {
  if (!run) return null
  const statusStr = String(run.status || '').toLowerCase()
  if (statusStr === 'success' || statusStr === 'running') return null

  // 1. Explicit error field on run
  if (typeof run.error === 'string' && run.error.trim().length > 0) {
    const err = run.error.trim()
    if (!err.startsWith('### Subtask') && err !== run.finalAnswer?.trim()) {
      return err
    }
  }

  // 2. Check continuation.error if present and not a raw subtasks dump or identical to finalAnswer
  if (
    run.continuation?.error &&
    typeof run.continuation.error === 'string' &&
    run.continuation.error.trim().length > 0
  ) {
    const err = run.continuation.error.trim()
    if (!err.startsWith('### Subtask') && err !== run.finalAnswer?.trim()) {
      return err
    }
  }

  // 3. Check failed subtask in continuation.completedSubtasks
  const completed = run.continuation?.completedSubtasks as
    | Array<{
        subtaskId?: string
        title?: string
        status?: unknown
        summary?: string
        outputCheck?: string
        stepsTaken?: number
        stepCount?: number
      }>
    | undefined
  if (Array.isArray(completed)) {
    const failedSub = completed.find(
      s => s.status && String(s.status).toLowerCase() !== 'success',
    )
    if (failedSub) {
      const name = failedSub.title || failedSub.subtaskId || translate('trajectory.helper.subtaskFallback')
      if (failedSub.outputCheck) {
        return translate('trajectory.helper.subtaskCheckFailed', { name, check: failedSub.outputCheck })
      }
      if (
        failedSub.summary &&
        !failedSub.summary.startsWith('Finished with status:') &&
        !failedSub.summary.startsWith('### Subtask')
      ) {
        return translate('trajectory.helper.subtaskFailed', { name, summary: failedSub.summary })
      }
      const steps = failedSub.stepsTaken ?? failedSub.stepCount
      return steps
        ? translate('trajectory.helper.subtaskEndedWithSteps', { name, status: String(failedSub.status), steps })
        : translate('trajectory.helper.subtaskEnded', { name, status: String(failedSub.status) })
    }
  }

  // 4. Check continuation.resumeSubtaskId
  if (run.continuation?.resumeSubtaskId) {
    const resumeId = run.continuation.resumeSubtaskId
    const plan = run.continuation?.subtaskPlan
    const subtask = Array.isArray(plan)
      ? plan.find(s => s.id === resumeId)
      : undefined
    const name = subtask?.title || resumeId
    const maxTurns = subtask?.maxTurns
    return maxTurns
      ? translate('trajectory.helper.subtaskInterruptedWithLimit', { name, id: resumeId, turns: maxTurns })
      : translate('trajectory.helper.subtaskInterrupted', { name, id: resumeId })
  }

  // 5. Default based on status and step count
  const steps = run.stepCount || run.trajectory?.steps?.length || 0
  if (statusStr === 'cancelled') {
    return translate('trajectory.helper.executionCancelled', { steps })
  }
  return steps
    ? translate('trajectory.helper.executionEndedWithSteps', { status: run.status, steps })
    : translate('trajectory.helper.executionEnded', { status: run.status })
}

/**
 * Extracts the final agent answer from a HarnessRunResponse,
 * falling back to the last FinalAnswer step in the trajectory if top-level field is absent.
 */
export function extractFinalAnswer(run: HarnessRunResponse | null | undefined): string | null {
  if (!run) return null

  let ans: string | null = null
  if (typeof run.finalAnswer === 'string' && run.finalAnswer.trim().length > 0) {
    ans = run.finalAnswer
  } else {
    const steps = run.trajectory?.steps
    if (Array.isArray(steps)) {
      for (let i = steps.length - 1; i >= 0; i--) {
        const step = steps[i] as HarnessTrajectoryStep
        const parsed = parseAgentAction(step.agentAction)
        if (parsed.kind === 'final_answer' && parsed.finalAnswer && parsed.finalAnswer.trim().length > 0) {
          ans = parsed.finalAnswer
          break
        }
      }
    }
  }

  const statusStr = String(run.status || '').toLowerCase()
  if (statusStr !== 'success' && statusStr !== 'running') {
    const reason = extractFailureReason(run)
    if (reason) {
      const { title } = describeTranscriptConclusion({
        status: String(run.status || ''),
        hasFailureReason: Boolean(reason.trim()),
      })
      const historicalTitles: Record<string, string> = {
        failure: '❌ Task Failed',
        timeout: '⚠️ Task Incomplete / Timed Out',
        cancelled: '⚠️ Task Incomplete / Cancelled',
        skipped: 'Task Skipped',
      }
      // Historical headings are stored in English, regardless of the display locale.
      const historicalHeading = `## ${historicalTitles[statusStr] ?? 'Task Conclusion'} (${run.status})`
      const heading = `## ${title} (${run.status})`
      const failureReason = translate('trajectory.helper.failureReason', { reason })
      if (!ans) {
        return `${heading}\n\n${failureReason}`
      }
      if (!ans.includes(historicalHeading) && !ans.includes(heading) && !ans.includes('Failure Reason') && !ans.includes('Task Failed') && !ans.includes('Task Incomplete')) {
        return `${heading}\n\n${failureReason}\n\n---\n\n${ans}`
      }
    }
  }

  return ans
}

/**
 * Formats tool arguments for preview display in step cards.
 */
export function formatToolArguments(args: unknown): string {
  if (args === null || args === undefined) return ''
  if (typeof args === 'string') {
    try {
      const parsed = JSON.parse(args)
      return JSON.stringify(parsed, null, 2)
    } catch {
      return args
    }
  }
  return JSON.stringify(args, null, 2)
}

const HARNESS_TOOL_PURPOSE: Record<string, string> = {
  shell: 'trajectory.helper.shellPurpose',
  read_file: 'trajectory.helper.readPurpose',
  write_file: 'trajectory.helper.writePurpose',
  list_dir: 'trajectory.helper.listPurpose',
  grep_search: 'trajectory.helper.searchPurpose',
  consult_advisor: 'trajectory.helper.advisorPurpose',
}

function shortToolName(name: string): string {
  const idx = name.lastIndexOf('__')
  return idx >= 0 ? name.slice(idx + 2) : name
}

function toolArgsRecord(args?: Record<string, unknown> | string): Record<string, unknown> {
  if (args === undefined || args === null) return {}
  if (typeof args === 'string') {
    try {
      const parsed = JSON.parse(args)
      return asRecord(parsed) ?? { value: args }
    } catch {
      return { value: args }
    }
  }
  return args
}

function stringArg(record: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return undefined
}

function truncateToolDesc(value: string, max = 96): string {
  return value.length > max ? `${value.slice(0, max - 1)}…` : value
}

/** One-line Agent Log summary of what a tool call did. */
export function describeToolCall(name: string, args?: Record<string, unknown> | string): string {
  const tool = shortToolName(name)
  const record = toolArgsRecord(args)

  switch (tool) {
    case 'shell': {
      const command = stringArg(record, 'command')
      return command ? translate('trajectory.helper.runCommand', { command: truncateToolDesc(command) }) : translate(HARNESS_TOOL_PURPOSE.shell)
    }
    case 'read_file': {
      const path = stringArg(record, 'path')
      return path ? translate('trajectory.helper.readPath', { path }) : translate(HARNESS_TOOL_PURPOSE.read_file)
    }
    case 'write_file': {
      const path = stringArg(record, 'path')
      return path ? translate('trajectory.helper.writePath', { path }) : translate(HARNESS_TOOL_PURPOSE.write_file)
    }
    case 'list_dir': {
      const path = stringArg(record, 'path')
      return path ? translate('trajectory.helper.listPath', { path }) : translate('trajectory.helper.listRoot')
    }
    case 'grep_search': {
      const query = stringArg(record, 'query')
      if (!query) return translate(HARNESS_TOOL_PURPOSE.grep_search)
      const path = stringArg(record, 'path')
      return path ? translate('trajectory.helper.searchPath', { query: truncateToolDesc(query, 64), path }) : translate('trajectory.helper.search', { query: truncateToolDesc(query, 72) })
    }
    case 'consult_advisor': {
      const advisor = stringArg(record, 'command') ?? translate('trajectory.helper.advisor')
      const prompt = stringArg(record, 'prompt')
      return prompt ? translate('trajectory.helper.askAdvisor', { advisor, prompt: truncateToolDesc(prompt, 72) }) : translate('trajectory.helper.consultAdvisor', { advisor })
    }
    case 'tui_agent_start':
      return translate('trajectory.helper.startTui', { agent: stringArg(record, 'agent') ?? translate('trajectory.helper.agent') })
    case 'tui_agent_prompt':
      return translate('trajectory.helper.promptTui', { id: stringArg(record, 'session_id') ?? '' }).trim()
    case 'tui_agent_read':
      return translate('trajectory.helper.readTui', { id: stringArg(record, 'session_id') ?? '' }).trim()
    case 'tui_agent_keys':
      return translate('trajectory.helper.keysTui', { id: stringArg(record, 'session_id') ?? '' }).trim()
    case 'tui_agent_list':
      return translate('trajectory.helper.listTui')
    case 'tui_agent_stop':
      return translate('trajectory.helper.stopTui', { id: stringArg(record, 'session_id') ?? '' }).trim()
    default: {
      const purpose = HARNESS_TOOL_PURPOSE[tool]
      if (purpose) return translate(purpose)
      const preview =
        stringArg(record, 'path', 'command', 'query', 'prompt', 'url', 'name', 'value') ??
        Object.entries(record)
          .filter(([, value]) => typeof value === 'string' && value.trim())
          .map(([key, value]) => `${key}: ${String(value).trim()}`)[0]
      return preview ? truncateToolDesc(preview) : ''
    }
  }
}

export type ToolPresentationKind = 'shell' | 'read' | 'write' | 'search' | 'list' | 'advisor' | 'other'

export interface PresentedToolCall {
  summary: string
  kind: ToolPresentationKind
  language: string
  argsText: string
  outputText?: string
  diffText?: string
  path?: string
}

const TOOL_EXTENSION_LANGUAGE: Record<string, string> = {
  rs: 'rust',
  ts: 'typescript',
  tsx: 'typescript',
  js: 'javascript',
  jsx: 'javascript',
  py: 'python',
  go: 'go',
  md: 'markdown',
  json: 'json',
  toml: 'toml',
  yaml: 'yaml',
  yml: 'yaml',
  css: 'css',
  html: 'html',
  sh: 'shell',
}

function toolPresentationKind(name: string): ToolPresentationKind {
  switch (shortToolName(name)) {
    case 'shell':
      return 'shell'
    case 'read_file':
      return 'read'
    case 'write_file':
      return 'write'
    case 'grep_search':
      return 'search'
    case 'list_dir':
      return 'list'
    case 'consult_advisor':
      return 'advisor'
    default:
      return 'other'
  }
}

function languageForTool(kind: ToolPresentationKind, path?: string): string {
  if (kind === 'shell') return 'shell'
  if (!path) return 'text'
  const base = path.split('/').pop() ?? path
  const dot = base.lastIndexOf('.')
  if (dot <= 0) return 'text'
  return TOOL_EXTENSION_LANGUAGE[base.slice(dot + 1).toLowerCase()] ?? 'text'
}

function containsUnifiedDiff(text: string): boolean {
  return text.includes('diff --git') || /^@@\s/m.test(text)
}

/** Presentation fields for one Agent Log tool row. */
export function presentToolCall(tool: AgentLogToolCall): PresentedToolCall {
  const kind = toolPresentationKind(tool.name)
  const record = toolArgsRecord(tool.arguments)
  const path =
    kind === 'read' || kind === 'write' || kind === 'list' ? stringArg(record, 'path') : undefined
  const argsText =
    kind === 'shell' ? (stringArg(record, 'command') ?? '') : formatToolArguments(tool.arguments)
  const outputText = typeof tool.output === 'string' && tool.output.trim() ? tool.output : undefined
  let diffText: string | undefined
  if (outputText && containsUnifiedDiff(outputText)) {
    diffText = outputText
  } else if (containsUnifiedDiff(argsText)) {
    diffText = argsText
  }

  return {
    summary: describeToolCall(tool.name, tool.arguments),
    kind,
    language: languageForTool(kind, path),
    argsText,
    outputText,
    diffText,
    path,
  }
}

export type TrajectoryFilterType = 'all' | 'tools' | 'final_answer' | 'yield' | 'telemetry'
export type TrajectoryViewMode = 'log' | 'split' | 'stream' | 'providers' | 'receipt'

export interface AgentLogToolCall {
  id?: string
  name: string
  arguments?: Record<string, unknown> | string
  output?: string
  isError?: boolean
}

export interface AgentLogTuiStatus {
  sessionId: string
  agent?: string
  status: string
  label: string
  detail?: string
  attachCommand?: string
}

const TUI_STATUS_LABELS: Record<string, string> = {
  initializing: 'trajectory.helper.initializing',
  idle_prompt: 'trajectory.helper.ready',
  working: 'trajectory.helper.working',
  waiting_approval: 'trajectory.helper.waitingApproval',
  exited: 'trajectory.helper.exited',
}

export function tuiStatusesForTool(tool: AgentLogToolCall): AgentLogTuiStatus[] {
  const shortName = shortToolName(tool.name)
  if (!shortName.startsWith('tui_agent_') || !tool.output || tool.isError) return []

  if (shortName === 'tui_agent_stop') {
    const rawText = typeof tool.output === 'string' ? tool.output : ''
    const match = rawText.match(/Session ['"]?([^'"]+)['"]? stopped/i)
    const sessionId = match ? match[1] : stringArg(toolArgsRecord(tool.arguments), 'session_id', 'sessionId')
    if (sessionId) {
      return [{
        sessionId,
        status: 'exited',
        label: translate('trajectory.helper.exited'),
        detail: translate('trajectory.helper.sessionStopped'),
      }]
    }
  }

  function parsePayload(value: unknown): AgentLogTuiStatus[] {
    if (typeof value === 'string') {
      try {
        return parsePayload(JSON.parse(value))
      } catch {
        return []
      }
    }
    if (Array.isArray(value)) return value.flatMap(parsePayload)
    const record = asRecord(value)
    if (!record) return []
    if (Array.isArray(record.content)) {
      return record.content.flatMap(block => {
        const content = asRecord(block)
        return content?.type === 'text' ? parsePayload(content.text) : []
      })
    }
    const initialTurn = record.initial_turn ?? record.initialTurn
    if (initialTurn) {
      const initial = parsePayload(initialTurn)
      if (initial.length > 0) return initial
    }
    const state = asRecord(record.state)
    const status = state
      ? stringField(state, 'status')
      : typeof record.state === 'string'
        ? record.state
        : undefined
    const sessionId = stringField(record, 'sessionId', 'session_id')
    if (!status || !sessionId || !TUI_STATUS_LABELS[status]) {
      return []
    }
    const exitCode =
      typeof state?.exit_code === 'number'
        ? state.exit_code
        : typeof state?.exitCode === 'number'
          ? state.exitCode
          : undefined
    return [{
      sessionId,
      agent: stringField(record, 'agent', 'kind'),
      status,
      label: translate(TUI_STATUS_LABELS[status]),
      detail: status === 'working'
        ? stringField(state, 'status_line', 'statusLine')
        : status === 'waiting_approval'
          ? stringField(state, 'prompt_snippet', 'promptSnippet')
          : status === 'exited' && typeof exitCode === 'number'
            ? translate('trajectory.helper.exitCode', { code: exitCode })
            : undefined,
      attachCommand: stringField(record, 'attachCommand', 'attach_command'),
    }]
  }

  return parsePayload(tool.output)
}

export type AgentLogTurnKind =
  | 'user'
  | 'assistant'
  | 'final_answer'
  | 'yield'
  | 'request_input'
  | 'error'
  | 'subtask_outcome'

export interface CompletedSubtaskInfo {
  subtaskId: string
  title: string
  status: string
  summary: string
  modifiedFiles?: string[]
  stepCount?: number
  stepsTaken?: number
  outputCheck?: string
}

export interface AgentLogTurn {
  id: string
  role: 'user' | 'assistant'
  kind: AgentLogTurnKind
  stepIndex?: number
  timestamp?: string
  durationMs?: number
  thinking?: string
  text?: string
  toolCalls?: AgentLogToolCall[]
  promptMessages?: ParsedPromptMessage[]
  systemPrompt?: string
  lastPromptText?: string
  judgments?: HarnessJudgmentRecord[]
  providerCalls?: ProviderCallRecord[]
  subtaskOutcome?: CompletedSubtaskInfo
}

export interface ThinkingOpenChoice {
  open: boolean
  sticky: boolean
}

export function isCurrentThinkingTurn(
  turn: Pick<AgentLogTurn, 'role' | 'thinking' | 'text' | 'toolCalls'>,
  live: boolean,
  isLatestAssistant: boolean,
): boolean {
  if (!live || !isLatestAssistant || turn.role !== 'assistant') return false
  if (!turn.thinking?.trim()) return false
  if (turn.text?.trim()) return false
  if ((turn.toolCalls?.length ?? 0) > 0) return false
  return true
}

export function resolveThinkingOpen(choice: ThinkingOpenChoice | undefined, current: boolean): boolean {
  if (choice && (choice.sticky || current)) return choice.open
  return current
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null
}

function stringField(record: Record<string, unknown> | null, ...keys: string[]): string | undefined {
  if (!record) return undefined
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'string' && value.length > 0) return value
  }
  return undefined
}

/**
 * Unwraps Goose Message toolCall serialization:
 * `{ name, arguments }`, `{ status: "success", value: { name, arguments } }`, or `{ Ok: { name } }`.
 */
export function parseToolCallRecord(value: unknown): ParsedToolCall {
  const record = asRecord(value)
  if (!record) {
    return { name: String(value) }
  }

  const nested = asRecord(record.toolCall ?? record.tool_call) ?? record
  const unwrapped = asRecord(nested.value) ?? asRecord(nested.Ok) ?? nested

  const name =
    stringField(unwrapped, 'name') ??
    stringField(nested, 'name') ??
    stringField(record, 'name') ??
    'unknown_tool'
  const id = stringField(record, 'id') ?? stringField(nested, 'id') ?? stringField(unwrapped, 'id')
  const args = unwrapped.arguments ?? unwrapped.args ?? nested.arguments ?? record.arguments ?? record.args

  return {
    id,
    name,
    arguments: args as Record<string, unknown> | string | undefined,
  }
}

export function parseToolResults(raw: unknown): AgentLogToolCall[] {
  if (!Array.isArray(raw)) return []

  return raw.map((item, index) => {
    const record = asRecord(item)
    if (!record) {
      return { name: `result_${index + 1}`, output: String(item) }
    }
    const output =
      typeof record.output === 'string'
        ? record.output
        : record.output !== undefined
          ? JSON.stringify(record.output, null, 2)
          : JSON.stringify(record, null, 2)
    return {
      id: stringField(record, 'id'),
      name: stringField(record, 'name') ?? `tool_${index + 1}`,
      output,
      isError: Boolean(record.is_error ?? record.isError),
    }
  })
}

export function parseMessageContentBlocks(content: unknown): {
  text?: string
  thinking?: string
  toolCalls: ParsedToolCall[]
  toolResults: unknown[]
} {
  const toolCalls: ParsedToolCall[] = []
  const toolResults: unknown[] = []
  const textParts: string[] = []
  const thinkingParts: string[] = []

  const consumeBlock = (part: unknown) => {
    if (typeof part === 'string') {
      textParts.push(part)
      return
    }
    const p = asRecord(part)
    if (!p) return

    const type = typeof p.type === 'string' ? p.type : ''
    if (type === 'text' && typeof p.text === 'string') {
      textParts.push(p.text)
      return
    }
    if ((type === 'thinking' || type === 'reasoning') && (typeof p.thinking === 'string' || typeof p.text === 'string')) {
      thinkingParts.push(typeof p.thinking === 'string' ? p.thinking : String(p.text))
      return
    }
    if (type === 'toolRequest' || type === 'tool_request' || p.toolCall || p.tool_call) {
      toolCalls.push(parseToolCallRecord(p))
      return
    }
    if (type === 'toolResponse' || type === 'tool_response' || p.toolResult || p.tool_result) {
      toolResults.push(p)
      return
    }
    if (typeof p.thinking === 'string') {
      thinkingParts.push(p.thinking)
    }
    if (typeof p.text === 'string') {
      textParts.push(p.text)
    }
  }

  if (typeof content === 'string') {
    textParts.push(content)
  } else if (Array.isArray(content)) {
    content.forEach(consumeBlock)
  } else if (content !== undefined && content !== null) {
    consumeBlock(content)
  }

  return {
    text: textParts.length > 0 ? textParts.join('\n') : undefined,
    thinking: thinkingParts.length > 0 ? thinkingParts.join('\n') : undefined,
    toolCalls,
    toolResults,
  }
}

function pairToolCallsWithResults(
  calls: ParsedToolCall[],
  results: AgentLogToolCall[],
): AgentLogToolCall[] {
  const unused = [...results]
  const paired: AgentLogToolCall[] = calls.map(call => {
    let matchIndex = -1
    if (call.id) {
      matchIndex = unused.findIndex(result => result.id === call.id)
    }
    if (matchIndex < 0) {
      matchIndex = unused.findIndex(result => result.name === call.name)
    }
    const match = matchIndex >= 0 ? unused.splice(matchIndex, 1)[0] : undefined
    return {
      id: call.id ?? match?.id,
      name: call.name,
      arguments: call.arguments,
      output: match?.output,
      isError: match?.isError,
    }
  })
  return [...paired, ...unused]
}

/**
 * Extracts only the newly added prompt messages for a step,
 * omitting previous conversation history from prior steps.
 */
export function extractAddedPromptMessages(
  messages: ParsedPromptMessage[] | undefined | null,
): ParsedPromptMessage[] {
  if (!messages || messages.length === 0) return []

  // Find the last assistant message in the prompt.
  // Everything after the last assistant message represents the prompt
  // (tool results, system guidance, user prompts) added for the current step.
  let lastAssistantIdx = -1
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === 'assistant') {
      lastAssistantIdx = i
      break
    }
  }

  if (lastAssistantIdx >= 0) {
    return messages.slice(lastAssistantIdx + 1)
  }

  // If there are no prior assistant messages (e.g. step 1),
  // all messages are the initial prompts for this step.
  return [...messages]
}

export function extractToolResultOutput(raw: unknown): string {
  if (!raw) return ''
  if (typeof raw === 'string') return raw
  const record = asRecord(raw)
  if (!record) return String(raw)

  if (typeof record.output === 'string') {
    return record.output
  }

  const toolResult = asRecord(record.toolResult) ?? asRecord(record.tool_result) ?? record
  const unwrapped = asRecord(toolResult.Ok) ?? asRecord(toolResult.value) ?? toolResult

  if (typeof unwrapped.output === 'string') {
    return unwrapped.output
  }
  if (typeof unwrapped.text === 'string') {
    return unwrapped.text
  }

  const content = unwrapped.content
  if (typeof content === 'string') {
    return content
  }
  if (Array.isArray(content)) {
    const textPieces = content
      .map(item => {
        if (typeof item === 'string') return item
        const itemRec = asRecord(item)
        if (itemRec && typeof itemRec.text === 'string') return itemRec.text
        return undefined
      })
      .filter((t): t is string => typeof t === 'string' && t.trim().length > 0)

    if (textPieces.length > 0) {
      return textPieces.join('\n')
    }
  }

  if (toolResult.Err || toolResult.error) {
    const err = toolResult.Err ?? toolResult.error
    return translate('trajectory.helper.error', { error: typeof err === 'string' ? err : JSON.stringify(err, null, 2) })
  }

  return JSON.stringify(raw, null, 2)
}

export function formatPromptMessageText(msg: ParsedPromptMessage): string {
  if (msg.text && msg.text.trim()) {
    return msg.text
  }
  if (msg.toolResults && msg.toolResults.length > 0) {
    const pieces = msg.toolResults.map(extractToolResultOutput).filter(Boolean)
    if (pieces.length > 0) {
      return pieces.join('\n\n')
    }
    return JSON.stringify(msg.toolResults, null, 2)
  }
  if (typeof msg.content === 'string') {
    return msg.content
  }
  return JSON.stringify(msg.content, null, 2)
}

function isToolResultPrompt(message: ParsedPromptMessage): boolean {
  return message.role === 'tool' || Boolean(message.toolResults && message.toolResults.length > 0)
}

function userPromptText(message: ParsedPromptMessage): string {
  const direct = message.text?.trim()
  if (direct) return direct
  return formatPromptMessageText(message).trim()
}

function parseSubtasksFromFinalAnswer(finalAnswer: string): CompletedSubtaskInfo[] {
  const regex = /(?:^|\n)###\s+Subtask\s+(?:\d+)?\s*(?:\(([^)]+)\))?:\s*([^\n]+)\n([\s\S]*?)(?=(?:\n###\s+Subtask)|\s*$)/g
  const results: CompletedSubtaskInfo[] = []
  let match: RegExpExecArray | null
  while ((match = regex.exec(finalAnswer)) !== null) {
    const subtaskId = match[1]?.trim() || `subtask-${results.length + 1}`
    const title = match[2]?.trim() || translate('trajectory.helper.subtaskNumber', { n: results.length + 1 })
    const summary = match[3]?.trim() || ''
    if (summary) {
      results.push({
        subtaskId,
        title,
        status: 'success',
        summary,
      })
    }
  }
  return results
}

export function sanitizeSubtaskSummary(raw: string | undefined): string {
  if (!raw) return ''
  let text = raw
    .replace(/<\/?(?:summary|parameter|tool_call|think|thought|function)>/gi, '')
    .trim()
  while (text.includes('```\n\n```') || text.includes('```\n```')) {
    text = text.replace(/```\s*\n\s*```/g, '')
  }
  if (/^[`\s]+$/.test(text)) {
    return ''
  }
  text = text.replace(/\n{3,}/g, '\n\n')
  return text.trim()
}

function parseUpstreamSubtasksFromPrompt(text: string): CompletedSubtaskInfo[] {
  const sectionMatch = text.match(
    /###\s+Completed Upstream Subtasks:\s*([\s\S]*?)(?=(?:\n###|\n##|\n\[Subtask Execution Contract\]|$))/
  )
  if (!sectionMatch) return []
  const block = sectionMatch[1]
  const itemRegex =
    /-\s+\*\*Subtask\s+\[([^\]]+)\]\s+`([^`]+)`\*\*:\s*([^\n]+)(?:\n\s+-\s+Modified Files:\s*`([^`]*)`)?(?:\n\s+-\s+Summary:\s*([^\n]+(?:\n(?!\s*-\s+\*\*Subtask)[^\n]+)*))?/g
  const results: CompletedSubtaskInfo[] = []
  let match: RegExpExecArray | null
  while ((match = itemRegex.exec(block)) !== null) {
    const statusLabel = match[1]?.trim() || 'Completed'
    const subtaskId = match[2]?.trim()
    const title = match[3]?.trim()
    const filesStr = match[4]?.trim()
    const summary = sanitizeSubtaskSummary(match[5]?.trim() || '')
    const modifiedFiles =
      filesStr && filesStr !== 'None' ? filesStr.split(',').map(s => s.trim()).filter(Boolean) : []
    const status = statusLabel.toLowerCase().includes('fail') ? 'failure' : 'success'
    if (subtaskId && (summary || title)) {
      results.push({
        subtaskId,
        title: title || subtaskId,
        status,
        summary: summary || title || '',
        modifiedFiles: modifiedFiles.length > 0 ? modifiedFiles : undefined,
      })
    }
  }
  return results
}

/**
 * Extracts completed subtasks and their conclusions from a run response.
 * Inspects run.continuation.completedSubtasks, step prompts, and finalAnswer.
 */
export function extractCompletedSubtasks(run: HarnessRunResponse | null | undefined): CompletedSubtaskInfo[] {
  if (!run) return []

  const outcomesMap = new Map<string, CompletedSubtaskInfo>()

  // 1. Check run.continuation.completedSubtasks (and snake_case completed_subtasks)
  const continuation = run.continuation as unknown as Record<string, unknown> | null | undefined
  const rawCompleted =
    continuation?.completedSubtasks ?? continuation?.completed_subtasks
  if (Array.isArray(rawCompleted)) {
    for (const item of rawCompleted) {
      const rec = asRecord(item)
      if (!rec) continue
      const subtaskId = stringField(rec, 'subtaskId', 'subtask_id', 'id') ?? ''
      const title = stringField(rec, 'title') ?? subtaskId
      const status = stringField(rec, 'status') ?? 'success'
      const summary = sanitizeSubtaskSummary(stringField(rec, 'summary', 'conclusion', 'details') ?? '')
      const rawFiles = rec.modifiedFiles ?? rec.modified_files
      const modifiedFiles = Array.isArray(rawFiles)
        ? rawFiles.map(String).filter(Boolean)
        : []
      const stepCount =
        typeof rec.stepCount === 'number'
          ? rec.stepCount
          : typeof rec.step_count === 'number'
            ? rec.step_count
            : undefined
      const stepsTaken =
        typeof rec.stepsTaken === 'number'
          ? rec.stepsTaken
          : typeof rec.steps_taken === 'number'
            ? rec.steps_taken
            : undefined
      const outputCheck = stringField(rec, 'outputCheck', 'output_check')

      if (subtaskId || title) {
        const key = subtaskId || title
        outcomesMap.set(key, {
          subtaskId: subtaskId || key,
          title,
          status,
          summary,
          modifiedFiles: modifiedFiles.length > 0 ? modifiedFiles : undefined,
          stepCount,
          stepsTaken,
          outputCheck,
        })
      }
    }
  }

  // 2. Fallback / supplement: check step prompt messages for upstream completed subtasks
  const steps = run.trajectory?.steps ?? []
  for (const step of steps) {
    const telemetry = extractLlmTelemetry(step)
    for (const msg of telemetry?.messages ?? []) {
      const text = typeof msg.content === 'string' ? msg.content : msg.text
      if (typeof text === 'string' && text.includes('Completed Upstream Subtasks')) {
        const parsed = parseUpstreamSubtasksFromPrompt(text)
        for (const item of parsed) {
          if (!outcomesMap.has(item.subtaskId)) {
            outcomesMap.set(item.subtaskId, item)
          }
        }
      }
    }
  }

  // 3. Fallback: check run.finalAnswer or step final answers for ### Subtask
  if (outcomesMap.size === 0) {
    const finalAnswer =
      run.finalAnswer ??
      steps.slice().reverse().find(s => {
        const a = parseAgentAction(s.agentAction)
        return a.kind === 'final_answer' && Boolean(a.finalAnswer)
      })?.agentAction
    const finalAnswerText =
      typeof finalAnswer === 'string'
        ? finalAnswer
        : typeof (finalAnswer as Record<string, unknown>)?.FinalAnswer === 'string'
          ? String((finalAnswer as Record<string, unknown>).FinalAnswer)
          : ''
    if (finalAnswerText.includes('### Subtask')) {
      const parsed = parseSubtasksFromFinalAnswer(finalAnswerText)
      for (const item of parsed) {
        if (!outcomesMap.has(item.subtaskId)) {
          outcomesMap.set(item.subtaskId, item)
        }
      }
    }
  }

  // 4. Enrich titles from subtaskPlan if available
  const plan =
    continuation?.subtaskPlan ?? continuation?.subtask_plan
  if (Array.isArray(plan)) {
    for (const p of plan) {
      const rec = asRecord(p)
      if (!rec) continue
      const id = stringField(rec, 'id', 'subtaskId', 'subtask_id')
      const title = stringField(rec, 'title')
      if (id && title && outcomesMap.has(id)) {
        const existing = outcomesMap.get(id)!
        if (!existing.title || existing.title === id) {
          existing.title = title
        }
      }
    }
  }

  return Array.from(outcomesMap.values())
}

/**
 * Rebuilds a chronological chat-style agent log from a project-task trajectory,
 * similar to a normal agent session transcript.
 */
export function buildAgentLog(run: HarnessRunResponse | null | undefined): AgentLogTurn[] {
  if (!run) return []

  const steps = run.trajectory?.steps ?? []
  const turns: AgentLogTurn[] = []
  const completedSubtasks = extractCompletedSubtasks(run)
  const subtasksByStepIndex = new Map<number, CompletedSubtaskInfo>()
  const emittedSubtaskIds = new Set<string>()

  for (const outcome of completedSubtasks) {
    if (typeof outcome.stepCount === 'number' && outcome.stepCount > 0) {
      subtasksByStepIndex.set(outcome.stepCount, outcome)
    }
  }

  let userPrompt: string | undefined
  let userTimestamp: string | undefined
  for (const step of steps) {
    const telemetry = extractLlmTelemetry(step)
    const userMessage = telemetry?.messages.find(
      message => message.role === 'user' && message.text?.trim() && !isToolResultPrompt(message),
    )
    if (userMessage?.text) {
      userPrompt = userMessage.text.trim()
      userTimestamp = step.timestamp
      break
    }
  }
  if (!userPrompt) {
    const r = run as unknown as Record<string, unknown>
    const taskSpec = asRecord(r.taskSpec)
    userPrompt =
      stringField(r, 'problemStatement', 'problem_statement', 'prompt', 'taskPrompt') ??
      stringField(taskSpec, 'problemStatement', 'problem_statement')
    if (userPrompt) userPrompt = userPrompt.trim()
  }
  let lastUserText = ''
  if (userPrompt) {
    lastUserText = userPrompt
    turns.push({
      id: 'user-prompt',
      role: 'user',
      kind: 'user',
      text: userPrompt,
      timestamp: userTimestamp ?? run.trajectory?.startedAt ?? steps[0]?.timestamp,
    })
  }

  for (let i = 0; i < steps.length; i++) {
    const step = steps[i]
    const action = parseAgentAction(step.agentAction)
    const telemetry = extractLlmTelemetry(step)
    const results = parseToolResults(step.toolResults)
    const toolCalls = pairToolCallsWithResults(action.toolCalls ?? telemetry?.modelToolCalls ?? [], results)

    let kind: AgentLogTurnKind = 'assistant'
    let text = telemetry?.completionText?.trim() || undefined

    if (action.kind === 'final_answer') {
      kind = 'final_answer'
      text = action.finalAnswer?.trim() || text
    } else if (action.kind === 'yield_control') {
      kind = 'yield'
      text = action.yieldReason || text
    } else if (action.kind === 'request_input') {
      kind = 'request_input'
      text = action.prompt || text
    } else if (action.kind === 'raw' && !text) {
      kind = 'error'
      text = typeof step.agentAction === 'string' ? step.agentAction : undefined
    }

    const llmError = asRecord(step.llmResponse)?.policyError
    if (typeof llmError === 'string' && llmError.trim()) {
      kind = 'error'
      text = llmError
    }

    const addedPrompts = extractAddedPromptMessages(telemetry?.messages)

    let lastPromptText: string | undefined
    if (addedPrompts.length > 0) {
      const incoming = [...addedPrompts].reverse().find(m => m.role !== 'assistant') ?? addedPrompts[addedPrompts.length - 1]
      if (incoming) {
        lastPromptText = formatPromptMessageText(incoming)
      }
    }

    // Tool results ride on user-role messages. They stay on the assistant step.
    // A new user prompt, including a continue follow-up, becomes its own turn.
    for (const message of addedPrompts) {
      if (message.role !== 'user' || isToolResultPrompt(message)) continue
      const followUp = userPromptText(message)
      if (!followUp || followUp === lastUserText) continue
      turns.push({
        id: `user-followup-${step.stepIndex}-${message.index}`,
        role: 'user',
        kind: 'user',
        text: followUp,
        timestamp: step.timestamp,
      })
      lastUserText = followUp
    }

    turns.push({
      id: `step-${step.stepIndex}`,
      role: 'assistant',
      kind,
      stepIndex: step.stepIndex,
      timestamp: step.timestamp,
      durationMs: step.durationMs,
      thinking: telemetry?.thinking,
      text,
      toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
      promptMessages: addedPrompts.length > 0 ? addedPrompts : undefined,
      systemPrompt: telemetry?.systemPrompt,
      lastPromptText,
      judgments: step.judgments && step.judgments.length > 0 ? step.judgments : undefined,
      providerCalls:
        step.providerCalls && step.providerCalls.length > 0
          ? step.providerCalls
          : telemetry?.providerCalls && telemetry.providerCalls.length > 0
            ? telemetry.providerCalls
            : undefined,
    })

    // If this step marks a completed subtask outcome, emit the subtask outcome turn
    const matchedSubtask =
      subtasksByStepIndex.get(i + 1) ?? subtasksByStepIndex.get(step.stepIndex)
    if (matchedSubtask && !emittedSubtaskIds.has(matchedSubtask.subtaskId)) {
      turns.push({
        id: `subtask-outcome-${matchedSubtask.subtaskId}`,
        role: 'assistant',
        kind: 'subtask_outcome',
        stepIndex: step.stepIndex,
        timestamp: step.timestamp,
        text: matchedSubtask.summary,
        subtaskOutcome: matchedSubtask,
      })
      emittedSubtaskIds.add(matchedSubtask.subtaskId)
    }
  }

  // Push any completed subtasks that weren't matched to a specific step index
  for (const outcome of completedSubtasks) {
    if (!emittedSubtaskIds.has(outcome.subtaskId)) {
      turns.push({
        id: `subtask-outcome-${outcome.subtaskId}`,
        role: 'assistant',
        kind: 'subtask_outcome',
        text: outcome.summary,
        subtaskOutcome: outcome,
      })
      emittedSubtaskIds.add(outcome.subtaskId)
    }
  }

  const partialThinking = run.partialThinking?.trim()
  if (partialThinking) {
    const partialText = run.partialText?.trim()
    turns.push({
      id: 'live-thinking',
      role: 'assistant',
      kind: 'assistant',
      thinking: partialThinking,
      text: partialText || undefined,
    })
  }

  return turns
}

export function filterAgentLogTurns(
  turns: AgentLogTurn[],
  filterType: TrajectoryFilterType,
  searchQuery: string,
): AgentLogTurn[] {
  const query = searchQuery.trim().toLowerCase()

  return turns.filter(turn => {
    if (filterType === 'tools' && !(turn.toolCalls && turn.toolCalls.length > 0)) {
      return false
    }
    if (
      filterType === 'final_answer' &&
      turn.kind !== 'final_answer' &&
      turn.kind !== 'user' &&
      turn.kind !== 'subtask_outcome'
    ) {
      return false
    }
    if (filterType === 'yield' && turn.kind !== 'yield' && turn.kind !== 'request_input' && turn.kind !== 'user') {
      return false
    }
    if (filterType === 'telemetry' && turn.kind === 'user') {
      return Boolean(query)
    }
    if (
      filterType === 'telemetry' &&
      !turn.thinking &&
      !turn.text &&
      !turn.toolCalls &&
      turn.kind !== 'subtask_outcome'
    ) {
      return false
    }

    if (!query) return true

    const haystacks: string[] = [
      turn.text ?? '',
      turn.thinking ?? '',
      turn.lastPromptText ?? '',
      turn.kind,
      turn.stepIndex !== undefined ? String(turn.stepIndex) : '',
      turn.subtaskOutcome?.title ?? '',
      turn.subtaskOutcome?.subtaskId ?? '',
      turn.subtaskOutcome?.summary ?? '',
      ...(turn.toolCalls ?? []).flatMap(call => [
        call.name,
        describeToolCall(call.name, call.arguments),
        call.output ?? '',
        typeof call.arguments === 'string' ? call.arguments : JSON.stringify(call.arguments ?? ''),
      ]),
    ]
    return haystacks.some(part => part.toLowerCase().includes(query))
  })
}

export interface AgentLogPagination {
  page: number
  pageSize: number
  totalTurns: number
  totalPages: number
  startIndex: number
  endIndex: number
}

export function paginateAgentLogTurns(
  turns: AgentLogTurn[],
  page: number,
  pageSize: number,
): { pagedTurns: AgentLogTurn[]; pagination: AgentLogPagination } {
  const totalTurns = turns.length
  if (pageSize <= 0 || !Number.isFinite(pageSize)) {
    return {
      pagedTurns: turns,
      pagination: {
        page: 1,
        pageSize: 0,
        totalTurns,
        totalPages: 1,
        startIndex: 0,
        endIndex: totalTurns,
      },
    }
  }

  const safePageSize = Math.max(1, Math.floor(pageSize))
  const totalPages = Math.max(1, Math.ceil(totalTurns / safePageSize))
  const clampedPage = Math.min(Math.max(1, Math.floor(page || 1)), totalPages)
  const startIndex = (clampedPage - 1) * safePageSize
  const endIndex = Math.min(startIndex + safePageSize, totalTurns)
  const pagedTurns = turns.slice(startIndex, endIndex)

  return {
    pagedTurns,
    pagination: {
      page: clampedPage,
      pageSize: safePageSize,
      totalTurns,
      totalPages,
      startIndex,
      endIndex,
    },
  }
}

export interface ParsedPromptMessage {
  role: string
  content: unknown
  text?: string
  thinking?: string
  toolCalls?: ParsedToolCall[]
  toolResults?: unknown[]
  index: number
}

export interface ParsedLlmTelemetry {
  systemPrompt?: string
  messages: ParsedPromptMessage[]
  completionText?: string
  reply?: unknown
  modelToolCalls?: ParsedToolCall[]
  thinking?: string
  inputTokens?: number
  outputTokens?: number
  totalTokens?: number
  tokensPerSec?: number
  durationMs: number
  rawRequest?: unknown
  rawResponse?: unknown
  providerCalls?: ProviderCallRecord[]
}

export interface TrajectoryMetrics {
  totalSteps: number
  toolCallsCount: number
  durationMs: number
  inputTokens: number
  outputTokens: number
  totalTokens: number
  toolUsageFrequencies: Record<string, number>
  hasFinalAnswer: boolean
  finalAnswer?: string | null
  status: string
  providerStats?: TaskProviderStats | null
}

/**
 * Extracts and normalizes LLM telemetry from a step.
 */
export function extractLlmTelemetry(step: HarnessTrajectoryStep): ParsedLlmTelemetry | null {
  const req = (step.llmRequest ?? null) as Record<string, unknown> | null
  const res = (step.llmResponse ?? null) as Record<string, unknown> | null
  const usage = step.tokenUsage ?? null
  const providerCalls = step.providerCalls && step.providerCalls.length > 0 ? step.providerCalls : undefined

  if (!req && !res && !usage && !providerCalls) {
    return null
  }

  // 1. System prompt
  let systemPrompt: string | undefined
  if (req && typeof req.systemPrompt === 'string') {
    systemPrompt = req.systemPrompt
  }

  // 2. Prompt messages
  const messages: ParsedPromptMessage[] = []
  if (req && Array.isArray(req.messages)) {
    req.messages.forEach((rawMsg, mIdx) => {
      if (!rawMsg || typeof rawMsg !== 'object') {
        messages.push({
          role: 'user',
          content: rawMsg,
          text: String(rawMsg),
          index: mIdx + 1,
        })
        return
      }
      const m = rawMsg as Record<string, unknown>
      const role = String(m.role || 'user').toLowerCase()
      const content = m.content ?? m.text ?? m
      const parsed = parseMessageContentBlocks(content)

      messages.push({
        role,
        content,
        text: parsed.text,
        thinking: parsed.thinking,
        toolCalls: parsed.toolCalls.length > 0 ? parsed.toolCalls : undefined,
        toolResults: parsed.toolResults.length > 0 ? parsed.toolResults : undefined,
        index: mIdx + 1,
      })
    })
  } else if (req && req.lastMessage) {
    const rawMsg = req.lastMessage
    const content =
      typeof rawMsg === 'object' && rawMsg !== null && 'content' in (rawMsg as Record<string, unknown>)
        ? (rawMsg as Record<string, unknown>).content
        : rawMsg
    const role =
      typeof rawMsg === 'object' && rawMsg !== null && 'role' in (rawMsg as Record<string, unknown>)
        ? String((rawMsg as Record<string, unknown>).role).toLowerCase()
        : 'user'
    const parsed = parseMessageContentBlocks(content)
    messages.push({
      role,
      content,
      text: parsed.text,
      thinking: parsed.thinking,
      toolCalls: parsed.toolCalls.length > 0 ? parsed.toolCalls : undefined,
      toolResults: parsed.toolResults.length > 0 ? parsed.toolResults : undefined,
      index: 1,
    })
  }

  // 3. Response details
  let completionText: string | undefined
  let replyObj: unknown
  let responseThinking: string | undefined
  const modelToolCalls: ParsedToolCall[] = []

  if (res) {
    if (typeof res.text === 'string' && res.text.trim().length > 0) {
      completionText = res.text
    }
    if (res.reply) {
      replyObj = res.reply
      const r = asRecord(res.reply)
      const parsedReply = parseMessageContentBlocks(r?.content ?? res.reply)
      responseThinking = parsedReply.thinking
      modelToolCalls.push(...parsedReply.toolCalls)
      if (!completionText && parsedReply.text) {
        completionText = parsedReply.text
      }
    }
    if (!responseThinking && typeof res.thinking === 'string') {
      responseThinking = res.thinking
    }
  }

  // 4. Token usage & speed
  const inputTokens = usage?.inputTokens ?? undefined
  const outputTokens = usage?.outputTokens ?? undefined
  const totalTokens =
    usage?.totalTokens ??
    (inputTokens !== undefined || outputTokens !== undefined
      ? (inputTokens || 0) + (outputTokens || 0)
      : undefined)

  let tokensPerSec: number | undefined
  if (outputTokens && step.durationMs > 0) {
    tokensPerSec = Number(((outputTokens / step.durationMs) * 1000).toFixed(1))
  }

  return {
    systemPrompt,
    messages,
    completionText,
    reply: replyObj,
    modelToolCalls: modelToolCalls.length > 0 ? modelToolCalls : undefined,
    thinking: responseThinking,
    inputTokens,
    outputTokens,
    totalTokens,
    tokensPerSec,
    durationMs: step.durationMs,
    rawRequest: req,
    rawResponse: res,
    providerCalls,
  }
}

export interface FilteredTrajectoryStep {
  step: HarnessTrajectoryStep
  originalIndex: number
  parsedAction: ParsedAgentAction
  telemetry: ParsedLlmTelemetry | null
}

/**
 * Filters and searches trajectory steps.
 */
export function filterTrajectorySteps(
  steps: HarnessTrajectoryStep[] | undefined | null,
  filterType: TrajectoryFilterType,
  searchQuery: string,
): FilteredTrajectoryStep[] {
  if (!Array.isArray(steps) || steps.length === 0) return []

  const query = searchQuery.trim().toLowerCase()

  const results: FilteredTrajectoryStep[] = []

  steps.forEach((step, originalIndex) => {
    const parsedAction = parseAgentAction(step.agentAction)
    const telemetry = extractLlmTelemetry(step)

    // Check filter type
    if (filterType === 'tools' && parsedAction.kind !== 'call_tools') {
      return
    }
    if (filterType === 'final_answer' && parsedAction.kind !== 'final_answer') {
      return
    }
    if (filterType === 'yield' && parsedAction.kind !== 'yield_control' && parsedAction.kind !== 'request_input') {
      return
    }
    if (filterType === 'telemetry' && !telemetry) {
      return
    }

    // Check search query
    if (query) {
      let matches = false

      // Match step index
      if (String(step.stepIndex) === query || `step #${step.stepIndex}`.toLowerCase().includes(query)) {
        matches = true
      }

      // Match tool names and args
      if (!matches && parsedAction.toolCalls) {
        for (const call of parsedAction.toolCalls) {
          if (call.name.toLowerCase().includes(query)) {
            matches = true
            break
          }
          if (call.arguments) {
            const argStr = typeof call.arguments === 'string' ? call.arguments : JSON.stringify(call.arguments)
            if (argStr.toLowerCase().includes(query)) {
              matches = true
              break
            }
          }
        }
      }

      // Match final answer
      if (!matches && parsedAction.finalAnswer && parsedAction.finalAnswer.toLowerCase().includes(query)) {
        matches = true
      }

      // Match yield reason / prompt
      if (!matches && parsedAction.yieldReason && parsedAction.yieldReason.toLowerCase().includes(query)) {
        matches = true
      }
      if (!matches && parsedAction.prompt && parsedAction.prompt.toLowerCase().includes(query)) {
        matches = true
      }

      // Match LLM telemetry content
      if (!matches && telemetry) {
        if (telemetry.completionText && telemetry.completionText.toLowerCase().includes(query)) {
          matches = true
        }
        if (!matches && telemetry.thinking && telemetry.thinking.toLowerCase().includes(query)) {
          matches = true
        }
        if (!matches && telemetry.messages) {
          for (const msg of telemetry.messages) {
            if (msg.text && msg.text.toLowerCase().includes(query)) {
              matches = true
              break
            }
          }
        }
      }

      if (!matches) {
        return
      }
    }

    results.push({
      step,
      originalIndex,
      parsedAction,
      telemetry,
    })
  })

  return results
}

/**
 * Computes or retrieves TaskProviderStats from a run response.
 */
export function computeTaskProviderStats(
  run: HarnessRunResponse | null | undefined,
): TaskProviderStats {
  if (run?.providerStats) {
    return run.providerStats
  }
  if (run?.trajectory?.providerStats) {
    return run.trajectory.providerStats
  }

  const steps = run?.trajectory?.steps ?? []
  let totalCalls = 0
  let successfulCalls = 0
  let failedCalls = 0
  let totalRetries = 0
  let totalDurationMs = 0
  let inputTokens = 0
  let outputTokens = 0
  let totalTokens = 0
  let totalCost: number | undefined = undefined
  let totalConnectionMs = 0
  let totalSendMs = 0
  let totalWaitMs = 0
  let totalReceiveMs = 0
  let callsWithNetworkTiming = 0
  const byProvider: Record<string, ProviderCallStats> = {}
  const byModel: Record<string, ProviderCallStats> = {}

  let foundExplicitCalls = false

  for (const step of steps) {
    if (step.providerCalls && step.providerCalls.length > 0) {
      foundExplicitCalls = true
      for (const call of step.providerCalls) {
        totalCalls++
        if (call.success) {
          successfulCalls++
        } else {
          failedCalls++
        }
        if ((call.retryAttempt !== undefined && call.retryAttempt !== null) || call.retryReason) {
          totalRetries++
        }
        totalDurationMs += call.latencyMs || 0
        const inp = call.tokenUsage?.inputTokens ?? 0
        const out = call.tokenUsage?.outputTokens ?? 0
        const tot = call.tokenUsage?.totalTokens ?? inp + out
        inputTokens += inp
        outputTokens += out
        totalTokens += tot
        if (call.cost !== undefined && call.cost !== null) {
          totalCost = (totalCost ?? 0) + call.cost
        }
        if (call.networkTiming) {
          callsWithNetworkTiming++
          totalConnectionMs += call.networkTiming.connectionMs || 0
          totalSendMs += call.networkTiming.sendMs || 0
          totalWaitMs += call.networkTiming.waitMs || 0
          totalReceiveMs += call.networkTiming.receiveMs || 0
        }

        const pName = call.provider || 'unknown'
        if (!byProvider[pName]) {
          byProvider[pName] = {
            provider: pName,
            totalCalls: 0,
            successfulCalls: 0,
            failedCalls: 0,
            totalDurationMs: 0,
            avgDurationMs: 0,
            inputTokens: 0,
            outputTokens: 0,
            totalTokens: 0,
            retries: 0,
            errors: [],
          }
        }
        const pStat = byProvider[pName]
        pStat.totalCalls++
        if (call.success) {
          pStat.successfulCalls++
        } else {
          pStat.failedCalls++
          if (call.error && !pStat.errors.includes(call.error)) {
            pStat.errors.push(call.error)
          }
        }
        if ((call.retryAttempt !== undefined && call.retryAttempt !== null) || call.retryReason) {
          pStat.retries++
        }
        pStat.totalDurationMs += call.latencyMs || 0
        pStat.avgDurationMs = pStat.totalCalls > 0 ? pStat.totalDurationMs / pStat.totalCalls : 0
        pStat.inputTokens += inp
        pStat.outputTokens += out
        pStat.totalTokens += tot
        if (call.cost !== undefined && call.cost !== null) {
          pStat.totalCost = (pStat.totalCost ?? 0) + call.cost
        }
        if (call.networkTiming) {
          const prevCalls = pStat.totalCalls - 1
          const n = pStat.totalCalls
          pStat.avgConnectionMs = ((pStat.avgConnectionMs || 0) * prevCalls + (call.networkTiming.connectionMs || 0)) / n
          pStat.avgSendMs = ((pStat.avgSendMs || 0) * prevCalls + (call.networkTiming.sendMs || 0)) / n
          pStat.avgWaitMs = ((pStat.avgWaitMs || 0) * prevCalls + (call.networkTiming.waitMs || 0)) / n
          pStat.avgReceiveMs = ((pStat.avgReceiveMs || 0) * prevCalls + (call.networkTiming.receiveMs || 0)) / n
        }

        const mKey = call.adaptiveTier
          ? `${call.provider}:${call.adaptiveTier}:${call.model}`
          : `${call.provider}:${call.model}`
        if (!byModel[mKey]) {
          byModel[mKey] = {
            provider: call.provider,
            model: call.model,
            adaptiveTier: call.adaptiveTier ?? undefined,
            totalCalls: 0,
            successfulCalls: 0,
            failedCalls: 0,
            totalDurationMs: 0,
            avgDurationMs: 0,
            inputTokens: 0,
            outputTokens: 0,
            totalTokens: 0,
            retries: 0,
            errors: [],
          }
        }
        const mStat = byModel[mKey]
        mStat.totalCalls++
        if (call.success) {
          mStat.successfulCalls++
        } else {
          mStat.failedCalls++
          if (call.error && !mStat.errors.includes(call.error)) {
            mStat.errors.push(call.error)
          }
        }
        if ((call.retryAttempt !== undefined && call.retryAttempt !== null) || call.retryReason) {
          mStat.retries++
        }
        mStat.totalDurationMs += call.latencyMs || 0
        mStat.avgDurationMs = mStat.totalCalls > 0 ? mStat.totalDurationMs / mStat.totalCalls : 0
        mStat.inputTokens += inp
        mStat.outputTokens += out
        mStat.totalTokens += tot
        if (call.cost !== undefined && call.cost !== null) {
          mStat.totalCost = (mStat.totalCost ?? 0) + call.cost
        }
        if (call.networkTiming) {
          const prevCalls = mStat.totalCalls - 1
          const n = mStat.totalCalls
          mStat.avgConnectionMs = ((mStat.avgConnectionMs || 0) * prevCalls + (call.networkTiming.connectionMs || 0)) / n
          mStat.avgSendMs = ((mStat.avgSendMs || 0) * prevCalls + (call.networkTiming.sendMs || 0)) / n
          mStat.avgWaitMs = ((mStat.avgWaitMs || 0) * prevCalls + (call.networkTiming.waitMs || 0)) / n
          mStat.avgReceiveMs = ((mStat.avgReceiveMs || 0) * prevCalls + (call.networkTiming.receiveMs || 0)) / n
        }
      }
    }
  }

  if (!foundExplicitCalls && steps.length > 0) {
    const policyName = run?.trajectory?.policyName || 'unknown'
    const [pName, mName] = policyName.includes(':') ? policyName.split(':', 2) : [policyName, 'default']
    const stepDurationSum = steps.reduce((sum, s) => sum + (s.durationMs || 0), 0)
    const runTotalDuration = run?.durationMs || stepDurationSum
    const pStat: ProviderCallStats = {
      provider: pName,
      model: mName,
      totalCalls: steps.length,
      successfulCalls: steps.length,
      failedCalls: 0,
      totalDurationMs: runTotalDuration,
      avgDurationMs: steps.length > 0 ? runTotalDuration / steps.length : 0,
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      retries: 0,
      errors: [],
    }
    for (const step of steps) {
      if (step.tokenUsage) {
        const inp = step.tokenUsage.inputTokens ?? 0
        const out = step.tokenUsage.outputTokens ?? 0
        const tot = step.tokenUsage.totalTokens ?? inp + out
        pStat.inputTokens += inp
        pStat.outputTokens += out
        pStat.totalTokens += tot
      }
    }
    byProvider[pName] = pStat
    byModel[`${pName}:${mName}`] = { ...pStat }
    totalCalls = pStat.totalCalls
    successfulCalls = pStat.successfulCalls
    totalDurationMs = pStat.totalDurationMs
    inputTokens = pStat.inputTokens
    outputTokens = pStat.outputTokens
    totalTokens = pStat.totalTokens
  }

  const avgDurationMs = totalCalls > 0 ? totalDurationMs / totalCalls : 0

  return {
    totalCalls,
    successfulCalls,
    failedCalls,
    totalRetries,
    totalDurationMs,
    avgDurationMs,
    inputTokens,
    outputTokens,
    totalTokens,
    totalCost: totalCost ?? null,
    avgConnectionMs: callsWithNetworkTiming > 0 ? totalConnectionMs / callsWithNetworkTiming : null,
    avgSendMs: callsWithNetworkTiming > 0 ? totalSendMs / callsWithNetworkTiming : null,
    avgWaitMs: callsWithNetworkTiming > 0 ? totalWaitMs / callsWithNetworkTiming : null,
    avgReceiveMs: callsWithNetworkTiming > 0 ? totalReceiveMs / callsWithNetworkTiming : null,
    byProvider,
    byModel,
  }
}

/**
 * Calculates aggregate trajectory metrics across all steps.
 */
export function calculateTrajectoryMetrics(
  run: HarnessRunResponse | null | undefined,
): TrajectoryMetrics {
  const steps = run?.trajectory?.steps ?? []
  let inputTokens = 0
  let outputTokens = 0
  let totalTokens = 0
  const toolUsageFrequencies: Record<string, number> = {}

  for (const step of steps) {
    if (step.tokenUsage) {
      if (step.tokenUsage.inputTokens) inputTokens += step.tokenUsage.inputTokens
      if (step.tokenUsage.outputTokens) outputTokens += step.tokenUsage.outputTokens
      if (step.tokenUsage.totalTokens) {
        totalTokens += step.tokenUsage.totalTokens
      } else {
        totalTokens += (step.tokenUsage.inputTokens || 0) + (step.tokenUsage.outputTokens || 0)
      }
    }

    const action = parseAgentAction(step.agentAction)
    if (action.toolCalls) {
      for (const call of action.toolCalls) {
        toolUsageFrequencies[call.name] = (toolUsageFrequencies[call.name] || 0) + 1
      }
    }
  }

  const finalAnswer = extractFinalAnswer(run)
  const providerStats = computeTaskProviderStats(run)

  return {
    totalSteps: run?.stepCount ?? steps.length,
    toolCallsCount: run?.toolCallsCount ?? Object.values(toolUsageFrequencies).reduce((a, b) => a + b, 0),
    durationMs: run?.durationMs ?? 0,
    inputTokens: inputTokens || providerStats.inputTokens,
    outputTokens: outputTokens || providerStats.outputTokens,
    totalTokens: totalTokens || providerStats.totalTokens,
    toolUsageFrequencies,
    hasFinalAnswer: Boolean(finalAnswer),
    finalAnswer,
    status: String(run?.status || translate('trajectory.helper.unknown')),
    providerStats,
  }
}

/**
 * Triggers a browser download of the trajectory run as formatted JSON.
 */
export function isLiveTrajectoryVisible(
  jobId: string,
  inspectingJobId: string | null,
  liveInspect: boolean,
  viewingTrajectory: boolean,
): boolean {
  return liveInspect && inspectingJobId === jobId && viewingTrajectory
}

export function downloadTrajectoryJson(run: HarnessRunResponse): void {
  const payload = JSON.stringify(run, null, 2)
  const blob = new Blob([payload], { type: 'application/json' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  const dateStr = new Date().toISOString().replace(/[:.]/g, '-')
  a.href = url
  a.download = `trajectory-${run.taskId}-${dateStr}.json`
  document.body.appendChild(a)
  a.click()
  document.body.removeChild(a)
  URL.revokeObjectURL(url)
}

export function agentLogScrollKey(
  turns: Pick<AgentLogTurn, 'id' | 'thinking' | 'text' | 'toolCalls'>[],
): string {
  return turns
    .map(turn => {
      const tools = (turn.toolCalls ?? [])
        .map(tool => [tool.name, tool.output?.length ?? '', tool.isError ? '1' : '0'].join('\u0001'))
        .join('\u0002')
      return [turn.id, turn.thinking?.length ?? 0, turn.text?.length ?? 0, tools].join('\u0001')
    })
    .join('\u0003')
}

export interface AutoScrollEvaluation {
  autoScroll: boolean
  pausedByUserScroll: boolean
}

/**
 * Determines whether auto-scroll should be active based on user scroll position
 * and explicit user preference.
 */
export function evaluateAutoScrollState(params: {
  distanceFromBottom: number
  currentAutoScroll: boolean
  userExplicitlyDisabled: boolean
  scrollUpThreshold?: number
  bottomThreshold?: number
}): AutoScrollEvaluation {
  const scrollUpThreshold = params.scrollUpThreshold ?? 60
  const bottomThreshold = params.bottomThreshold ?? 20

  if (params.userExplicitlyDisabled) {
    return { autoScroll: false, pausedByUserScroll: false }
  }

  if (params.distanceFromBottom > scrollUpThreshold) {
    return { autoScroll: false, pausedByUserScroll: true }
  }

  if (params.distanceFromBottom <= bottomThreshold) {
    return { autoScroll: true, pausedByUserScroll: false }
  }

  return {
    autoScroll: params.currentAutoScroll,
    pausedByUserScroll: !params.currentAutoScroll,
  }
}

// How far to move the page so the live dock's bottom edge meets the viewport.
// A dock already flush with the viewport stays put; subpixel rounding can
// report a bottom a hair past innerHeight.
export function dockRevealDelta(dockBottom: number, viewportHeight: number): number {
  const overflow = dockBottom - viewportHeight
  if (overflow <= 2) return 0
  return overflow
}

function statusWord(raw: string): string {
  if (!raw) return ''
  const keys: Record<string, string> = {
    success: 'trajectory.helper.statusSuccess',
    failure: 'trajectory.helper.statusFailure',
    timeout: 'trajectory.helper.statusTimeout',
    cancelled: 'trajectory.helper.statusCancelled',
    skipped: 'trajectory.helper.statusSkipped',
    running: 'trajectory.helper.statusRunning',
    unknown: 'trajectory.helper.statusUnknown',
  }
  const key = keys[raw.toLowerCase()]
  return key ? translate(key) : raw.charAt(0).toUpperCase() + raw.slice(1).toLowerCase()
}

export function liveLineText(turns: AgentLogTurn[], live: boolean, status: string): string {
  if (!live) return statusWord(status)
  for (let index = turns.length - 1; index >= 0; index--) {
    const turn = turns[index]
    if (turn.role !== 'assistant' || turn.kind === 'subtask_outcome') continue
    const newest = turn.toolCalls?.[turn.toolCalls.length - 1]
    if (newest) {
      const summary = describeToolCall(newest.name, newest.arguments)
      if (summary) return summary
    }
    return translate('trajectory.helper.thinking')
  }
  return translate('trajectory.helper.thinking')
}


