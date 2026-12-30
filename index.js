/**
 * dsh-github-prs — Host half.
 *
 * Exposes the read-only GitHub pull-request service in two ways:
 *
 *   - `/github-prs/api/state` and `/github-prs/api/pr` for the Web UI panel;
 *   - `github_pr_list` and `github_pr_read` agent tools.
 *
 * The GitHub token is discovered and used only on the Host. It is never
 * returned to the Client or embedded in tool output, warnings, or errors.
 * No route or tool writes to GitHub.
 */

import {
  GitHubError,
  GitHubManager,
  groupPullRequests,
  resolveConfig,
  summarizePullRequests,
} from './lib/github.js'

export const name = 'dsh-github-prs'
export const inject = ['tools', 'webServer']

const API_PREFIX = '/github-prs/api'
const MAX_BODY_BYTES = 64 * 1024
const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/
const LIST_FILTERS = new Set(['all', 'open', 'merged', 'closed', 'blocking', 'ci_failed'])
const REFRESH_VALUES = new Set(['1', 'true', 'yes'])

class HostError extends Error {
  constructor(status, code, message) {
    super(message)
    this.name = 'HostError'
    this.status = status
    this.code = code
  }
}

function badRequest(message) {
  return new HostError(400, 'bad_request', message)
}

function forbidden(message) {
  return new HostError(403, 'forbidden', message)
}

function notFound(message) {
  return new HostError(404, 'not_found', message)
}

function oneLine(text, limit) {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim()
  if (flat.length <= limit) return flat
  return `${flat.slice(0, Math.max(0, limit - 1))}…`
}

function truncateMiddle(text, maxChars) {
  const value = String(text ?? '')
  if (value.length <= maxChars) return value
  const marker = `\n\n[truncated ${value.length - maxChars} chars]\n\n`
  if (maxChars <= marker.length + 200) return `${value.slice(0, 100)}…`
  const tail = maxChars - marker.length - 200
  return `${value.slice(0, 200)}${marker}${value.slice(-tail)}`
}

/**
 * Lossless-JSON copy for route and tool results: drops undefined keys, turns
 * non-finite numbers and cycles into null. The Host rejects undefined/NaN in
 * tool output, so every result passes through here before returning.
 */
function jsonSafe(value, seen = new WeakSet()) {
  if (value === null) return null
  const type = typeof value
  if (type === 'string' || type === 'boolean') return value
  if (type === 'number') {
    if (!Number.isFinite(value)) return null
    return Object.is(value, -0) ? 0 : value
  }
  if (type !== 'object') return null
  if (seen.has(value)) return null
  seen.add(value)
  if (Array.isArray(value)) {
    const result = value.map((entry) => jsonSafe(entry, seen))
    seen.delete(value)
    return result
  }
  const result = {}
  for (const key of Object.keys(value)) {
    const entry = value[key]
    if (entry === undefined) continue
    result[key] = jsonSafe(entry, seen)
  }
  seen.delete(value)
  return result
}

function textBlock(text) {
  return [{ type: 'text', text: String(text ?? '') }]
}

function normalizeError(error) {
  if (error instanceof HostError) return error
  if (error instanceof GitHubError) {
    return new HostError(
      Number.isInteger(error.status) ? error.status : 502,
      typeof error.code === 'string' && error.code !== '' ? error.code : 'github_error',
      oneLine(error.message, 800) || 'GitHub request failed',
    )
  }
  if (error && typeof error === 'object' && Number.isInteger(error.status)
      && error.status >= 400 && error.status < 600 && typeof error.code === 'string') {
    return new HostError(error.status, error.code, oneLine(error.message, 800) || 'Request failed')
  }
  if (error && error.name === 'AbortError') {
    return new HostError(503, 'github_unreachable', 'GitHub request was aborted')
  }
  return new HostError(500, 'internal', oneLine(error?.message || String(error), 800) || 'Internal error')
}

function toolFailure(error) {
  if (error && error.name === 'AbortError') return error
  const normalized = normalizeError(error)
  const wrapped = new Error(normalized.message)
  wrapped.code = normalized.code
  return wrapped
}

function requireObject(value, label = 'arguments') {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw badRequest(`${label} must be a JSON object`)
  }
  return value
}

function parseRepo(raw, label = 'repo') {
  if (typeof raw !== 'string' || !REPO_PATTERN.test(raw.trim())) {
    throw badRequest(`${label} must be an "owner/name" repository string`)
  }
  return raw.trim()
}

function parseNumber(raw, label = 'number') {
  const value = typeof raw === 'number' ? raw : Number.parseInt(String(raw ?? ''), 10)
  if (!Number.isInteger(value) || value < 1 || value > 2_147_483_647) {
    throw badRequest(`${label} must be a positive integer`)
  }
  return value
}

function parseRefresh(raw) {
  if (raw === true || raw === 1) return true
  return REFRESH_VALUES.has(String(raw ?? '').toLowerCase())
}

/* --------------------------------------------------------------------------
 * API handler
 * ------------------------------------------------------------------------ */

function sendJson(res, status, body) {
  if (res.headersSent) {
    res.end()
    return
  }
  const payload = JSON.stringify(jsonSafe(body))
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.setHeader('x-content-type-options', 'nosniff')
  res.end(payload)
}

function assertOwner(peer) {
  if (!peer) throw new HostError(401, 'unauthorized', 'Authentication is required')
  if (peer.signal?.aborted) throw new HostError(401, 'unauthorized', 'Connection is closed')
  if (peer.principal?.kind !== 'owner') {
    throw forbidden('Only the local owner may view GitHub pull requests')
  }
}

/**
 * Build the prefix route handler. Exported for tests; `apply` wires it to the
 * Host WebServer. `deps` holds the shared manager.
 */
export function createApiHandler(deps) {
  const { manager } = deps
  if (!manager) throw new Error('dsh-github-prs: createApiHandler requires a manager')

  return async function handleGithubPrApi(req, res, peer) {
    try {
      assertOwner(peer)
      const method = String(req.method || 'GET').toUpperCase()
      if (method !== 'GET') {
        throw new HostError(405, 'bad_request', 'Only GET is supported; this plugin is read-only toward GitHub')
      }
      const url = new URL(req.url || '/', 'http://localhost')
      const suffix = url.pathname.startsWith(API_PREFIX)
        ? url.pathname.slice(API_PREFIX.length)
        : ''
      if (!suffix.startsWith('/') || suffix === '/') {
        throw notFound('Unknown GitHub PR endpoint')
      }
      const route = suffix.slice(1)
      if (route === 'state') {
        const force = parseRefresh(url.searchParams.get('refresh'))
        const wantSnapshot = parseRefresh(url.searchParams.get('snapshot'))
        if (wantSnapshot && !force) {
          const snapshot = await manager.listSnapshot()
          if (snapshot) {
            sendJson(res, 200, { ...snapshot.payload, ok: true, snapshot: true, snapshotSavedAt: snapshot.savedAt })
          } else {
            sendJson(res, 200, { ok: true, snapshot: false })
          }
          return
        }
        const payload = await manager.list({ force })
        sendJson(res, 200, { ok: true, ...payload })
        return
      }
      if (route === 'pr') {
        const repo = parseRepo(url.searchParams.get('repo'))
        const number = parseNumber(url.searchParams.get('number'))
        const force = parseRefresh(url.searchParams.get('refresh'))
        const wantSnapshot = parseRefresh(url.searchParams.get('snapshot'))
        if (wantSnapshot && !force) {
          const snapshot = await manager.detailSnapshot({ repo, number })
          if (snapshot) {
            sendJson(res, 200, { ...snapshot.payload, ok: true, snapshot: true, snapshotSavedAt: snapshot.savedAt })
          } else {
            sendJson(res, 200, { ok: true, snapshot: false })
          }
          return
        }
        const payload = await manager.detail({ repo, number, force })
        sendJson(res, 200, { ok: true, ...payload })
        return
      }
      throw notFound('Unknown GitHub PR endpoint')
    } catch (error) {
      const normalized = normalizeError(error)
      if (!res.headersSent) {
        sendJson(res, normalized.status, {
          ok: false,
          error: { code: normalized.code, message: oneLine(normalized.message, 800) },
        })
      } else {
        res.end()
      }
    }
  }
}

/* --------------------------------------------------------------------------
 * Tool presentation helpers
 * ------------------------------------------------------------------------ */

function autoReviewSummary(autoReview) {
  if (!autoReview || autoReview.present !== true) return 'auto-review: not run'
  const parts = []
  if (autoReview.gate) parts.push('gate failed')
  else if (autoReview.blocking) parts.push(`BLOCKING (${autoReview.blockingCount})`)
  else parts.push('clean')
  if (Number.isFinite(autoReview.score)) parts.push(`${autoReview.score}/100`)
  if (autoReview.round) parts.push(`round ${autoReview.round}`)
  if (autoReview.approved) parts.push('approved')
  if (autoReview.stale) parts.push('stale vs head')
  return `auto-review: ${parts.join(' · ')}`
}

function ciSummary(ci) {
  const state = ci?.state || 'none'
  if (state === 'none') return 'ci: none'
  const parts = []
  if (Number.isFinite(ci.passed) && ci.passed > 0) parts.push(`${ci.passed} passed`)
  if (Number.isFinite(ci.failed) && ci.failed > 0) parts.push(`${ci.failed} failed`)
  if (Number.isFinite(ci.pending) && ci.pending > 0) parts.push(`${ci.pending} pending`)
  if (Number.isFinite(ci.skipped) && ci.skipped > 0) parts.push(`${ci.skipped} skipped`)
  if (Number.isFinite(ci.neutral) && ci.neutral > 0) parts.push(`${ci.neutral} neutral`)
  return `ci: ${state}${parts.length ? ` (${parts.join(', ')})` : ''}`
}

function formatDate(value) {
  if (typeof value !== 'string' || value === '') return 'unknown'
  return value.replace('T', ' ').replace(/\.\d+Z$/, 'Z')
}

function renderPrList(value) {
  const lines = []
  const filter = value?.filter || {}
  const summary = value?.summary || {}
  const scope = filter.status && filter.status !== 'all' ? ` · filter=${filter.status}` : ''
  const repoScope = filter.repo ? ` · repo=${filter.repo}` : ''
  lines.push(`GitHub PRs for @${value?.login || '?'} (viewer @${value?.viewer || '?'}) — ${value?.pullRequests?.length ?? 0} shown${value?.totalBeforeFilter != null ? ` of ${value.totalBeforeFilter}` : ''}${scope}${repoScope}`)
  lines.push(`Summary: open=${summary.open ?? 0} (ready=${summary.ready ?? 0}, draft=${summary.draft ?? 0}), merged=${summary.merged ?? 0}, closed=${summary.closed ?? 0}; open blocking=${summary.blocking ?? 0}, gate=${summary.gate ?? 0}, ciFailed=${summary.ciFailed ?? 0}, ciPending=${summary.ciPending ?? 0}`)
  lines.push(`Updated: ${formatDate(value?.generatedAt)}`)
  if (Array.isArray(value?.warnings) && value.warnings.length > 0) {
    for (const warning of value.warnings) lines.push(`Warning: ${warning}`)
  }
  if (!value?.pullRequests?.length) {
    lines.push('', 'No pull requests match.')
    return lines.join('\n')
  }
  for (const group of value.groups || []) {
    lines.push('', `## ${group.repo} — ${group.count} PR(s), ${group.openCount} open`)
    for (const pr of group.pullRequests || []) {
      lines.push(`- ${pr.repo}#${pr.number} [${pr.status || pr.state || 'unknown'}] ${pr.title}`)
      lines.push(`  ${ciSummary(pr.ci)} · ${autoReviewSummary(pr.autoReview)} · updated ${formatDate(pr.updatedAt)}`)
      lines.push(`  ${pr.url}`)
    }
  }
  return lines.join('\n')
}

function authorTag(authorType) {
  if (authorType === 'self') return 'me'
  if (authorType === 'bot') return 'bot'
  return 'human'
}

function renderPrDetail(value) {
  const pr = value?.pullRequest || {}
  const lines = []
  lines.push(`${pr.repo}#${pr.number}: ${pr.title}`)
  lines.push(`Status: ${pr.status || pr.state || 'unknown'} · author=@${pr.author || '?'}`)
  lines.push(`Branches: ${pr.baseRef || '?'} ← ${pr.headRef || '?'} · head=${String(pr.headSha || '').slice(0, 12)} · updated ${formatDate(pr.updatedAt)}`)
  lines.push(`URL: ${pr.url}`)
  lines.push(`${ciSummary(value?.ci)} · ${autoReviewSummary(value?.autoReview)}`)
  const counts = value?.counts || {}
  lines.push(`Comments: issue=${counts.issueComments ?? 0}, human reviews=${counts.humanReviews ?? 0}, threads=${counts.threads ?? 0}, inline=${counts.inlineComments ?? 0}, auto-review rounds=${counts.autoReviewRounds ?? 0}`)
  if (Array.isArray(value?.warnings) && value.warnings.length > 0) {
    for (const warning of value.warnings) lines.push(`Warning: ${warning}`)
  }

  if (pr.body && String(pr.body).trim() !== '') {
    lines.push('', '## Description', truncateMiddle(pr.body, 2500))
  }

  const rounds = value?.autoReview?.rounds || []
  if (rounds.length > 0) {
    lines.push('', `## Auto-review (${rounds.length} round(s), newest first)`)
    for (const round of rounds.slice(0, 6)) {
      const heading = [
        round.verdict || 'unknown',
        round.blockingCount != null ? `${round.blockingCount} blocking` : null,
        round.nitCount != null ? `${round.nitCount} nit` : null,
        Number.isFinite(round.score) ? `${round.score}/100` : null,
        round.round ? `round ${round.round}` : null,
        round.commit ? `commit ${round.commit}` : null,
        round.approved ? 'approved' : null,
        round.stale ? 'stale vs head' : null,
      ].filter(Boolean).join(' · ')
      lines.push(`### ${formatDate(round.reviewedAt)} · @${round.author || '?'} · ${heading}`)
      if (round.url) lines.push(round.url)
      if (round.body) lines.push(truncateMiddle(round.body, 2500))
    }
    if (rounds.length > 6) lines.push(`…and ${rounds.length - 6} earlier auto-review round(s) in the structured data.`)
  }

  const checks = value?.ci?.checks || []
  if (checks.length > 0) {
    lines.push('', '## CI checks')
    for (const check of checks) {
      lines.push(`- ${check.name}: ${check.state}${check.raw && check.raw !== check.state ? ` (${check.raw})` : ''}${check.url ? ` — ${check.url}` : ''}`)
    }
  }

  const timeline = value?.timeline || []
  lines.push('', `## Discussion timeline (${timeline.length} item(s), oldest first)`)
  if (timeline.length === 0) lines.push('No comments, reviews, or inline threads.')
  let budget = 14000
  for (const item of timeline) {
    let block = ''
    if (item.kind === 'issue') {
      block = `### ${formatDate(item.createdAt)} · @${item.author} [${authorTag(item.authorType)}] · comment\n${item.body}`
      if (item.url) block += `\n${item.url}`
    } else if (item.kind === 'review') {
      const reviewState = item.state ? ` · ${item.state.toLowerCase()}` : ''
      block = `### ${formatDate(item.createdAt)} · @${item.author} [${authorTag(item.authorType)}] · review${reviewState}\n${item.body && String(item.body).trim() !== '' ? item.body : '(no review body)'}`
      if (item.url) block += `\n${item.url}`
    } else if (item.kind === 'thread') {
      const where = `${item.path || '?'}${item.line != null ? `:${item.line}` : item.originalLine != null ? ` (old line ${item.originalLine})` : ''}`
      const threadLines = [`### ${formatDate(item.createdAt)} · inline thread · ${where}${item.autoReview ? ' · auto-review' : ''}`]
      if (item.url) threadLines.push(item.url)
      for (const comment of item.comments || []) {
        const label = comment.autoReview ? 'auto-review' : authorTag(comment.authorType)
        threadLines.push(`- @${comment.author} [${label}]${comment.isReply ? ' (reply)' : ''} · ${formatDate(comment.createdAt)}`)
        threadLines.push(comment.body)
      }
      block = threadLines.join('\n')
    } else {
      continue
    }
    const rendered = truncateMiddle(block, Math.max(400, Math.min(3000, budget)))
    if (budget - rendered.length < 0 && lines.length > 0 && timeline.length > 1) {
      lines.push('', '[discussion render budget reached; the remaining timeline items are still present in the structured tool data]')
      break
    }
    lines.push('', rendered)
    budget -= rendered.length
  }
  return lines.join('\n')
}

/* --------------------------------------------------------------------------
 * Agent tools
 * ------------------------------------------------------------------------ */

const OBJECT_SCHEMA = { type: 'object', additionalProperties: true }

export function createToolDefinitions(deps) {
  const { manager } = deps
  if (!manager) throw new Error('dsh-github-prs: createToolDefinitions requires a manager')

  return [
    {
      name: 'github_pr_list',
      description:
        'List GitHub pull requests authored by the tracked account, grouped by target repository. ' +
        'Each PR carries ready/draft/merged/closed status, CI aggregate (pass/fail/pending/none), and the latest ' +
        'auto-review verdict (clean/blockers/gate), blocking count, nit count, and score. Read-only. ' +
        'Use github_pr_read for a PR description, CI checks, auto-review rounds, and comments/replies.',
      parameters: {
        type: 'object',
        properties: {
          status: {
            type: 'string',
          enum: ['all', 'open', 'merged', 'closed', 'blocking', 'ci_failed'],
            description: 'Filter: all (default), open, merged, closed, blocking (open PRs where auto-review is blocking or the gate failed), ci_failed (open PRs with failed CI).',
          },
          repo: {
            type: 'string',
            description: 'Only PRs targeting this repository, as "owner/name" (for example "acme/widget").',
          },
          refresh: {
            type: 'boolean',
            description: 'Bypass the Host cache and fetch fresh data from GitHub.',
          },
        },
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            login: { type: 'string' },
            viewer: { type: 'string' },
            generatedAt: { type: 'string' },
            summary: OBJECT_SCHEMA,
            groups: { type: 'array', items: OBJECT_SCHEMA },
            pullRequests: { type: 'array', items: OBJECT_SCHEMA },
            warnings: { type: 'array', items: { type: 'string' } },
            filter: OBJECT_SCHEMA,
            totalBeforeFilter: { type: 'integer' },
          },
          required: ['pullRequests'],
          additionalProperties: true,
        },
        render(_args, value) {
          return textBlock(renderPrList(value))
        },
      },
      async execute(args, exec) {
        try {
          const input = requireObject(args)
          const status = input.status === undefined ? 'all' : String(input.status)
          if (!LIST_FILTERS.has(status)) {
            throw badRequest(`status must be one of ${[...LIST_FILTERS].join(', ')}`)
          }
          let repo = null
          if (input.repo !== undefined && input.repo !== null && String(input.repo).trim() !== '') {
            repo = parseRepo(input.repo)
          }
          const refresh = input.refresh === true
          const payload = await manager.list({ force: refresh })
          if (exec?.signal?.aborted) throw Object.assign(new Error('Tool call aborted'), { name: 'AbortError' })
          const totalBeforeFilter = Array.isArray(payload?.pullRequests) ? payload.pullRequests.length : 0
          let items = Array.isArray(payload?.pullRequests) ? payload.pullRequests.slice() : []
          if (repo) {
            const needle = repo.toLowerCase()
            items = items.filter((item) => String(item?.repo || '').toLowerCase() === needle)
          }
          if (status === 'open') items = items.filter((item) => item?.state === 'open')
          else if (status === 'merged') items = items.filter((item) => item?.status === 'merged')
          else if (status === 'closed') items = items.filter((item) => item?.status === 'closed')
          else if (status === 'blocking') items = items.filter((item) => item?.state === 'open' && item?.autoReview?.present === true && (item.autoReview.blocking === true || item.autoReview.gate === true))
          else if (status === 'ci_failed') items = items.filter((item) => item?.state === 'open' && item?.ci?.state === 'fail')
          const groups = groupPullRequests(items)
          const summary = summarizePullRequests(items)
          const result = {
            ...payload,
            filter: { status, repo: repo || null },
            summary,
            groups,
            pullRequests: items,
            totalBeforeFilter,
          }
          if (repo && items.length === 0) {
            result.warnings = [...(Array.isArray(payload?.warnings) ? payload.warnings : []), `No tracked pull requests target ${repo}.`]
          }
          return jsonSafe(result)
        } catch (error) {
          throw toolFailure(error)
        }
      },
    },

    {
      name: 'github_pr_read',
      description:
        'Read one tracked GitHub pull request in detail: status, description, full CI check list, auto-review rounds ' +
        '(verdict, blocking count, nit count, score, commit, staleness), and a chronological discussion timeline including ' +
        'issue comments, human review summaries, and inline review threads with human replies. Read-only. ' +
        'Use github_pr_list first to find repo and number.',
      parameters: {
        type: 'object',
        properties: {
          repo: {
            type: 'string',
            description: 'Target repository as "owner/name", for example "acme/widget".',
          },
          number: {
            type: 'integer',
            description: 'Pull request number.',
          },
          refresh: {
            type: 'boolean',
            description: 'Bypass the Host cache and fetch fresh data from GitHub.',
          },
        },
        required: ['repo', 'number'],
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            generatedAt: { type: 'string' },
            pullRequest: OBJECT_SCHEMA,
            ci: OBJECT_SCHEMA,
            autoReview: OBJECT_SCHEMA,
            timeline: { type: 'array', items: OBJECT_SCHEMA },
            counts: OBJECT_SCHEMA,
            warnings: { type: 'array', items: { type: 'string' } },
          },
          required: ['pullRequest', 'timeline'],
          additionalProperties: true,
        },
        render(_args, value) {
          return textBlock(renderPrDetail(value))
        },
      },
      async execute(args, exec) {
        try {
          const input = requireObject(args)
          const repo = parseRepo(input.repo)
          const number = parseNumber(input.number)
          const refresh = input.refresh === true
          const result = await manager.detail({ repo, number, force: refresh })
          if (exec?.signal?.aborted) throw Object.assign(new Error('Tool call aborted'), { name: 'AbortError' })
          return jsonSafe(result)
        } catch (error) {
          throw toolFailure(error)
        }
      },
    },
  ]
}

/* --------------------------------------------------------------------------
 * Plugin entry
 * ------------------------------------------------------------------------ */

export function apply(ctx, rawConfig) {
  const config = resolveConfig(rawConfig)
  const manager = new GitHubManager({ config })
  const deps = { manager, config }

  ctx.effect(
    () => ctx.webServer.register({
      kind: 'prefix',
      path: API_PREFIX,
      auth: 'required',
      handler: createApiHandler(deps),
    }),
    'github-prs: HTTP API',
  )

  for (const definition of createToolDefinitions(deps)) {
    ctx.effect(
      () => ctx.tools.register(definition),
      `github-prs: ${definition.name}`,
    )
  }

  ctx.effect(
    () => () => {
      try {
        if (typeof manager.dispose === 'function') Promise.resolve(manager.dispose()).catch(() => {})
      } catch {
        // Best effort during Host shutdown.
      }
    },
    'github-prs: dispose caches',
  )
}

/**
 * Load-time config validation in the StandardSchemaV1 shape the DSH Loader
 * reads (`runtime.Config['~standard'].validate`). `resolveConfig` in
 * lib/github.js remains the single source of defaults and errors.
 */
export const Config = {
  '~standard': {
    version: 1,
    vendor: 'dsh-github-prs',
    validate(value) {
      try {
        return { value: resolveConfig(value ?? {}) }
      } catch (error) {
        return {
          issues: [{ message: error && typeof error.message === 'string' ? error.message : String(error) }],
        }
      }
    },
  },
}
