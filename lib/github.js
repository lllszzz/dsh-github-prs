/**
 * dsh-github-prs data layer — read-only GitHub PR access.
 *
 * Everything here is dependency-free (Node 22 built-ins only) and is designed
 * to be unit-tested with an injected `fetchImpl`, `token`, `env`, `home`,
 * `readFile` and `now`. The module never writes to GitHub.
 *
 * Main entry points:
 *   - GitHubManager: list({ force }) / detail({ repo, number, force })
 *   - discoverToken:  GH_TOKEN -> GITHUB_TOKEN -> gh hosts.yml -> git-credentials
 *   - resolveConfig:  validates/clamps the plugin config
 *   - pure helpers:   classifyStatus, aggregateChecks, parseAutoReviewMarker,
 *                     analyzeAutoReviews, groupPullRequests, summarizePullRequests
 *
 * Security: the GitHub token is only ever placed in the `authorization` request
 * header. It is never returned in payloads, written to disk, or embedded in an
 * error message.
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const API_BASE = 'https://api.github.com'
export const USER_AGENT = 'dsh-github-prs'

/** Maximum number of PRs the GraphQL search page may return (GitHub's limit). */
export const PAGE_SIZE = 100
/** REST pagination cap for detail collections (5 pages x 100 = 500 items). */
export const DETAIL_PAGE_CAP = 500
/** On-disk snapshot format for instant page opens. */
export const SNAPSHOT_VERSION = 1
/** Keep the most recently viewed PR details in the snapshot. */
export const SNAPSHOT_MAX_DETAILS = 30
export const DETAIL_MAX_PAGES = 5
/** Contexts requested per PR in the list query (current PRs have <= 4). */
export const LIST_CONTEXTS_LIMIT = 50
/** Reviews requested per PR in the list query (current max is 35). */
export const LIST_REVIEWS_LIMIT = 50
/** Safety bound on GraphQL search pages so a broken cursor cannot loop. */
const MAX_SEARCH_PAGES = 10
/** Hard cap on cached detail payloads (one PR is roughly a few hundred KB). */
const MAX_DETAIL_CACHE_ENTRIES = 100

export const CONFIG_DEFAULTS = Object.freeze({
  login: '',
  maxPullRequests: 100,
  refreshMs: 300000,
  requestTimeoutMs: 45000,
  cacheTtlMs: 15000,
  snapshotFile: '',
})

const CONFIG_KEYS = new Set(Object.keys(CONFIG_DEFAULTS))

/* --------------------------------------------------------------------------
 * Errors
 * ------------------------------------------------------------------------ */

/**
 * Error shape the Host maps to an HTTP status and a stable client-side code.
 * `.status` is HTTP-like; `.code` is one of the codes in CONTRACT.md.
 */
export class GitHubError extends Error {
  constructor(status, code, message) {
    super(String(message ?? code ?? 'GitHub error'))
    this.name = 'GitHubError'
    this.status = status
    this.code = code
  }
}

const badRequest = (message) => new GitHubError(400, 'bad_request', message)
const noToken = () => new GitHubError(
  401,
  'github_no_token',
  'No GitHub token found. Set GH_TOKEN or GITHUB_TOKEN, log in with gh, or add a github.com entry to ~/.git-credentials.',
)
const unauthorized = () => new GitHubError(401, 'github_unauthorized', 'GitHub rejected the token (HTTP 401)')
const forbidden = (message = 'GitHub denied access (HTTP 403)') => new GitHubError(403, 'github_forbidden', message)
const notFound = (message = 'GitHub resource was not found or is not visible to the token') =>
  new GitHubError(404, 'github_not_found', message)
const rateLimited = (message) => new GitHubError(429, 'github_rate_limited', message)
const graphqlError = (message) => new GitHubError(502, 'github_graphql', message)
const unreachable = (message) => new GitHubError(503, 'github_unreachable', message)

/* --------------------------------------------------------------------------
 * Small generic helpers
 * ------------------------------------------------------------------------ */

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value)
}

function toInt(value, fallback = 0) {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.trunc(value)
  const parsed = Number.parseInt(String(value ?? ''), 10)
  return Number.isFinite(parsed) ? parsed : fallback
}

function clampInt(value, min, max, fallback) {
  const n = typeof value === 'number'
    ? Math.trunc(value)
    : Number.parseInt(String(value ?? ''), 10)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, n))
}

/** Collapse whitespace and truncate for short messages/warnings. */
function oneLine(value, max = 160) {
  const flat = String(value ?? '').replace(/\s+/g, ' ').trim()
  if (flat.length <= max) return flat
  return `${flat.slice(0, Math.max(0, max - 1))}…`
}

/** Never let a token leak through an error/warning string. */
function redactSecret(text, token) {
  const value = String(text ?? '')
  if (typeof token !== 'string' || token.length < 4) return value
  return value.split(token).join('[redacted]')
}

function cloneJson(value) {
  if (typeof globalThis.structuredClone === 'function') {
    try {
      return globalThis.structuredClone(value)
    } catch { /* fall through to JSON copy */ }
  }
  return JSON.parse(JSON.stringify(value))
}

function toIdString(value) {
  if (value === null || value === undefined) return null
  const text = String(value)
  return text.length > 0 ? text : null
}

function toIsoOrNull(value) {
  if (typeof value === 'string' && value.trim() !== '') return value
  return null
}

function timeValue(value) {
  if (value instanceof Date) return value.getTime()
  if (typeof value === 'number') return Number.isFinite(value) ? value : 0
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Date.parse(value)
    return Number.isFinite(parsed) ? parsed : 0
  }
  return 0
}

function headerValue(headers, name) {
  if (!headers) return null
  if (typeof headers.get === 'function') {
    const value = headers.get(name)
    return value === undefined ? null : value
  }
  if (typeof headers === 'object') {
    const target = String(name).toLowerCase()
    for (const key of Object.keys(headers)) {
      if (key.toLowerCase() === target) {
        const value = headers[key]
        return value === undefined ? null : value
      }
    }
  }
  return null
}

/** `force` may arrive as a boolean or a query-string-ish value. */
function isTruthyFlag(value) {
  return value === true || value === 1 || value === '1' || value === 'true' || value === 'refresh'
}

function upper(value) {
  return value === null || value === undefined ? '' : String(value).trim().toUpperCase()
}

function splitRepo(repo) {
  const text = typeof repo === 'string' ? repo : ''
  const index = text.indexOf('/')
  if (index <= 0 || index === text.length - 1) return ['', '']
  return [text.slice(0, index), text.slice(index + 1)]
}

/**
 * Accept an array, Set, other iterable or single string where a list of
 * values is expected. Used for auto-review author/id collections: callers may
 * hand in either arrays (from analyzeAutoReviews) or Sets (already-deduped).
 */
function toIterableArray(value) {
  if (value === null || value === undefined) return []
  if (Array.isArray(value)) return value
  if (typeof value === 'string') return [value]
  if (typeof value[Symbol.iterator] === 'function') return [...value]
  return []
}

/* --------------------------------------------------------------------------
 * Config
 * ------------------------------------------------------------------------ */

/**
 * Validate config keys and clamp numeric values. Unknown keys are an error;
 * a non-object raw config (e.g. undefined from the loader) becomes defaults.
 */
export function resolveConfig(raw) {
  const config = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const unknown = Object.keys(config).filter((key) => !CONFIG_KEYS.has(key))
  if (unknown.length > 0) {
    throw new Error(`dsh-github-prs: unknown config key(s): ${unknown.join(', ')}`)
  }
  let login = config.login ?? ''
  if (typeof login !== 'string') {
    throw new Error('dsh-github-prs: config.login must be a string')
  }
  login = login.trim()
  if (/\s/.test(login)) {
    throw new Error('dsh-github-prs: config.login must not contain whitespace')
  }
  let snapshotFile = config.snapshotFile ?? ''
  if (typeof snapshotFile !== 'string') {
    throw new Error('dsh-github-prs: config.snapshotFile must be a string')
  }
  snapshotFile = snapshotFile.trim()
  return {
    login,
    maxPullRequests: clampInt(config.maxPullRequests, 1, 200, CONFIG_DEFAULTS.maxPullRequests),
    refreshMs: clampInt(config.refreshMs, 15000, 600000, CONFIG_DEFAULTS.refreshMs),
    requestTimeoutMs: clampInt(config.requestTimeoutMs, 2000, 120000, CONFIG_DEFAULTS.requestTimeoutMs),
    cacheTtlMs: clampInt(config.cacheTtlMs, 0, 300000, CONFIG_DEFAULTS.cacheTtlMs),
    snapshotFile,
  }
}

/* --------------------------------------------------------------------------
 * Token discovery
 * ------------------------------------------------------------------------ */

async function readOptionalFile(readFile, filePath) {
  try {
    const value = await readFile(filePath)
    if (typeof value === 'string') return value
    if (value && typeof value.toString === 'function') return value.toString('utf8')
    return null
  } catch {
    // Missing or unreadable credentials files are simply skipped; discovery
    // moves on to the next source and finally reports github_no_token.
    return null
  }
}

function unquoteYamlScalar(value) {
  let text = String(value ?? '').trim()
  // Strip a trailing " # comment" (tokens never contain spaces).
  text = text.replace(/\s+#.*$/, '').trim()
  if (text.length >= 2) {
    const first = text[0]
    const last = text[text.length - 1]
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return text.slice(1, -1)
    }
  }
  return text
}

/**
 * Extract `oauth_token` for the `github.com` host from gh's hosts.yml.
 * Handles the small YAML subset gh writes (top-level host key + indented
 * `oauth_token: ...`) plus the inline `{oauth_token: ...}` brace form.
 */
export function parseGhHostsToken(text) {
  const source = String(text ?? '')
  let inGithub = false
  for (const rawLine of source.split(/\r?\n/)) {
    const line = rawLine.replace(/\t/g, '  ')
    if (line.trim() === '' || line.trim().startsWith('#')) continue
    const indent = line.length - line.trimStart().length
    if (indent === 0) {
      const topKey = unquoteYamlScalar(line.replace(/:.*$/, ''))
      const rest = line.slice(line.indexOf(':') + 1)
      inGithub = topKey === 'github.com'
      if (inGithub && rest.trim().startsWith('{')) {
        const inline = /oauth_token\s*:\s*([^,}\s]+)/.exec(rest)
        if (inline) {
          const token = unquoteYamlScalar(inline[1])
          if (token) return token
        }
      }
      continue
    }
    if (!inGithub) continue
    const match = /^\s*oauth_token\s*:\s*(.*)$/.exec(line)
    if (match) {
      const token = unquoteYamlScalar(match[1])
      if (token) return token
    }
  }
  return null
}

/**
 * Extract the password of the first `https://…@github.com` entry in
 * ~/.git-credentials. A bare `https://<token>@github.com` entry (no colon) is
 * accepted with the username as the token, which is how some tools store it.
 */
export function parseGitCredentialsToken(text) {
  for (const rawLine of String(text ?? '').split(/\r?\n/)) {
    const line = rawLine.trim()
    if (line === '' || line.startsWith('#')) continue
    const match = /^https?:\/\/([^/@\s]+)@github\.com(?::\d+)?(?:\/.*)?$/i.exec(line)
    if (!match) continue
    const authority = match[1]
    const colon = authority.indexOf(':')
    let user = authority
    let pass = ''
    if (colon >= 0) {
      user = authority.slice(0, colon)
      pass = authority.slice(colon + 1)
    }
    const decode = (value) => {
      try {
        return decodeURIComponent(value)
      } catch {
        return value
      }
    }
    const password = decode(pass)
    const username = decode(user)
    const token = password || username
    if (token) return token
  }
  return null
}

/**
 * Discover a GitHub token in the contract order:
 *   1. explicit `token` option (injection/tests)
 *   2. env.GH_TOKEN, then env.GITHUB_TOKEN
 *   3. ~/.config/gh/hosts.yml -> github.com -> oauth_token
 *   4. ~/.git-credentials -> password of the https://…@github.com entry
 *
 * The token is returned to the caller only and is never logged.
 */
export async function discoverToken(options = {}) {
  const explicit = typeof options.token === 'string' ? options.token.trim() : ''
  if (explicit) return explicit

  const env = options.env ?? process.env
  const fromGh = typeof env?.GH_TOKEN === 'string' ? env.GH_TOKEN.trim() : ''
  if (fromGh) return fromGh
  const fromGithub = typeof env?.GITHUB_TOKEN === 'string' ? env.GITHUB_TOKEN.trim() : ''
  if (fromGithub) return fromGithub

  const homeValue = options.home === undefined || options.home === null ? '' : String(options.home).trim()
  const home = homeValue === '' ? os.homedir() : homeValue
  const readFile = options.readFile ?? ((filePath) => fs.promises.readFile(filePath, 'utf8'))

  const hostsPath = path.join(home, '.config', 'gh', 'hosts.yml')
  const hostsText = await readOptionalFile(readFile, hostsPath)
  if (hostsText) {
    const ghToken = parseGhHostsToken(hostsText)
    if (ghToken) return ghToken
  }

  const credentialsPath = path.join(home, '.git-credentials')
  const credentialsText = await readOptionalFile(readFile, credentialsPath)
  if (credentialsText) {
    const credentialsToken = parseGitCredentialsToken(credentialsText)
    if (credentialsToken) return credentialsToken
  }

  throw noToken()
}

/* --------------------------------------------------------------------------
 * Status classification
 * ------------------------------------------------------------------------ */

function normalizePrState(rawState, merged) {
  const state = String(rawState ?? '').trim().toLowerCase()
  if (state === 'open') return 'open'
  if (state === 'closed' || state === 'merged') return 'closed'
  // Missing/unknown state: merged wins, otherwise assume open.
  return merged ? 'closed' : 'open'
}

/**
 * Exactly one of merged | closed | draft | ready.
 * Accepts `{ state, draft|isDraft, merged, mergedAt|merged_at }` or positional
 * `(state, draft, merged)`. `merged` wins over closed; open splits on draft.
 */
export function classifyStatus(input, draftArg, mergedArg) {
  let rawState
  let draft = false
  let merged = false
  if (isRecord(input)) {
    rawState = input.state
    draft = Boolean(input.draft ?? input.isDraft ?? draftArg)
    if (typeof input.merged === 'boolean') merged = input.merged
    else merged = Boolean(input.mergedAt ?? input.merged_at ?? mergedArg)
  } else {
    rawState = input
    draft = Boolean(draftArg)
    merged = Boolean(mergedArg)
  }
  const stateText = String(rawState ?? '').trim().toLowerCase()
  if (merged || stateText === 'merged') return 'merged'
  if (stateText === 'closed') return 'closed'
  return draft ? 'draft' : 'ready'
}

/* --------------------------------------------------------------------------
 * CI checks: normalization and aggregation
 * ------------------------------------------------------------------------ */

function mapCheckConclusion(conclusion) {
  switch (upper(conclusion)) {
    case 'SUCCESS': return 'pass'
    case 'NEUTRAL': return 'neutral'
    case 'SKIPPED': return 'skipped'
    case 'FAILURE':
    case 'CANCELLED':
    case 'TIMED_OUT':
    case 'ACTION_REQUIRED':
    case 'STARTUP_FAILURE':
      return 'fail'
    case 'STALE':
      return 'pending'
    default:
      return 'pending'
  }
}

function checkAppName(raw) {
  if (typeof raw.app === 'string' && raw.app.trim() !== '') return raw.app
  if (isRecord(raw.app)) {
    const slug = raw.app.slug ?? raw.app.name
    if (typeof slug === 'string' && slug.trim() !== '') return slug
  }
  if (isRecord(raw.creator)) {
    const creator = raw.creator.login ?? raw.creator.slug
    if (typeof creator === 'string' && creator.trim() !== '') return creator
  }
  return null
}

function checkUrl(raw) {
  const url = raw.html_url ?? raw.details_url ?? raw.detailsUrl ?? raw.target_url ?? raw.url
  return typeof url === 'string' && url.trim() !== '' ? url : null
}

/**
 * Normalize a GraphQL CheckRun or a REST check_run to
 * `{ name, state, raw, app?, url? }`. `app`/`url` are only present when the
 * source provides them (GraphQL list data provides neither).
 */
export function normalizeCheckRun(raw) {
  if (!isRecord(raw)) return null
  const name = String(raw.name ?? raw.context ?? '')
  const status = upper(raw.status)
  const conclusion = upper(raw.conclusion)
  // A CheckRun that has not completed is always pending, whatever an earlier
  // conclusion field might say.
  const pendingByStatus = status !== '' && status !== 'COMPLETED'
  const state = pendingByStatus ? 'pending' : mapCheckConclusion(conclusion)
  const rawValue = pendingByStatus ? status : (conclusion || status)
  const app = checkAppName(raw)
  const url = checkUrl(raw)
  const check = { name, state, raw: rawValue }
  if (app !== null) check.app = app
  if (url !== null) check.url = url
  return check
}

/** Normalize a GraphQL StatusContext or a REST commit status entry. */
export function normalizeStatusContext(raw) {
  if (!isRecord(raw)) return null
  const name = String(raw.context ?? raw.name ?? '')
  const stateRaw = upper(raw.state)
  let state
  if (stateRaw === 'SUCCESS') state = 'pass'
  else if (stateRaw === 'FAILURE' || stateRaw === 'ERROR') state = 'fail'
  else if (stateRaw === 'PENDING' || stateRaw === 'EXPECTED') state = 'pending'
  else state = 'pending'
  const app = checkAppName(raw)
  const url = checkUrl(raw)
  const check = { name, state, raw: stateRaw }
  if (app !== null) check.app = app
  if (url !== null) check.url = url
  return check
}

/**
 * Normalize any check context. Uses `__typename` when present and infers the
 * kind from the fields otherwise (StatusContext carries `context`, CheckRun
 * carries `name`). Unknown/malformed entries are dropped.
 */
export function normalizeCheck(raw) {
  if (!isRecord(raw)) return null
  const typename = String(raw.__typename ?? raw.type ?? '')
  if (typename === 'StatusContext') return normalizeStatusContext(raw)
  if (typename === 'CheckRun') return normalizeCheckRun(raw)
  if (raw.context !== undefined && raw.name === undefined) return normalizeStatusContext(raw)
  if (raw.name !== undefined || raw.status !== undefined || raw.conclusion !== undefined) {
    return normalizeCheckRun(raw)
  }
  return null
}

/** Aggregate normalized checks: fail > pending > pass, total 0 -> none. */
export function aggregateChecks(checks = []) {
  const list = Array.isArray(checks) ? checks.filter(isRecord) : []
  const counts = { pass: 0, fail: 0, pending: 0, skipped: 0, neutral: 0 }
  for (const check of list) {
    const state = typeof check.state === 'string' ? check.state : ''
    if (Object.prototype.hasOwnProperty.call(counts, state)) counts[state] += 1
  }
  let state = 'pass'
  if (list.length === 0) state = 'none'
  else if (counts.fail > 0) state = 'fail'
  else if (counts.pending > 0) state = 'pending'
  return {
    state,
    total: list.length,
    passed: counts.pass,
    failed: counts.fail,
    pending: counts.pending,
    skipped: counts.skipped,
    neutral: counts.neutral,
    checks: list.map((check) => ({ ...check })),
  }
}

/** List payload checks omit app/url (GraphQL list data does not provide them). */
function toListCheck(check) {
  if (!isRecord(check)) return null
  return { name: check.name ?? '', state: check.state ?? 'pending', raw: check.raw ?? '' }
}

/* --------------------------------------------------------------------------
 * Auto-review parsing
 * ------------------------------------------------------------------------ */

/** Empty auto-review shape; detail adds `rounds: []`, list omits `body`. */
export const EMPTY_AUTO_REVIEW = Object.freeze({
  present: false,
  blocking: false,
  blockingCount: 0,
  nitCount: 0,
  score: null,
  verdict: null,
  gate: false,
  stale: false,
  approved: false,
  commit: null,
  round: null,
  reviewedAt: null,
  author: null,
  url: null,
  source: null,
  state: null,
  body: '',
})

export function emptyAutoReview() {
  return { ...EMPTY_AUTO_REVIEW }
}

const MARKER_COMMENT_RE = /<!--\s*dsh-auto-review\s+v(\d+)\b([\s\S]*?)-->/i
const MARKER_ROUND_RE = /\bround\s+(\d+)\s*\/\s*(\d+)\b/i
const MARKER_VERDICT_RE = /\bverdict\s+([A-Za-z_-]+)/i
const MARKER_COMMIT_RE = /\bcommit\s+`?([0-9a-fA-F]{4,40})`?(?![0-9a-fA-F])/i
const MARKER_FINDINGS_RE = /\bfindings\s+(\d+)\s+blocking\s*\/\s*(\d+)\s+nit\b/i
const MARKER_SCORE_RE = /\bscore\s+(\d{1,3})\s*\/\s*100\b/i

/**
 * Parse the hidden v2 marker from a review body. Returns null when no marker
 * is present. Fields that are missing in the marker are returned as null so
 * the caller can fall back to the visible body.
 */
export function parseAutoReviewMarker(body) {
  const text = typeof body === 'string' ? body : body === null || body === undefined ? '' : String(body)
  const match = MARKER_COMMENT_RE.exec(text)
  if (!match) return null
  const marker = match[0]
  const roundMatch = MARKER_ROUND_RE.exec(marker)
  const verdictMatch = MARKER_VERDICT_RE.exec(marker)
  const commitMatch = MARKER_COMMIT_RE.exec(marker)
  const findingsMatch = MARKER_FINDINGS_RE.exec(marker)
  const scoreMatch = MARKER_SCORE_RE.exec(marker)
  const verdictRaw = verdictMatch ? verdictMatch[1].toLowerCase() : null
  const verdict = verdictRaw === 'clean' || verdictRaw === 'blockers' || verdictRaw === 'gate'
    ? verdictRaw
    : null
  return {
    found: true,
    version: Number(match[1]),
    round: roundMatch ? `${roundMatch[1]}/${roundMatch[2]}` : null,
    verdict,
    commit: commitMatch ? commitMatch[1] : null,
    blockingCount: findingsMatch ? Number(findingsMatch[1]) : null,
    nitCount: findingsMatch ? Number(findingsMatch[2]) : null,
    score: scoreMatch ? Number(scoreMatch[1]) : null,
  }
}

function hasLegacyTrigger(body) {
  const text = String(body ?? '')
  if (/\*\*Merge verdict:/i.test(text)) return true
  if (/Verdict:\s*\*\*(?:not\s+)?ready to merge\*\*/i.test(text)) return true
  return false
}

/** Whether a review body is an auto-review summary and which format it uses. */
export function classifyReviewBody(body) {
  const text = typeof body === 'string' ? body : body === null || body === undefined ? '' : String(body)
  if (parseAutoReviewMarker(text)) return 'marker'
  if (hasLegacyTrigger(text)) return 'legacy'
  return null
}

/** Visible `Findings: N blocking · M nit` line (bold markers tolerated). */
function visibleFindings(body) {
  const match = /Findings\*{0,2}:\*{0,2}([^\n]*)/i.exec(String(body ?? ''))
  if (!match) return { blocking: null, nit: null }
  const line = match[1]
  const blocking = /(\d+)\s+blocking\b/i.exec(line)
  const nit = /(\d+)\s+nit\b/i.exec(line)
  return {
    blocking: blocking ? Number(blocking[1]) : null,
    nit: nit ? Number(nit[1]) : null,
  }
}

/** `**Merge verdict: N blocking finding…**` (bold optional). */
function visibleMergeVerdictBlocking(body) {
  const match = /(?:\*\*)?Merge verdict:\s*(\d+)\s+blocking/i.exec(String(body ?? ''))
  return match ? Number(match[1]) : null
}

/** Any `N blocking finding(s)` wording in the body. */
function visibleBlockingFindings(body) {
  let result = null
  for (const match of String(body ?? '').matchAll(/(\d+)\s+blocking\s+finding(?:s|\(s\))?(?![A-Za-z])/gi)) {
    const n = Number(match[1])
    result = result === null ? n : Math.max(result, n)
  }
  return result
}

/**
 * `N P1` / `N P2` counts (legacy wording). The lookbehind rejects refs like
 * "round-1 P1" or "P1-2" so prose about earlier rounds is not counted.
 */
function visiblePCounts(body) {
  let p1 = null
  let p2 = null
  for (const match of String(body ?? '').matchAll(/(?<![-\w])(\d+)\s+P1s?\b/g)) {
    const n = Number(match[1])
    p1 = p1 === null ? n : Math.max(p1, n)
  }
  for (const match of String(body ?? '').matchAll(/(?<![-\w])(\d+)\s+P2s?\b/g)) {
    const n = Number(match[1])
    p2 = p2 === null ? n : Math.max(p2, n)
  }
  return { p1, p2 }
}

/** `**Score: NN/100**` (bold optional) or a plain `score NN/100`. */
function visibleScore(body) {
  const text = String(body ?? '')
  const scored = /Score\*{0,2}:\s*\*{0,2}\s*(\d{1,3})\s*\/\s*100/i.exec(text)
  if (scored) return Number(scored[1])
  const plain = /\bscore\s+(\d{1,3})\s*\/\s*100\b/i.exec(text)
  return plain ? Number(plain[1]) : null
}

/** Legacy verdict: clean when it says no blocking findings / ready to merge. */
function legacyVerdict(body) {
  const text = String(body ?? '')
  if (/\bnot\s+ready\b/i.test(text)) return 'blockers'
  if (/no blocking findings/i.test(text)) return 'clean'
  if (/\bready to merge\b/i.test(text)) return 'clean'
  return 'blockers'
}

/** Legacy round `"N/M"` from `round N/M` or `round N of M`; else null. */
function parseLegacyRound(body) {
  const text = String(body ?? '')
  const match = /\bround\s+(\d+)\s*\/\s*(\d+)\b/i.exec(text)
    ?? /\bround\s+(\d+)\s+of\s+(\d+)\b/i.exec(text)
  return match ? `${match[1]}/${match[2]}` : null
}

/** Legacy commit SHA from `commit <sha>`, `head <sha>`, `revision: <sha>` or `at <sha>`. */
function parseLegacyCommit(body) {
  const text = String(body ?? '')
  const patterns = [
    /\bcommit\s+`?([0-9a-f]{4,40})`?(?![0-9a-f])/i,
    /\b(?:reviewed\s+)?head\s+`?([0-9a-f]{7,40})`?(?![0-9a-f])/i,
    /\brevision\s*[:\*]*\s*`?([0-9a-f]{7,40})`?(?![0-9a-f])/i,
    /\bat\s+`?([0-9a-f]{7,40})`?(?![0-9a-f])/i,
  ]
  for (const pattern of patterns) {
    const match = pattern.exec(text)
    if (match) return match[1]
  }
  return null
}

/** `commit` is stale unless it prefix-matches the current head SHA (either direction). */
function isStaleCommit(commit, headSha) {
  if (typeof commit !== 'string' || commit === '') return false
  if (typeof headSha !== 'string' || headSha === '') return false
  const a = commit.toLowerCase()
  const b = headSha.toLowerCase()
  return !(a.startsWith(b) || b.startsWith(a))
}

function normalizeReview(raw) {
  const review = isRecord(raw) ? raw : {}
  const author = review.author?.login
    ?? review.user?.login
    ?? (typeof review.author === 'string' ? review.author : null)
    ?? null
  return {
    id: toIdString(review.id),
    author: typeof author === 'string' && author !== '' ? author : null,
    state: review.state === null || review.state === undefined ? null : upper(review.state),
    body: typeof review.body === 'string' ? review.body : review.body === null || review.body === undefined ? '' : String(review.body),
    submittedAt: toIsoOrNull(review.submittedAt ?? review.submitted_at),
    // REST exposes `url` as the api.github.com endpoint and `html_url` as the
    // web URL; GraphQL / normalized reviews only carry `url`. Prefer the web URL.
    url: toIsoOrNull(review.html_url ?? review.url),
  }
}

const DEFAULT_LIST_AUTO_REVIEW_KEYS = [
  'present', 'blocking', 'blockingCount', 'nitCount', 'score', 'verdict',
  'gate', 'stale', 'approved', 'commit', 'round', 'reviewedAt', 'author',
  'url', 'source', 'state',
]

/** Project any summary onto the list-shape key order (no body). */
function pickListAutoReview(source) {
  const base = isRecord(source) ? source : EMPTY_AUTO_REVIEW
  const out = {}
  for (const key of DEFAULT_LIST_AUTO_REVIEW_KEYS) {
    const value = base[key]
    out[key] = value === undefined ? EMPTY_AUTO_REVIEW[key] : value
  }
  return out
}

function fullAutoReview(summary) {
  const base = isRecord(summary) ? summary : EMPTY_AUTO_REVIEW
  return {
    ...pickListAutoReview(base),
    body: typeof base.body === 'string' ? base.body : '',
  }
}

function buildAutoReviewSummary(review, source, { headSha } = {}) {
  const body = review.body ?? ''
  const normalizedState = review.state ?? null
  const findings = visibleFindings(body)
  const mergeVerdictBlocking = visibleMergeVerdictBlocking(body)
  let round = null
  let verdict = null
  let commit = null
  let blockingCount = 0
  let nitCount = 0
  let score = null

  if (source === 'marker') {
    const marker = parseAutoReviewMarker(body) ?? {}
    round = marker.round ?? null
    verdict = marker.verdict ?? null
    commit = marker.commit ?? null
    score = marker.score ?? visibleScore(body)
    const blockingParts = [marker.blockingCount, findings.blocking, mergeVerdictBlocking]
      .filter((value) => typeof value === 'number' && Number.isFinite(value))
    blockingCount = blockingParts.length > 0 ? Math.max(...blockingParts) : 0
    const nitParts = [marker.nitCount, findings.nit]
      .filter((value) => typeof value === 'number' && Number.isFinite(value))
    nitCount = nitParts.length > 0 ? Math.max(...nitParts) : 0
    if (!verdict) {
      verdict = hasLegacyTrigger(body) ? legacyVerdict(body) : (blockingCount > 0 ? 'blockers' : 'clean')
    }
    // A blockers verdict with all counts zero still reports at least one
    // blocking finding (the visible "Merge verdict" line may carry the count).
    if (verdict === 'blockers') blockingCount = Math.max(blockingCount, 1)
  } else {
    verdict = legacyVerdict(body)
    round = parseLegacyRound(body)
    commit = parseLegacyCommit(body)
    score = visibleScore(body)
    const pCounts = visiblePCounts(body)
    const blockingParts = [findings.blocking, mergeVerdictBlocking, visibleBlockingFindings(body), pCounts.p1]
      .filter((value) => typeof value === 'number' && Number.isFinite(value))
    blockingCount = blockingParts.length > 0 ? Math.max(...blockingParts) : 0
    const nitParts = [findings.nit, pCounts.p2]
      .filter((value) => typeof value === 'number' && Number.isFinite(value))
    nitCount = nitParts.length > 0 ? Math.max(...nitParts) : 0
    if (verdict === 'blockers') blockingCount = Math.max(blockingCount, 1)
  }

  const blocking = verdict === 'blockers' || blockingCount > 0
  const gate = verdict === 'gate'
  const stale = isStaleCommit(commit, headSha)
  const approved = source === 'marker'
    ? normalizedState === 'APPROVED'
    : (normalizedState === 'APPROVED' || /—\s*approved\./i.test(body))

  return {
    present: true,
    blocking,
    blockingCount,
    nitCount,
    score,
    verdict,
    gate,
    stale,
    approved,
    commit,
    round,
    reviewedAt: review.submittedAt ?? null,
    author: review.author ?? null,
    url: review.url ?? null,
    source,
    state: normalizedState,
    body,
  }
}

/**
 * Parse one auto-review summary review into the full summary shape (with
 * `body`/`state`/`source`), or null when the review is not an auto-review.
 */
export function parseAutoReview(review, { headSha } = {}) {
  const normalized = normalizeReview(review)
  const source = classifyReviewBody(normalized.body)
  if (!source) return null
  return fullAutoReview(buildAutoReviewSummary(normalized, source, { headSha }))
}

/**
 * Analyze a PR's reviews:
 *   - `rounds`: every auto-review summary, newest-first by submittedAt
 *     (ties: later input first), each the full summary shape;
 *   - `latest`: rounds[0] or null;
 *   - `present`: whether any auto-review summary exists;
 *   - `reviews`: normalized reviews tagged with `autoReview`/`autoReviewSource`;
 *   - `autoReviewAuthors` / `autoReviewReviewIds`: for inline comment tagging.
 */
export function analyzeAutoReviews(reviews, { headSha } = {}) {
  const list = Array.isArray(reviews) ? reviews : []
  const normalized = []
  const summaries = []
  const authorSet = new Set()
  const reviewIdSet = new Set()
  list.forEach((raw, index) => {
    const review = normalizeReview(raw)
    const source = classifyReviewBody(review.body)
    normalized.push({ ...review, autoReview: source !== null, autoReviewSource: source })
    if (source === null) return
    const summary = buildAutoReviewSummary(review, source, { headSha })
    summaries.push({ summary, index })
    if (review.author) authorSet.add(review.author.toLowerCase())
    if (review.id) reviewIdSet.add(review.id)
  })
  summaries.sort((a, b) => {
    const ta = timeValue(a.summary.reviewedAt)
    const tb = timeValue(b.summary.reviewedAt)
    if (ta !== tb) return tb - ta
    return b.index - a.index
  })
  const rounds = summaries.map(({ summary }) => fullAutoReview(summary))
  return {
    present: rounds.length > 0,
    latest: rounds[0] ?? null,
    rounds,
    reviews: normalized,
    autoReviewAuthors: [...authorSet],
    autoReviewReviewIds: [...reviewIdSet],
  }
}

/** List-shape autoReview (no body, no rounds). Accepts a summary or null. */
export function toListAutoReview(summary) {
  return pickListAutoReview(summary)
}

/** Detail-shape autoReview: latest summary + body + rounds (or empty shape). */
export function toDetailAutoReview(analysis) {
  const latest = analysis?.latest ?? null
  const rounds = Array.isArray(analysis?.rounds) ? analysis.rounds.map((round) => fullAutoReview(round)) : []
  if (!latest) {
    return { ...pickListAutoReview(null), body: '', rounds: [] }
  }
  return { ...pickListAutoReview(latest), body: typeof latest.body === 'string' ? latest.body : '', rounds }
}

/* --------------------------------------------------------------------------
 * Pull request normalization
 * ------------------------------------------------------------------------ */

export function normalizePullRequest(raw) {
  const pr = isRecord(raw) ? raw : {}
  const repo = pr.repository?.nameWithOwner
    ?? pr.base?.repo?.full_name
    ?? (typeof pr.repo === 'string' ? pr.repo : '')
  const [repoOwner, repoName] = splitRepo(repo)
  const number = toInt(pr.number, 0)

  let merged
  if (typeof pr.merged === 'boolean') merged = pr.merged
  else merged = pr.mergedAt != null || pr.merged_at != null || upper(pr.state) === 'MERGED'

  const draft = pr.draft !== undefined ? Boolean(pr.draft) : Boolean(pr.isDraft)
  const state = normalizePrState(pr.state, merged)
  const status = classifyStatus({ state, draft, merged })

  let url = pr.html_url ?? pr.url
  if (typeof url !== 'string' || url === '' || /^https?:\/\/api\.github\.com\//i.test(url)) {
    url = `https://github.com/${repo}/pull/${number}`
  }

  const authorLogin = pr.author?.login
    ?? pr.user?.login
    ?? (typeof pr.author === 'string' ? pr.author : null)
    ?? null
  const createdAt = toIsoOrNull(pr.createdAt ?? pr.created_at)
  const updatedAt = toIsoOrNull(pr.updatedAt ?? pr.updated_at)
  const mergedAt = toIsoOrNull(pr.mergedAt ?? pr.merged_at)

  return {
    id: `${repo}#${number}`,
    repo,
    repoOwner,
    repoName,
    number,
    title: typeof pr.title === 'string' ? pr.title : pr.title === null || pr.title === undefined ? '' : String(pr.title),
    url,
    state,
    draft,
    merged,
    status,
    author: authorLogin,
    baseRef: typeof pr.baseRefName === 'string' ? pr.baseRefName : pr.base?.ref ?? '',
    headRef: typeof pr.headRefName === 'string' ? pr.headRefName : pr.head?.ref ?? '',
    headSha: typeof pr.headRefOid === 'string' ? pr.headRefOid : pr.head?.sha ?? '',
    createdAt,
    updatedAt,
    mergedAt,
  }
}

function normalizeLabels(labels) {
  if (!Array.isArray(labels)) return []
  const out = []
  for (const label of labels) {
    if (typeof label === 'string') {
      out.push({ name: label, color: '' })
    } else if (isRecord(label)) {
      out.push({
        name: typeof label.name === 'string' ? label.name : '',
        color: typeof label.color === 'string' ? label.color : '',
      })
    }
  }
  return out
}

/* --------------------------------------------------------------------------
 * Discussion: threads, timeline, author types
 * ------------------------------------------------------------------------ */

/** self when author === PR author, bot for `[bot]` logins, else human. */
export function authorType(login, prAuthor = null) {
  const value = typeof login === 'string' ? login : login === null || login === undefined ? '' : String(login)
  if (value !== '' && typeof prAuthor === 'string' && prAuthor !== '' && value.toLowerCase() === prAuthor.toLowerCase()) {
    return 'self'
  }
  if (/\[bot\]$/i.test(value)) return 'bot'
  return 'human'
}

function normalizeIssueComment(raw) {
  const comment = isRecord(raw) ? raw : {}
  const author = comment.author?.login
    ?? comment.user?.login
    ?? (typeof comment.author === 'string' ? comment.author : null)
    ?? null
  return {
    id: toIdString(comment.id) ?? '',
    author: author === '' ? null : author,
    body: typeof comment.body === 'string' ? comment.body : comment.body === null || comment.body === undefined ? '' : String(comment.body),
    createdAt: toIsoOrNull(comment.createdAt ?? comment.created_at),
    // REST issue comments have `url` (api.github.com) and `html_url` (web).
    url: toIsoOrNull(comment.html_url ?? comment.url),
  }
}

function normalizeReviewComment(raw) {
  const comment = isRecord(raw) ? raw : {}
  const author = comment.author?.login
    ?? comment.user?.login
    ?? (typeof comment.author === 'string' ? comment.author : null)
    ?? null
  return {
    id: toIdString(comment.id) ?? '',
    author: author === '' ? null : author,
    body: typeof comment.body === 'string' ? comment.body : comment.body === null || comment.body === undefined ? '' : String(comment.body),
    createdAt: toIsoOrNull(comment.createdAt ?? comment.created_at),
    // REST review comments have `url` (api.github.com) and `html_url` (web).
    url: toIsoOrNull(comment.html_url ?? comment.url),
    path: typeof comment.path === 'string' ? comment.path : null,
    line: typeof comment.line === 'number' && Number.isFinite(comment.line) ? comment.line : null,
    originalLine: typeof (comment.originalLine ?? comment.original_line) === 'number'
      ? (comment.originalLine ?? comment.original_line)
      : null,
    reviewId: toIdString(comment.reviewId ?? comment.pull_request_review_id ?? comment.pullRequestReviewId),
    inReplyToId: toIdString(comment.inReplyToId ?? comment.in_reply_to_id),
    diffHunk: typeof (comment.diffHunk ?? comment.diff_hunk) === 'string' ? (comment.diffHunk ?? comment.diff_hunk) : '',
  }
}

const AUTO_REVIEW_INLINE_RE = /^\s*\*\*(?:P0|P1|P2)\*\*\s*[—–-]/

function inlineCommentIsAutoReview(comment, { autoReviewAuthors, autoReviewReviewIds }) {
  // Replies are never auto-review, even inside an auto-review thread.
  if (comment.inReplyToId !== null) return false
  if (comment.reviewId !== null && autoReviewReviewIds.has(comment.reviewId)) return true
  if (!AUTO_REVIEW_INLINE_RE.test(comment.body)) return false
  const author = typeof comment.author === 'string' ? comment.author.toLowerCase() : ''
  return author !== '' && autoReviewAuthors.has(author)
}

function compareEntries(a, b) {
  const ta = timeValue(a.createdAt)
  const tb = timeValue(b.createdAt)
  if (ta !== tb) return ta - tb
  return a.order - b.order
}

/**
 * Group inline review comments into threads by `in_reply_to_id` (recursively
 * to the root). A reply whose parent is outside the fetched pages becomes its
 * own thread. Comments inside a thread stay ascending by createdAt.
 */
export function buildThreads(reviewComments, options = {}) {
  const prAuthor = options.prAuthor ?? null
  const autoReviewAuthors = new Set(
    toIterableArray(options.autoReviewAuthors).map((value) => String(value).toLowerCase()),
  )
  const autoReviewReviewIds = new Set(
    toIterableArray(options.autoReviewReviewIds)
      .filter((value) => value !== null && value !== undefined)
      .map((value) => String(value)),
  )
  const tagOptions = { autoReviewAuthors, autoReviewReviewIds }

  const normalized = (Array.isArray(reviewComments) ? reviewComments : [])
    .map((raw, index) => {
      const comment = normalizeReviewComment(raw)
      const autoReview = inlineCommentIsAutoReview(comment, tagOptions)
      return { comment, autoReview, index }
    })
    .filter((entry) => entry.comment.id !== '')

  const byId = new Map()
  for (const entry of normalized) {
    if (!byId.has(entry.comment.id)) byId.set(entry.comment.id, entry)
  }

  const rootIdFor = (entry) => {
    let current = entry
    const seen = new Set([entry.comment.id])
    while (current.comment.inReplyToId !== null) {
      const parentId = current.comment.inReplyToId
      const parent = byId.get(parentId)
      if (!parent || seen.has(parentId)) break
      seen.add(parentId)
      current = parent
    }
    return current.comment.id
  }

  const groups = new Map()
  for (const entry of normalized) {
    const rootId = rootIdFor(entry)
    if (!groups.has(rootId)) groups.set(rootId, { rootId, entries: [], order: entry.index })
    const group = groups.get(rootId)
    group.entries.push(entry)
    if (entry.comment.id === rootId) group.order = entry.index
  }

  const threads = []
  for (const group of groups.values()) {
    const rootEntry = byId.get(group.rootId) ?? group.entries[0]
    group.entries.sort((a, b) => compareEntries(
      { createdAt: a.comment.createdAt, order: a.index },
      { createdAt: b.comment.createdAt, order: b.index },
    ))
    const comments = group.entries.map(({ comment, autoReview }) => ({
      id: comment.id,
      author: comment.author,
      authorType: authorType(comment.author, prAuthor),
      body: comment.body,
      createdAt: comment.createdAt,
      url: comment.url,
      autoReview,
      isReply: comment.inReplyToId !== null,
    }))
    threads.push({
      order: rootEntry.index,
      createdAt: rootEntry.comment.createdAt,
      entry: {
        kind: 'thread',
        id: rootEntry.comment.id,
        path: rootEntry.comment.path,
        line: rootEntry.comment.line,
        originalLine: rootEntry.comment.originalLine,
        autoReview: rootEntry.autoReview,
        createdAt: rootEntry.comment.createdAt,
        url: rootEntry.comment.url,
        diffHunk: rootEntry.comment.diffHunk || '',
        comments,
      },
    })
  }
  threads.sort((a, b) => compareEntries(a, b))
  return threads.map((thread) => thread.entry)
}

const TIMELINE_KIND_ORDER = { issue: 0, review: 1, thread: 2 }

/**
 * Build the discussion timeline (ascending createdAt; ties keep the stable
 * order issue -> review -> thread) and the human-visible comment counts.
 *
 * `reviews` may be raw GraphQL/REST reviews; when `analysis` is supplied its
 * normalized/classified reviews are reused. `issueComments`/`reviewComments`
 * may be raw REST entries.
 */
export function buildTimeline({ prAuthor = null, reviews = [], issueComments = [], reviewComments = [], analysis = null } = {}) {
  const analysisResult = analysis ?? analyzeAutoReviews(reviews, { headSha: null })
  const normalizedReviews = Array.isArray(analysisResult.reviews) ? analysisResult.reviews : []
  const autoReviewAuthors = new Set(
    toIterableArray(analysisResult.autoReviewAuthors).map((value) => String(value).toLowerCase()),
  )
  const autoReviewReviewIds = new Set(
    toIterableArray(analysisResult.autoReviewReviewIds)
      .filter((value) => value !== null && value !== undefined)
      .map((value) => String(value)),
  )

  const entries = []

  const issueList = (Array.isArray(issueComments) ? issueComments : []).map((raw) => normalizeIssueComment(raw))
  issueList.forEach((comment, index) => {
    entries.push({
      kindOrder: TIMELINE_KIND_ORDER.issue,
      order: index,
      createdAt: comment.createdAt,
      entry: {
        kind: 'issue',
        id: `issue-${comment.id}`,
        author: comment.author,
        authorType: authorType(comment.author, prAuthor),
        body: comment.body,
        createdAt: comment.createdAt,
        url: comment.url,
      },
    })
  })

  const reviewList = normalizedReviews.filter((review) => {
    if (review.autoReview) return false
    if (review.body.trim() !== '') return true
    return review.state === 'APPROVED' || review.state === 'CHANGES_REQUESTED'
  })
  reviewList.forEach((review, index) => {
    entries.push({
      kindOrder: TIMELINE_KIND_ORDER.review,
      order: index,
      createdAt: review.submittedAt,
      entry: {
        kind: 'review',
        id: `review-${review.id ?? index}`,
        author: review.author,
        authorType: authorType(review.author, prAuthor),
        state: review.state,
        body: review.body,
        createdAt: review.submittedAt,
        url: review.url,
      },
    })
  })

  const threads = buildThreads(reviewComments, { prAuthor, autoReviewAuthors, autoReviewReviewIds })
  threads.forEach((thread, index) => {
    entries.push({
      kindOrder: TIMELINE_KIND_ORDER.thread,
      order: index,
      createdAt: thread.createdAt,
      entry: thread,
    })
  })

  entries.sort((a, b) => {
    const ta = timeValue(a.createdAt)
    const tb = timeValue(b.createdAt)
    if (ta !== tb) return ta - tb
    if (a.kindOrder !== b.kindOrder) return a.kindOrder - b.kindOrder
    return a.order - b.order
  })

  const inlineCount = (Array.isArray(reviewComments) ? reviewComments : []).length
  return {
    timeline: entries.map((item) => item.entry),
    threads,
    counts: {
      issueComments: issueList.length,
      humanReviews: reviewList.length,
      threads: threads.length,
      inlineComments: inlineCount,
    },
  }
}

/* --------------------------------------------------------------------------
 * Ordering, grouping and summary
 * ------------------------------------------------------------------------ */

const STATUS_ORDER = { ready: 0, draft: 1, merged: 2, closed: 3 }

/**
 * Item order inside a group: ready, draft, merged, closed; then updatedAt
 * descending; then number descending.
 */
export function sortPullRequests(pullRequests = []) {
  const list = Array.isArray(pullRequests) ? pullRequests.filter(isRecord) : []
  return [...list].sort((a, b) => {
    const sa = STATUS_ORDER[a.status] ?? 9
    const sb = STATUS_ORDER[b.status] ?? 9
    if (sa !== sb) return sa - sb
    const ua = timeValue(a.updatedAt)
    const ub = timeValue(b.updatedAt)
    if (ua !== ub) return ub - ua
    const na = Number(a.number ?? 0)
    const nb = Number(b.number ?? 0)
    if (na !== nb) return nb - na
    return 0
  })
}

/**
 * Group list items by repository. Group order: openCount desc, latest
 * updatedAt desc, repo name asc. `count` is the total and `openCount` counts
 * items whose GitHub state is still open.
 */
export function groupPullRequests(pullRequests = []) {
  const items = Array.isArray(pullRequests) ? pullRequests.filter(isRecord) : []
  const buckets = new Map()
  for (const item of items) {
    const repo = typeof item.repo === 'string' ? item.repo : ''
    if (!buckets.has(repo)) buckets.set(repo, [])
    buckets.get(repo).push(item)
  }
  const groups = []
  for (const [repo, bucket] of buckets.entries()) {
    const sorted = sortPullRequests(bucket)
    const openCount = sorted.filter((item) => item.state === 'open' || item.status === 'ready' || item.status === 'draft').length
    let latestUpdatedAt = null
    let latestMs = -Infinity
    for (const item of sorted) {
      const ms = timeValue(item.updatedAt)
      if (ms > latestMs) {
        latestMs = ms
        latestUpdatedAt = toIsoOrNull(item.updatedAt)
      }
    }
    groups.push({
      repo,
      count: sorted.length,
      openCount,
      updatedAt: latestUpdatedAt,
      pullRequests: sorted,
    })
  }
  groups.sort((a, b) => {
    if (a.openCount !== b.openCount) return b.openCount - a.openCount
    const ua = timeValue(a.updatedAt)
    const ub = timeValue(b.updatedAt)
    if (ua !== ub) return ub - ua
    if (a.repo < b.repo) return -1
    if (a.repo > b.repo) return 1
    return 0
  })
  return groups
}

/**
 * Summary counts for the list header. blocking/gate/ciFailed/ciPending count
 * open PRs only; open = state open (ready + draft).
 */
export function summarizePullRequests(pullRequests = []) {
  const items = Array.isArray(pullRequests) ? pullRequests.filter(isRecord) : []
  const summary = {
    total: 0,
    open: 0,
    ready: 0,
    draft: 0,
    merged: 0,
    closed: 0,
    blocking: 0,
    gate: 0,
    ciFailed: 0,
    ciPending: 0,
  }
  for (const item of items) {
    summary.total += 1
    if (item.status === 'ready') summary.ready += 1
    else if (item.status === 'draft') summary.draft += 1
    else if (item.status === 'merged') summary.merged += 1
    else if (item.status === 'closed') summary.closed += 1
    const isOpen = item.state === 'open' || item.status === 'ready' || item.status === 'draft'
    if (!isOpen) continue
    summary.open += 1
    if (item.autoReview?.blocking === true) summary.blocking += 1
    if (item.autoReview?.gate === true) summary.gate += 1
    if (item.ci?.state === 'fail') summary.ciFailed += 1
    if (item.ci?.state === 'pending') summary.ciPending += 1
  }
  return summary
}

/* --------------------------------------------------------------------------
 * GitHub API requests
 * ------------------------------------------------------------------------ */

const LIST_QUERY = `
query PullRequestList($query: String!, $first: Int!, $after: String) {
  search(query: $query, type: ISSUE, first: $first, after: $after) {
    issueCount
    pageInfo { hasNextPage endCursor }
    nodes {
      __typename
      ... on PullRequest {
        id
        number
        title
        url
        state
        isDraft
        merged
        createdAt
        updatedAt
        mergedAt
        baseRefName
        headRefName
        headRefOid
        author { login }
        repository { nameWithOwner }
        commits(last: 1) {
          nodes {
            commit {
              statusCheckRollup {
                contexts(first: ${LIST_CONTEXTS_LIMIT}) {
                  totalCount
                  nodes {
                    __typename
                    ... on CheckRun { name status conclusion }
                    ... on StatusContext { context state }
                  }
                }
              }
            }
          }
        }
        reviews(last: ${LIST_REVIEWS_LIMIT}) {
          nodes {
            author { login }
            state
            body
            submittedAt
            url
          }
        }
      }
    }
  }
}`

function extractResponseMessage(data, text) {
  if (isRecord(data)) {
    if (typeof data.message === 'string' && data.message.trim() !== '') return data.message
    if (Array.isArray(data.errors) && data.errors.length > 0) {
      const first = data.errors[0]
      if (isRecord(first) && typeof first.message === 'string' && first.message.trim() !== '') return first.message
      if (typeof first === 'string' && first.trim() !== '') return first
    }
  }
  const raw = String(text ?? '').trim()
  return raw === '' ? '' : raw.slice(0, 500)
}

function validateDetailArgs(repo, number) {
  if (typeof repo !== 'string') {
    throw badRequest('repo must be a string in "owner/name" form')
  }
  const repoFull = repo.trim()
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repoFull)) {
    throw badRequest('repo must match "owner/name"')
  }
  const segments = repoFull.split('/')
  if (segments.some((segment) => segment === '.' || segment === '..')) {
    throw badRequest('repo must match "owner/name"')
  }
  let parsedNumber = null
  if (typeof number === 'number') {
    if (Number.isInteger(number) && number > 0 && number <= Number.MAX_SAFE_INTEGER) parsedNumber = number
  } else if (typeof number === 'string' && /^\d+$/.test(number.trim())) {
    const parsed = Number(number.trim())
    if (Number.isSafeInteger(parsed) && parsed > 0) parsedNumber = parsed
  }
  if (parsedNumber === null) {
    throw badRequest('number must be a positive integer')
  }
  return {
    repoFull,
    repoOwner: segments[0],
    repoName: segments[1],
    number: parsedNumber,
  }
}

/* --------------------------------------------------------------------------
 * On-disk snapshot helpers.
 *
 * The snapshot is a local cache for instant page opens. It contains only the
 * sanitized PR list/detail payloads (never the token), is written atomically
 * with mode 0600, and may be deleted at any time. A corrupt or older file is
 * ignored and replaced by the next successful fetch.
 * ------------------------------------------------------------------------ */

function cloneJsonValue(value) {
  return JSON.parse(JSON.stringify(value))
}

function resolveSnapshotFile(snapshotFile, home, env) {
  if (typeof snapshotFile === 'string' && snapshotFile.trim() !== '') {
    const trimmed = snapshotFile.trim()
    return path.isAbsolute(trimmed) ? trimmed : path.resolve(home, trimmed)
  }
  const cacheHome = env && typeof env.XDG_CACHE_HOME === 'string' && env.XDG_CACHE_HOME.trim() !== ''
    ? env.XDG_CACHE_HOME.trim()
    : path.join(home, '.cache')
  return path.join(cacheHome, 'dsh-github-prs', 'snapshot.json')
}

function emptySnapshot(login = '') {
  return {
    version: SNAPSHOT_VERSION,
    savedAt: null,
    login: typeof login === 'string' ? login : '',
    list: null,
    details: {},
  }
}

function normalizeSnapshotFile(parsed) {
  if (!isRecord(parsed) || parsed.version !== SNAPSHOT_VERSION) return null
  const list = isRecord(parsed.list)
    && Array.isArray(parsed.list.groups)
    && Array.isArray(parsed.list.pullRequests)
    ? parsed.list
    : null
  const details = {}
  if (isRecord(parsed.details)) {
    for (const [key, entry] of Object.entries(parsed.details)) {
      if (isRecord(entry) && isRecord(entry.payload) && isRecord(entry.payload.pullRequest)) {
        details[key] = {
          savedAt: typeof entry.savedAt === 'string' ? entry.savedAt : '',
          payload: entry.payload,
        }
      }
    }
  }
  return {
    version: SNAPSHOT_VERSION,
    savedAt: typeof parsed.savedAt === 'string' ? parsed.savedAt : null,
    login: typeof parsed.login === 'string' ? parsed.login : '',
    list,
    details,
  }
}

/**
 * GitHubManager owns token resolution, caching/coalescing, pagination and
 * error mapping for the read-only GitHub API.
 *
 * Options (all optional):
 *   config        raw or resolved config (validated through resolveConfig)
 *   fetchImpl     fetch-compatible function (defaults to globalThis.fetch)
 *   token         explicit token, bypassing discovery
 *   env, home, readFile, now   injected discovery/clock hooks
 *   requestTimeoutMs  override for tests (config value is used otherwise)
 *   apiBase       override the API base URL (defaults to api.github.com)
 */
export class GitHubManager {
  constructor(options = {}) {
    const opts = isRecord(options) ? options : {}
    this.config = resolveConfig(opts.config ?? {})
    this.fetchImpl = opts.fetchImpl ?? globalThis.fetch
    this.tokenOverride = typeof opts.token === 'string' && opts.token.trim() !== '' ? opts.token.trim() : null
    this.env = opts.env ?? process.env
    this.home = opts.home
    this.readFile = opts.readFile
    this.now = opts.now ?? (() => new Date())
    this.requestTimeoutMs = isFiniteNumber(opts.requestTimeoutMs) && opts.requestTimeoutMs > 0
      ? opts.requestTimeoutMs
      : this.config.requestTimeoutMs
    this.apiBase = String(opts.apiBase ?? API_BASE).replace(/\/+$/, '')

    this._tokenPromise = undefined
    this._listCache = null
    this._listInFlight = null
    this._detailCache = new Map()
    this._detailInFlight = new Map()
    this.snapshotEnabled = opts.snapshot !== false
    this.snapshotFile = resolveSnapshotFile(
      this.config.snapshotFile,
      this.home ?? os.homedir(),
      this.env,
    )
    this._snapshot = null
    this._snapshotLoad = null
    this._snapshotWriteChain = Promise.resolve()
    this.lastSnapshotError = null
  }

  _nowMs() {
    const value = typeof this.now === 'function' ? this.now() : this.now
    if (value instanceof Date) return value.getTime()
    if (typeof value === 'number' && Number.isFinite(value)) return value
    const parsed = Date.parse(String(value ?? ''))
    return Number.isFinite(parsed) ? parsed : Date.now()
  }

  async _resolveToken() {
    if (this.tokenOverride) return this.tokenOverride
    if (!this._tokenPromise) {
      this._tokenPromise = discoverToken({
        env: this.env,
        home: this.home,
        readFile: this.readFile,
      }).catch((error) => {
        // Allow a retry if credentials appear later.
        this._tokenPromise = undefined
        throw error
      })
    }
    return this._tokenPromise
  }

  _requestHeaders(token, extra = {}) {
    return {
      authorization: `Bearer ${token}`,
      accept: 'application/vnd.github+json',
      'user-agent': USER_AGENT,
      'x-github-api-version': '2022-11-28',
      ...extra,
    }
  }

  _rateLimitResetAt(headers, nowMs) {
    const reset = headerValue(headers, 'x-ratelimit-reset')
    if (reset !== null && /^\d+$/.test(String(reset).trim())) {
      const ms = Number(reset) * 1000
      if (Number.isFinite(ms) && ms > 0) return new Date(ms).toISOString()
    }
    const retryAfter = headerValue(headers, 'retry-after')
    if (retryAfter !== null && /^\d+$/.test(String(retryAfter).trim())) {
      const ms = nowMs + Number(retryAfter) * 1000
      if (Number.isFinite(ms)) return new Date(ms).toISOString()
    }
    return null
  }

  _rateLimitError(headers, nowMs) {
    const resetAt = this._rateLimitResetAt(headers, nowMs)
    return rateLimited(
      resetAt
        ? `GitHub rate limit exhausted; resets at ${resetAt}`
        : 'GitHub rate limit exhausted; try again later',
    )
  }

  _isRateLimitResponse(headers, message) {
    const remaining = headerValue(headers, 'x-ratelimit-remaining')
    if (remaining !== null && String(remaining).trim() === '0') return true
    const retryAfter = headerValue(headers, 'retry-after')
    if (retryAfter !== null && String(retryAfter).trim() !== '') return true
    return /rate limit|secondary rate|abuse detection|too many requests/i.test(String(message ?? ''))
  }

  _httpError(status, { headers = null, message = '', notFoundMessage, token, nowMs }) {
    const safeMessage = redactSecret(oneLine(message, 160), token)
    if (status === 429 || (status === 403 && this._isRateLimitResponse(headers, message))) {
      return this._rateLimitError(headers, nowMs)
    }
    if (status === 401) return unauthorized()
    if (status === 403) {
      return forbidden(safeMessage ? `GitHub denied access: ${safeMessage}` : 'GitHub denied access (HTTP 403)')
    }
    if (status === 404 || status === 410) {
      return notFound(notFoundMessage || 'GitHub resource was not found or is not visible to the token')
    }
    if (status === 400 || status === 422) {
      return badRequest(
        safeMessage ? `GitHub rejected the request: ${safeMessage}` : `GitHub rejected the request (HTTP ${status})`,
      )
    }
    if (status >= 500) {
      return unreachable(`GitHub API is temporarily unavailable (HTTP ${status})`)
    }
    return forbidden(safeMessage ? `GitHub denied access: ${safeMessage}` : `GitHub denied access (HTTP ${status})`)
  }

  /**
   * One HTTP request with timeout + error mapping. Returns
   * `{ status, headers, data, text, parseFailed }` for successful responses;
   * throws GitHubError for HTTP/network failures.
   */
  async _requestJson(url, options = {}) {
    const {
      token,
      method = 'GET',
      body,
      headers: extraHeaders,
      timeoutMs = this.requestTimeoutMs,
      notFoundMessage,
    } = options
    if (typeof this.fetchImpl !== 'function') {
      throw unreachable('No fetch implementation is available in this runtime')
    }
    const controller = new AbortController()
    let timer
    const timeoutError = unreachable(`GitHub request timed out after ${timeoutMs}ms`)
    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => {
        try {
          controller.abort()
        } catch { /* ignore */ }
        reject(timeoutError)
      }, timeoutMs)
    })
    const headerBag = {}
    if (body !== undefined) headerBag['content-type'] = 'application/json'
    if (isRecord(extraHeaders)) Object.assign(headerBag, extraHeaders)
    const init = {
      method,
      headers: this._requestHeaders(token, headerBag),
      signal: controller.signal,
    }
    if (body !== undefined) init.body = typeof body === 'string' ? body : JSON.stringify(body)

    let response
    try {
      response = await Promise.race([Promise.resolve(this.fetchImpl(url, init)), timeoutPromise])
    } catch (error) {
      if (error instanceof GitHubError) throw error
      const name = error && error.name ? String(error.name) : ''
      if (name === 'AbortError' || name === 'TimeoutError' || controller.signal.aborted) throw timeoutError
      const raw = error && typeof error.message === 'string' ? error.message : String(error)
      throw unreachable(`GitHub request failed: ${redactSecret(oneLine(raw, 200), token)}`)
    } finally {
      clearTimeout(timer)
    }

    const status = Number(response?.status)
    const httpStatus = Number.isFinite(status) && status > 0 ? status : 200
    const headers = response?.headers ?? null
    let text = ''
    let parsedViaJson = false
    let data = null
    let parseFailed = false
    try {
      if (typeof response?.text === 'function') {
        text = await response.text()
      } else if (typeof response?.json === 'function') {
        data = await response.json()
        parsedViaJson = true
        text = JSON.stringify(data ?? null)
      }
    } catch (error) {
      const raw = error && typeof error.message === 'string' ? error.message : String(error)
      throw unreachable(`GitHub returned an unreadable response: ${redactSecret(oneLine(raw, 120), token)}`)
    }
    if (!parsedViaJson && typeof text === 'string' && text.trim() !== '') {
      try {
        data = JSON.parse(text)
      } catch {
        parseFailed = true
      }
    }
    if (httpStatus < 200 || httpStatus >= 300) {
      const message = extractResponseMessage(data, text)
      throw this._httpError(httpStatus, {
        headers,
        message,
        notFoundMessage,
        token,
        nowMs: this._nowMs(),
      })
    }
    return { status: httpStatus, headers, data, text, parseFailed }
  }

  /** Run a GraphQL query, mapping protocol errors per CONTRACT.md. */
  async _requestGraphQL(token, query, variables) {
    const nowMs = this._nowMs()
    const response = await this._requestJson(`${this.apiBase}/graphql`, {
      token,
      method: 'POST',
      body: { query, variables },
      notFoundMessage: 'GitHub GraphQL endpoint was not found',
    })
    if (response.parseFailed || !isRecord(response.data)) {
      throw graphqlError('GitHub GraphQL returned an unreadable response')
    }
    const errors = Array.isArray(response.data.errors) ? response.data.errors : []
    const firstMessage = errors.length > 0 && isRecord(errors[0]) && typeof errors[0].message === 'string'
      ? errors[0].message
      : ''
    if (errors.length > 0) {
      const rateLimitError = errors.some((error) => /rate.?limit|RATE_LIMITED|abuse detection/i.test(
        `${isRecord(error) ? error.type ?? '' : ''} ${isRecord(error) ? error.message ?? '' : String(error ?? '')}`,
      ))
      const remaining = headerValue(response.headers, 'x-ratelimit-remaining')
      if (rateLimitError || (remaining !== null && String(remaining).trim() === '0')) {
        throw this._rateLimitError(response.headers, nowMs)
      }
      const usable = isRecord(response.data.data) && Object.keys(response.data.data).length > 0
      if (!usable) {
        throw graphqlError(
          firstMessage
            ? `GitHub GraphQL error: ${redactSecret(oneLine(firstMessage, 200), token)}`
            : 'GitHub GraphQL returned errors without usable data',
        )
      }
    }
    return { data: response.data.data, errors }
  }

  async _fetchCheckRuns(token, repoPath, sha) {
    const all = []
    let totalCount = null
    let truncated = false
    for (let page = 1; page <= DETAIL_MAX_PAGES; page += 1) {
      const url = `${this.apiBase}/repos/${repoPath}/commits/${encodeURIComponent(sha)}/check-runs?per_page=100&page=${page}`
      const response = await this._requestJson(url, {
        token,
        notFoundMessage: 'The pull request head commit was not found or is not visible to the token',
      })
      const data = response.data
      const runs = Array.isArray(data?.check_runs) ? data.check_runs : []
      if (totalCount === null && isRecord(data) && Number.isFinite(Number(data.total_count))) {
        totalCount = Number(data.total_count)
      }
      all.push(...runs)
      if (totalCount !== null) {
        if (all.length >= totalCount) break
      } else {
        const link = headerValue(response.headers, 'link')
        const hasNext = link !== null ? /rel="next"/i.test(String(link)) : runs.length >= PAGE_SIZE
        if (!hasNext) break
      }
      if (page === DETAIL_MAX_PAGES) truncated = true
    }
    if (totalCount !== null && all.length < totalCount) truncated = true
    return {
      checks: all.map((raw) => normalizeCheckRun(raw)).filter(Boolean),
      truncated,
    }
  }

  async _fetchCommitStatuses(token, repoPath, sha) {
    const url = `${this.apiBase}/repos/${repoPath}/commits/${encodeURIComponent(sha)}/status`
    const response = await this._requestJson(url, {
      token,
      notFoundMessage: 'The pull request head commit was not found or is not visible to the token',
    })
    const statuses = Array.isArray(response.data?.statuses) ? response.data.statuses : []
    return {
      checks: statuses.map((raw) => normalizeStatusContext(raw)).filter(Boolean),
      truncated: false,
    }
  }

  /** Paginate a REST list endpoint up to 500 items (5 x 100), flagging truncation. */
  async _fetchPaged(token, firstUrl, label, repoFull, number) {
    const items = []
    let truncated = false
    const separator = firstUrl.includes('?') ? '&' : '?'
    for (let page = 1; page <= DETAIL_MAX_PAGES; page += 1) {
      const response = await this._requestJson(`${firstUrl}${separator}page=${page}`, {
        token,
        notFoundMessage: `${label} for ${repoFull}#${number} were not found or are not visible to the token`,
      })
      const batch = Array.isArray(response.data) ? response.data : []
      items.push(...batch)
      const link = headerValue(response.headers, 'link')
      const hasNext = link !== null ? /rel="next"/i.test(String(link)) : batch.length >= PAGE_SIZE
      if (!hasNext) break
      if (page === DETAIL_MAX_PAGES) truncated = true
    }
    return { items, truncated }
  }

  async _fetchList() {
    const token = await this._resolveToken()
    const startedAt = this._nowMs()
    const warnings = []

    const viewerResponse = await this._requestJson(`${this.apiBase}/user`, {
      token,
      notFoundMessage: 'GitHub user endpoint was not found',
    })
    const viewer = typeof viewerResponse.data?.login === 'string' ? viewerResponse.data.login : ''
    if (!viewer) {
      throw graphqlError('GitHub /user response did not include a login')
    }
    const login = this.config.login || viewer
    const maxPullRequests = this.config.maxPullRequests

    const collected = []
    let rawCount = 0
    let after = null
    let pageCount = 0
    let partialErrorNoted = false
    let searchTotal = null
    while (rawCount < maxPullRequests) {
      const first = Math.min(PAGE_SIZE, maxPullRequests - rawCount)
      const result = await this._requestGraphQL(token, LIST_QUERY, {
        query: `is:pr author:${login} sort:updated-desc`,
        first,
        after,
      })
      if (result.errors.length > 0 && !partialErrorNoted) {
        partialErrorNoted = true
        const firstError = result.errors[0]
        const message = isRecord(firstError) && typeof firstError.message === 'string'
          ? firstError.message
          : String(firstError ?? '')
        const suffix = result.errors.length > 1 ? ` (+${result.errors.length - 1} more)` : ''
        warnings.push(`GitHub GraphQL reported partial errors: ${redactSecret(oneLine(message, 140), token)}${suffix}`)
      }
      const search = result.data?.search
      if (!isRecord(search)) {
        if (result.errors.length > 0) {
          const firstError = result.errors[0]
          const message = isRecord(firstError) && typeof firstError.message === 'string' ? firstError.message : ''
          throw graphqlError(
            message
              ? `GitHub GraphQL error: ${redactSecret(oneLine(message, 200), token)}`
              : 'GitHub GraphQL returned errors without usable data',
          )
        }
        throw graphqlError('GitHub GraphQL returned no search results')
      }
      const nodes = Array.isArray(search.nodes) ? search.nodes : []
      const reportedTotal = Number(search.issueCount)
      if (Number.isFinite(reportedTotal)) {
        searchTotal = searchTotal === null ? reportedTotal : Math.max(searchTotal, reportedTotal)
      }
      rawCount += nodes.length
      for (const node of nodes) {
        if (!isRecord(node)) continue
        if (node.__typename !== undefined && node.__typename !== 'PullRequest') continue
        collected.push(node)
      }
      pageCount += 1
      const pageInfo = isRecord(search.pageInfo) ? search.pageInfo : {}
      if (!pageInfo.hasNextPage) break
      if (!pageInfo.endCursor || pageCount >= MAX_SEARCH_PAGES) {
        warnings.push('GitHub search pagination ended early; the pull request list may be incomplete.')
        break
      }
      after = pageInfo.endCursor
    }

    let truncatedContexts = 0
    let truncatedReviewWindows = 0
    const items = []
    for (const node of collected.slice(0, maxPullRequests)) {
      const core = normalizePullRequest(node)
      const contexts = node.commits?.nodes?.[0]?.commit?.statusCheckRollup?.contexts ?? null
      const contextNodes = Array.isArray(contexts?.nodes) ? contexts.nodes : []
      const checks = contextNodes.map((raw) => toListCheck(normalizeCheck(raw))).filter(Boolean)
      const aggregate = aggregateChecks(checks)
      const totalCount = Number(contexts?.totalCount)
      if (Number.isFinite(totalCount) && totalCount > contextNodes.length) truncatedContexts += 1
      const reviewsRaw = Array.isArray(node.reviews?.nodes) ? node.reviews.nodes : []
      const reportedReviews = Number(node.reviews?.totalCount)
      if (Number.isFinite(reportedReviews) && reportedReviews > reviewsRaw.length) truncatedReviewWindows += 1
      const analysis = analyzeAutoReviews(reviewsRaw, { headSha: core.headSha })
      items.push({
        ...core,
        ci: aggregate,
        autoReview: toListAutoReview(analysis.latest),
      })
    }
    if (truncatedContexts > 0) {
      warnings.push(
        `CI counts are incomplete for ${truncatedContexts} pull request(s): more status checks exist than were fetched.`,
      )
    }
    if (truncatedReviewWindows > 0) {
      warnings.push(
        `Auto-review summaries are incomplete for ${truncatedReviewWindows} pull request(s): more than ${LIST_REVIEWS_LIMIT} reviews exist; open the PR for all rounds.`,
      )
    }
    if (searchTotal !== null && searchTotal > items.length) {
      warnings.push(
        `Showing ${items.length} of ${searchTotal} pull requests; raise maxPullRequests to see more.`,
      )
    }

    const summary = summarizePullRequests(items)
    const groups = groupPullRequests(items)
    const pullRequests = groups.flatMap((group) => group.pullRequests)
    return {
      login,
      viewer,
      generatedAt: new Date(startedAt).toISOString(),
      refreshMs: this.config.refreshMs,
      summary,
      groups,
      pullRequests,
      warnings,
    }
  }

  async _fetchDetail(repoFull, number) {
    const token = await this._resolveToken()
    const startedAt = this._nowMs()
    const warnings = []
    const repoPath = repoFull.split('/').map((segment) => encodeURIComponent(segment)).join('/')

    const prResponse = await this._requestJson(
      `${this.apiBase}/repos/${repoPath}/pulls/${number}`,
      {
        token,
        notFoundMessage: `PR ${repoFull}#${number} was not found or is not visible to the token`,
      },
    )
    const pr = prResponse.data
    if (!isRecord(pr)) {
      throw graphqlError(`GitHub returned an unexpected response for PR ${repoFull}#${number}`)
    }
    const core = normalizePullRequest(pr)
    const headSha = core.headSha

    if (headSha === '') {
      warnings.push(`Head commit for ${repoFull}#${number} is not available; CI status is unknown.`)
    }

    const checkRunsPromise = headSha !== ''
      ? this._fetchCheckRuns(token, repoPath, headSha)
      : Promise.resolve({ checks: [], truncated: false })
    const statusPromise = headSha !== ''
      ? this._fetchCommitStatuses(token, repoPath, headSha)
      : Promise.resolve({ checks: [], truncated: false })
    const reviewsPromise = this._fetchPaged(
      token,
      `${this.apiBase}/repos/${repoPath}/pulls/${number}/reviews?per_page=100`,
      'Reviews',
      repoFull,
      number,
    )
    const reviewCommentsPromise = this._fetchPaged(
      token,
      `${this.apiBase}/repos/${repoPath}/pulls/${number}/comments?per_page=100`,
      'Review comments',
      repoFull,
      number,
    )
    const issueCommentsPromise = this._fetchPaged(
      token,
      `${this.apiBase}/repos/${repoPath}/issues/${number}/comments?per_page=100`,
      'Issue comments',
      repoFull,
      number,
    )
    const [checkRunResult, statusResult, reviewsResult, reviewCommentsResult, issueCommentsResult] = await Promise.all([
      checkRunsPromise,
      statusPromise,
      reviewsPromise,
      reviewCommentsPromise,
      issueCommentsPromise,
    ])

    if (reviewsResult.truncated) {
      warnings.push(`Reviews for ${repoFull}#${number} exceed 500; only the first 500 were shown.`)
    }
    if (reviewCommentsResult.truncated) {
      warnings.push(`Review comments for ${repoFull}#${number} exceed 500; only the first 500 were shown.`)
    }
    if (issueCommentsResult.truncated) {
      warnings.push(`Issue comments for ${repoFull}#${number} exceed 500; only the first 500 were shown.`)
    }
    if (checkRunResult.truncated) {
      warnings.push(`Check runs for ${repoFull}#${number} exceed 500; only the first 500 were shown.`)
    }

    const checks = [...checkRunResult.checks, ...statusResult.checks]
    const ci = aggregateChecks(checks)
    const analysis = analyzeAutoReviews(reviewsResult.items, { headSha })
    const autoReview = toDetailAutoReview(analysis)
    const discussion = buildTimeline({
      prAuthor: core.author,
      reviews: reviewsResult.items,
      issueComments: issueCommentsResult.items,
      reviewComments: reviewCommentsResult.items,
      analysis,
    })
    const counts = {
      issueComments: discussion.counts.issueComments,
      humanReviews: discussion.counts.humanReviews,
      threads: discussion.counts.threads,
      inlineComments: discussion.counts.inlineComments,
      autoReviewRounds: analysis.rounds.length,
      autoReviewBlocking: analysis.latest ? analysis.latest.blockingCount : 0,
    }
    counts.total = counts.issueComments + counts.humanReviews + counts.inlineComments

    const pullRequest = {
      ...core,
      ci,
      autoReview: toListAutoReview(analysis.latest),
      body: typeof pr.body === 'string' ? pr.body : pr.body === null || pr.body === undefined ? '' : String(pr.body),
      additions: toInt(pr.additions, 0),
      deletions: toInt(pr.deletions, 0),
      changedFiles: toInt(pr.changed_files ?? pr.changedFiles, 0),
      mergeable: typeof pr.mergeable === 'boolean' ? pr.mergeable : null,
      mergeableState: typeof pr.mergeable_state === 'string'
        ? pr.mergeable_state
        : typeof pr.mergeableState === 'string'
          ? pr.mergeableState
          : null,
      labels: normalizeLabels(pr.labels),
    }

    return {
      generatedAt: new Date(startedAt).toISOString(),
      pullRequest,
      ci,
      autoReview,
      timeline: discussion.timeline,
      counts,
      warnings,
    }
  }

  /* ------------------------------------------------------------------------
   * Snapshot cache
   * ---------------------------------------------------------------------- */

  async _ensureSnapshot() {
    if (!this.snapshotEnabled) return emptySnapshot(this.config.login)
    if (this._snapshot) return this._snapshot
    if (!this._snapshotLoad) {
      this._snapshotLoad = (async () => {
        let loaded = null
        try {
          const raw = await fs.promises.readFile(this.snapshotFile, 'utf8')
          loaded = normalizeSnapshotFile(JSON.parse(raw))
        } catch (error) {
          if (!error || error.code !== 'ENOENT') {
            if (!(error instanceof SyntaxError)) this.lastSnapshotError = error
          }
        }
        this._snapshot = loaded || emptySnapshot(this.config.login)
        return this._snapshot
      })()
    }
    return this._snapshotLoad
  }

  _snapshotMatchesLogin(snapshot) {
    if (!snapshot) return false
    const wanted = this.config.login.toLowerCase()
    if (wanted === '') return true
    return snapshot.login.toLowerCase() === wanted
  }

  _prepareSnapshotForWrite(snapshot) {
    const wanted = this.config.login
    if (wanted !== '' && snapshot.login !== '' && snapshot.login.toLowerCase() !== wanted.toLowerCase()) {
      // The tracked account changed; never mix snapshots across accounts.
      snapshot.list = null
      snapshot.details = {}
      snapshot.savedAt = null
    }
    if (wanted !== '') snapshot.login = wanted
    return snapshot
  }

  async _queueSnapshotWrite() {
    if (!this.snapshotEnabled) return
    const write = async () => {
      const data = JSON.stringify(this._snapshot ?? emptySnapshot(this.config.login))
      const directory = path.dirname(this.snapshotFile)
      const temp = `${this.snapshotFile}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`
      try {
        await fs.promises.mkdir(directory, { recursive: true, mode: 0o700 })
        await fs.promises.writeFile(temp, data, { mode: 0o600 })
        await fs.promises.rename(temp, this.snapshotFile)
      } catch (error) {
        this.lastSnapshotError = error
        try { await fs.promises.rm(temp, { force: true }) } catch (ignored) { /* best effort */ }
      }
    }
    const next = this._snapshotWriteChain.then(write, write)
    this._snapshotWriteChain = next
    await next
  }

  async _saveListSnapshot(payload) {
    if (!this.snapshotEnabled) return
    try {
      const wanted = this.config.login
      const payloadLogin = typeof payload?.login === 'string' ? payload.login : ''
      if (wanted !== '' && payloadLogin !== '' && payloadLogin.toLowerCase() !== wanted.toLowerCase()) return
      const snapshot = await this._ensureSnapshot()
      if (wanted === '' && payloadLogin !== '' && snapshot.login !== ''
          && snapshot.login.toLowerCase() !== payloadLogin.toLowerCase()) {
        snapshot.list = null
        snapshot.details = {}
        snapshot.savedAt = null
      }
      this._prepareSnapshotForWrite(snapshot)
      if (payloadLogin !== '') snapshot.login = payloadLogin
      snapshot.list = cloneJsonValue(payload)
      snapshot.savedAt = new Date(this._nowMs()).toISOString()
      await this._queueSnapshotWrite()
    } catch (error) {
      this.lastSnapshotError = error
    }
  }

  async _saveDetailSnapshot(key, payload) {
    if (!this.snapshotEnabled) return
    try {
      const snapshot = this._prepareSnapshotForWrite(await this._ensureSnapshot())
      if (snapshot.login === '') {
        const author = payload?.pullRequest?.author
        if (typeof author === 'string' && author !== '') snapshot.login = author
      }
      delete snapshot.details[key]
      snapshot.details[key] = {
        savedAt: new Date(this._nowMs()).toISOString(),
        payload: cloneJsonValue(payload),
      }
      const ordered = Object.entries(snapshot.details)
        .sort((a, b) => String(a[1].savedAt).localeCompare(String(b[1].savedAt)))
      while (ordered.length > SNAPSHOT_MAX_DETAILS) {
        const [oldestKey] = ordered.shift()
        delete snapshot.details[oldestKey]
      }
      snapshot.savedAt = new Date(this._nowMs()).toISOString()
      await this._queueSnapshotWrite()
    } catch (error) {
      this.lastSnapshotError = error
    }
  }

  /**
   * Latest successfully fetched list payload from the local snapshot file, or
   * null when no usable snapshot exists. Never touches the network.
   */
  async listSnapshot() {
    if (!this.snapshotEnabled) return null
    const snapshot = await this._ensureSnapshot()
    if (!this._snapshotMatchesLogin(snapshot) || !snapshot.list) return null
    return {
      payload: cloneJsonValue(snapshot.list),
      savedAt: snapshot.list.generatedAt || snapshot.savedAt || null,
    }
  }

  /**
   * Cached detail payload for one PR from the local snapshot file, or null.
   * Validates `repo`/`number` exactly like `detail()`.
   */
  async detailSnapshot(options = {}) {
    if (!this.snapshotEnabled) return null
    const { repoFull, number } = validateDetailArgs(options?.repo, options?.number)
    const snapshot = await this._ensureSnapshot()
    if (!this._snapshotMatchesLogin(snapshot)) return null
    const entry = snapshot.details[`${repoFull.toLowerCase()}#${number}`]
    if (!entry || !isRecord(entry.payload)) return null
    return {
      payload: cloneJsonValue(entry.payload),
      savedAt: entry.savedAt || snapshot.savedAt || null,
    }
  }

  /** Flush pending snapshot writes (best effort, never rejects). */
  async dispose() {
    if (!this.snapshotEnabled) return
    try { await this._snapshotWriteChain } catch (error) { /* writes never reject */ }
  }

  /**
   * Cached, coalesced list payload. `force` bypasses the TTL cache. Concurrent
   * calls share one in-flight fetch. Successful payloads update the snapshot.
   */
  async list(options = {}) {
    const force = isTruthyFlag(options?.force)
    const ttl = this.config.cacheTtlMs
    if (!force && ttl > 0 && this._listCache) {
      const age = this._nowMs() - this._listCache.storedAt
      if (age >= 0 && age < ttl) return cloneJson(this._listCache.payload)
    }
    if (this._listInFlight) return cloneJson(await this._listInFlight)
    const promise = this._fetchList().then(async (payload) => {
      this._listCache = { storedAt: this._nowMs(), payload }
      await this._saveListSnapshot(payload)
      return payload
    })
    this._listInFlight = promise
    const clear = () => {
      if (this._listInFlight === promise) this._listInFlight = null
    }
    promise.then(clear, clear)
    return cloneJson(await promise)
  }

  /**
   * Cached, coalesced PR detail payload. Validates `repo` and `number` before
   * touching the cache or the network.
   */
  async detail(options = {}) {
    const { repoFull, number } = validateDetailArgs(options?.repo, options?.number)
    const force = isTruthyFlag(options?.force)
    const key = `${repoFull.toLowerCase()}#${number}`
    const ttl = this.config.cacheTtlMs
    if (!force && ttl > 0) {
      const cached = this._detailCache.get(key)
      if (cached) {
        const age = this._nowMs() - cached.storedAt
        if (age >= 0 && age < ttl) return cloneJson(cached.payload)
      }
    }
    const inFlight = this._detailInFlight.get(key)
    if (inFlight) return cloneJson(await inFlight)
    const promise = this._fetchDetail(repoFull, number).then(async (payload) => {
      this._detailCache.set(key, { storedAt: this._nowMs(), payload })
      if (this._detailCache.size > MAX_DETAIL_CACHE_ENTRIES) {
        const oldest = this._detailCache.keys().next()
        if (!oldest.done && oldest.value !== key) this._detailCache.delete(oldest.value)
      }
      await this._saveDetailSnapshot(key, payload)
      return payload
    })
    this._detailInFlight.set(key, promise)
    const clear = () => {
      if (this._detailInFlight.get(key) === promise) this._detailInFlight.delete(key)
    }
    promise.then(clear, clear)
    return cloneJson(await promise)
  }
}
