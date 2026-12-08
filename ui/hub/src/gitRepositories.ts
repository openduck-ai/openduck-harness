import type {
  GitRepositoryActionRequest,
  GitRepositoryActionType,
  GitRepositoryEntry,
  GitStatusResponse,
} from '@aaif/goose-hub-core'

export type GitNotice =
  | { kind: 'commit'; sha: string; subject: string }
  | { kind: 'feedback'; message: string }

export type GitError = { kind: 'raw'; message: string } | { kind: 'fallback'; key: string }

export function toGitError(cause: unknown, fallbackKey: string): GitError {
  if (cause instanceof Error && cause.message.trim()) {
    return { kind: 'raw', message: cause.message }
  }
  if (typeof cause === 'string' && cause.trim()) {
    return { kind: 'raw', message: cause }
  }
  return { kind: 'fallback', key: fallbackKey }
}

function isNotARepoError(cause: unknown): boolean {
  const msg = cause instanceof Error ? cause.message : typeof cause === 'string' ? cause : ''
  return /not a git repository/i.test(msg)
}

export function resolveGitLoadError(params: {
  activeStatus: GitStatusResponse | null
  repositories: GitRepositoryEntry[]
  targetRepo: string
  statusError: unknown
  reposError: unknown
  logError?: unknown
}): GitError | null {
  const { activeStatus, repositories, targetRepo, statusError, reposError, logError } = params
  const matchedRepo = repositories.find(r => r.path === targetRepo)
  if (matchedRepo?.statusError) {
    return toGitError(matchedRepo.statusError, 'git.page.loadFailed')
  }
  if (!activeStatus && repositories.length === 0) {
    if (reposError) {
      return toGitError(reposError, 'git.page.loadFailed')
    }
    if (statusError && !isNotARepoError(statusError)) {
      return toGitError(statusError, 'git.page.loadFailed')
    }
    if (logError && !isNotARepoError(logError)) {
      return toGitError(logError, 'git.page.loadFailed')
    }
    return { kind: 'fallback', key: 'git.page.noRepositories' }
  }
  if (!activeStatus && statusError) {
    return toGitError(statusError, 'git.page.loadFailed')
  }
  return null
}

export function buildRepositoryActionRequest(
  path: string,
  action: GitRepositoryActionType,
  message?: string,
  paths?: string[],
): GitRepositoryActionRequest {
  if (action === 'commit') {
    const trimmed = message?.trim()
    if (!trimmed) {
      throw new Error('Commit message is required')
    }
    const req: GitRepositoryActionRequest = { path, action, message: trimmed }
    if (paths && paths.length > 0) {
      req.paths = paths
    }
    return req
  }
  return { path, action }
}

export function resolveActiveRepository(
  repositories: GitRepositoryEntry[],
  currentSelection: string,
): { activePath: string; isRootRepo: boolean; activeRepo: GitRepositoryEntry | null } {
  const exists = repositories.some(r => r.path === currentSelection)
  let activePath = currentSelection
  if (!exists) {
    if (repositories.some(r => r.path === '.')) {
      activePath = '.'
    } else if (repositories.length > 0) {
      activePath = repositories[0].path
    } else {
      activePath = '.'
    }
  }
  const activeRepo = repositories.find(r => r.path === activePath) ?? null
  const isRootRepo = activePath === '.'
  return { activePath, isRootRepo, activeRepo }
}

export function countRepositoryDirtyFiles(status: GitStatusResponse): number {
  return status.files.length
}

export function executeRowAction(
  rowPath: string,
  action: GitRepositoryActionType,
  options?: { message?: string; paths?: string[] },
): GitRepositoryActionRequest {
  return buildRepositoryActionRequest(rowPath, action, options?.message, options?.paths)
}

export function executeComposerCommit(
  selectedRepoPath: string,
  message: string,
  paths?: string[],
): GitRepositoryActionRequest {
  return buildRepositoryActionRequest(selectedRepoPath, 'commit', message, paths)
}

export function resolveActionTargetRepo(
  clickedRowPath: string | undefined,
  selectedRepoPath: string,
  context: 'row' | 'card' | 'composer',
): string {
  if (context === 'row' && clickedRowPath) {
    return clickedRowPath
  }
  return selectedRepoPath
}

export function formatRepoActionSuccess(
  action: GitRepositoryActionType,
  path: string,
  t: (key: string, options?: Record<string, unknown>) => string,
  details?: { subject?: string },
): string {
  if (action === 'pull') {
    return t('git.page.repoPullSuccess', { path })
  }
  if (action === 'push') {
    return t('git.page.repoPushSuccess', { path })
  }
  const subject = details?.subject?.trim()
  return t('git.page.repoCommitSuccess', {
    path,
    subject: subject ? ` — ${subject}` : '',
  })
}

export function renderGitNotice(
  notice: GitNotice,
  t: (key: string, options?: Record<string, unknown>) => string,
): string {
  if (notice.kind === 'feedback') {
    return notice.message
  }
  if (notice.sha) {
    return t('git.page.committedSha', {
      sha: notice.sha,
      subject: notice.subject ? ` — ${notice.subject}` : '',
    })
  }
  if (notice.subject) {
    return t('git.page.committedSubject', { subject: notice.subject })
  }
  return t('git.page.committedSuccessfully')
}
