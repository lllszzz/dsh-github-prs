#!/usr/bin/env node
// Offline unit + fake-fetch tests for lib/github.js.
//
// No test here contacts GitHub or reads real credentials: every network call
// goes through an injected fake fetch, and token discovery is exercised with
// injected env/home/readFile hooks. Run with:
//
//   node --test dsh-plugins/github-prs/tests/github.test.mjs

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  API_BASE,
  CONFIG_DEFAULTS,
  EMPTY_AUTO_REVIEW,
  GitHubError,
  GitHubManager,
  aggregateChecks,
  analyzeAutoReviews,
  authorType,
  buildThreads,
  buildTimeline,
  classifyReviewBody,
  classifyStatus,
  discoverToken,
  emptyAutoReview,
  groupPullRequests,
  normalizeCheck,
  normalizeCheckRun,
  normalizePullRequest,
  normalizeStatusContext,
  parseAutoReview,
  parseAutoReviewMarker,
  parseGhHostsToken,
  parseGitCredentialsToken,
  resolveConfig,
  sortPullRequests,
  summarizePullRequests,
  toDetailAutoReview,
  toListAutoReview,
} from '../lib/github.js'

/* --------------------------------------------------------------------------
 * Fake HTTP / fixtures
 * ------------------------------------------------------------------------ */

function jsonResponse(body, { status = 200, headers = {} } = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  })
}

function rawResponse(text, { status = 200, headers = {} } = {}) {
  return new Response(text, { status, headers })
}

function createFetch(handler) {
  const calls = []
  const fetchImpl = async (url, init = {}) => {
    const parsed = new URL(String(url))
    let parsedBody
    if (typeof init.body === 'string') {
      try {
        parsedBody = JSON.parse(init.body)
      } catch {
        parsedBody = init.body
      }
    }
    const call = {
      url: String(url),
      pathname: parsed.pathname,
      searchParams: parsed.searchParams,
      method: (init.method ?? 'GET').toUpperCase(),
      headers: init.headers ?? {},
      body: parsedBody,
    }
    calls.push(call)
    const result = await handler(call, calls.length - 1)
    if (result instanceof Response) return result
    return jsonResponse(result)
  }
  return { fetchImpl, calls }
}

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

let nextId = 1
function resetIds() {
  nextId = 1
}
function next() {
  return nextId++
}

function checkRun(name, conclusion, status = 'COMPLETED') {
  return { __typename: 'CheckRun', name, status, conclusion }
}

function statusContext(context, state) {
  return { __typename: 'StatusContext', context, state }
}

function gqlReview({ author = 'review-bot', state = 'COMMENTED', body = '', submittedAt = '2026-12-28T17:15:56Z', url = null } = {}) {
  return { author: { login: author }, state, body, submittedAt, url }
}

function graphqlReview({ author = 'review-bot', state = 'COMMENTED', body = '', submittedAt = '2026-12-28T17:15:56Z', url = null } = {}) {
  return { author: { login: author }, state, body, submittedAt, url }
}

function graphqlPr({
  repo = 'acme/widget',
  number,
  title,
  state = 'OPEN',
  draft = false,
  merged = false,
  head = 'abc123def4567890abc123def4567890abc123de',
  baseRef = 'main',
  headRef = 'feature-branch',
  author = 'octo-dev',
  createdAt = '2026-12-01T00:00:00Z',
  updatedAt = '2026-12-28T00:00:00Z',
  mergedAt = null,
  contexts = null,
  reviews = [],
} = {}) {
  return {
    __typename: 'PullRequest',
    id: `PR_${number}`,
    number,
    title: title ?? `PR ${number}`,
    url: `https://github.com/${repo}/pull/${number}`,
    state,
    isDraft: draft,
    merged,
    createdAt,
    updatedAt,
    mergedAt: mergedAt ?? (merged ? updatedAt : null),
    baseRefName: baseRef,
    headRefName: headRef,
    headRefOid: head,
    author: { login: author },
    repository: { nameWithOwner: repo },
    commits: {
      nodes: [{
        commit: {
          statusCheckRollup: contexts === null ? null : {
            contexts: {
              totalCount: contexts.totalCount ?? (contexts.nodes?.length ?? 0),
              nodes: contexts.nodes ?? [],
            },
          },
        },
      }],
    },
    reviews: { nodes: reviews },
  }
}

function restPr({
  repo = 'acme/widget',
  number = 466,
  title = 'PR title',
  state = 'open',
  draft = false,
  merged = false,
  head = 'abc123def4560000000000000000000000000001',
  baseRef = 'main',
  headRef = 'feature/branch',
  author = 'octo-dev',
  createdAt = '2026-12-28T10:00:00Z',
  updatedAt = '2026-12-28T17:15:56Z',
  mergedAt = null,
  body = 'PR body',
  additions = 86,
  deletions = 20,
  changedFiles = 2,
  mergeable = true,
  mergeableState = 'clean',
  labels = [],
  issueComments = 0,
  reviewComments = 0,
} = {}) {
  const [owner, name] = repo.split('/')
  return {
    url: `${API_BASE}/repos/${repo}/pulls/${number}`,
    html_url: `https://github.com/${repo}/pull/${number}`,
    number,
    state,
    draft,
    merged,
    merged_at: mergedAt,
    title,
    user: { login: author },
    body,
    created_at: createdAt,
    updated_at: updatedAt,
    additions,
    deletions,
    changed_files: changedFiles,
    mergeable,
    mergeable_state: mergeableState,
    labels,
    head: { ref: headRef, sha: head, repo: { full_name: repo } },
    base: { ref: baseRef, repo: { full_name: `${owner}/${name}` } },
    comments: issueComments,
    review_comments: reviewComments,
  }
}

function restCheckRun({ name, status = 'completed', conclusion = 'success', appSlug = 'github-actions', appName = 'GitHub Actions', htmlUrl = `https://github.com/actions/${name}` } = {}) {
  return {
    id: next(),
    name,
    status,
    conclusion,
    app: { slug: appSlug, name: appName },
    html_url: htmlUrl,
    details_url: htmlUrl,
  }
}

function restStatus({ context, state, targetUrl = `https://ci.example/${context}`, creator = 'github-actions[bot]' } = {}) {
  return { context, state, target_url: targetUrl, creator: { login: creator } }
}

function restReview({ id = next(), author = 'review-bot', state = 'COMMENTED', body = '', submittedAt = '2026-12-28T17:15:56Z', url = null } = {}) {
  return {
    id,
    user: { login: author },
    state,
    body,
    submitted_at: submittedAt,
    html_url: url ?? `https://github.com/acme/widget/pull/466#pullrequestreview-${id}`,
  }
}

function restReviewComment({
  id = next(),
  author = 'review-bot',
  body = '',
  createdAt = '2026-12-28T16:50:45Z',
  path = 'tests/test_widget_pipeline.py',
  line = 444,
  originalLine = 390,
  reviewId = null,
  inReplyToId = null,
  url = null,
} = {}) {
  return {
    id,
    user: { login: author },
    body,
    created_at: createdAt,
    path,
    line,
    original_line: originalLine,
    pull_request_review_id: reviewId,
    in_reply_to_id: inReplyToId,
    html_url: url ?? `https://github.com/acme/widget/pull/466#discussion_r${id}`,
  }
}

function restIssueComment({ id = next(), author = 'alice-dev', body = 'LGTM', createdAt = '2026-12-28T06:35:16Z', url = null } = {}) {
  return {
    id,
    user: { login: author },
    body,
    created_at: createdAt,
    html_url: url ?? `https://github.com/acme/widget/pull/455#issuecomment-${id}`,
  }
}

/** Build a fake fetch that serves one PR detail from a fixture. */
function makeDetailHandler(fx) {
  const repo = fx.pr.base.repo.full_name
  const number = fx.pr.number
  const repoPath = `/repos/${repo}`
  const head = fx.pr.head.sha
  const paged = (items) => (call) => {
    const page = Number(call.searchParams.get('page') ?? 1)
    const start = (page - 1) * 100
    const slice = items.slice(start, start + 100)
    const headers = {}
    if (start + 100 < items.length) headers.link = '<https://api.github.com/next>; rel="next"'
    return rawResponse(JSON.stringify(slice), { headers })
  }
  return async (call) => {
    if (call.pathname === `${repoPath}/pulls/${number}`) return fx.pr
    if (call.pathname === `${repoPath}/commits/${head}/check-runs`) {
      const page = Number(call.searchParams.get('page') ?? 1)
      const start = (page - 1) * 100
      const all = fx.checkRuns ?? []
      return {
        total_count: fx.checkRunsTotal ?? all.length,
        check_runs: all.slice(start, start + 100),
      }
    }
    if (call.pathname === `${repoPath}/commits/${head}/status`) {
      return { state: 'pending', statuses: fx.statuses ?? [] }
    }
    if (call.pathname === `${repoPath}/pulls/${number}/reviews`) return paged(fx.reviews ?? [])(call)
    if (call.pathname === `${repoPath}/pulls/${number}/comments`) return paged(fx.reviewComments ?? [])(call)
    if (call.pathname === `${repoPath}/issues/${number}/comments`) return paged(fx.issueComments ?? [])(call)
    throw new Error(`unexpected request: ${call.method} ${call.url}`)
  }
}

function makeManager({ config = {}, prs = [], detailFixtures = [], handler = null, ...options } = {}) {
  const resolved = resolveConfig({ login: 'octo-dev', ...config })
  const perPr = new Map(detailFixtures.map((fx) => [`${fx.pr.base.repo.full_name}#${fx.pr.number}`, fx]))
  let searchCalls = 0
  const baseHandler = handler ?? (async (call) => {
    if (call.pathname === '/user') return { login: 'octo-dev' }
    if (call.pathname === '/graphql') {
      searchCalls += 1
      const { first, after } = call.body.variables
      const start = after ? Number(after) : 0
      const slice = prs.slice(start, start + first)
      const hasNext = start + first < prs.length
      return {
        data: {
          search: {
            issueCount: prs.length,
            pageInfo: { hasNextPage: hasNext, endCursor: hasNext ? String(start + slice.length) : null },
            nodes: slice,
          },
        },
      }
    }
    // Detail routes: find the fixture whose repo/number appears in the path.
    for (const fx of perPr.values()) {
      const repo = fx.pr.base.repo.full_name
      const number = fx.pr.number
      if (call.pathname === `/repos/${repo}/pulls/${number}` || call.pathname.startsWith(`/repos/${repo}/commits/${fx.pr.head.sha}/`) || call.pathname.startsWith(`/repos/${repo}/pulls/${number}/`) || call.pathname.startsWith(`/repos/${repo}/issues/${number}/`)) {
        const route = makeDetailHandler(fx)
        return route(call)
      }
    }
    throw new Error(`unexpected request: ${call.method} ${call.url}`)
  })
  const { fetchImpl, calls } = createFetch(baseHandler)
  // Always inject a fake token so tests never read the machine's real
  // ~/.git-credentials; token-discovery tests construct GitHubManager directly.
  const manager = new GitHubManager({ config: resolved, fetchImpl, token: 'test-token', snapshot: false, ...options })
  return { manager, calls, resolved, getSearchCalls: () => searchCalls }
}

const MARKER_466_ROUND3 = [
  '<!-- dsh-auto-review v2 · round 3/3 · verdict blockers · commit abc123def456 · findings 0 blocking/0 nit · score 73/100 -->',
  '<!-- dsh-checks: classes=1,2,3,4,6,7 -->',
  '',
  '**Merge verdict: 1 blocking finding — not ready to merge.**',
  'Head `abc123def456` is unchanged from round 2; the earlier P1 remains open.',
  '',
  'Findings: 0 blocking · 0 nit',
  'Earlier: P1-1 still open · P1-2 fixed @abc123de · nit-1 partly fixed',
  '',
  '**Score: 73/100** — scope 3/3 · correctness 3/3 · validation 2/3 · claims 1/3 · simplicity 3/3.',
  '',
  '<details><summary>What changed</summary>',
  'Nothing new.',
  '</details>',
  '',
  '_auto-review round 3/3 · verdict: blockers_',
].join('\n')

const MARKER_466_ROUND2 = [
  '<!-- dsh-auto-review v2 · round 2/3 · verdict blockers · commit abc123def456 · findings 0 blocking/1 nit · score 73/100 -->',
  '',
  '**Merge verdict: 1 blocking finding — not ready to merge.**',
  '',
  'Findings: 0 blocking · 1 nit',
  '**Score: 73/100** — scope 3/3.',
].join('\n')

const MARKER_466_ROUND1 = [
  '<!-- dsh-auto-review v2 · round 1/3 · verdict blockers · commit beefcafe5678 · findings 2 blocking/0 nit · score 61/100 -->',
  '',
  '**Merge verdict: 2 blocking findings — not ready to merge.**',
  '',
  'Findings: 2 blocking · 0 nit',
  '**Score: 61/100** — scope 2/3.',
].join('\n')

const MARKER_456_CLEAN = [
  '<!-- dsh-auto-review v2 · round 1/3 · verdict clean · commit def456abc123 · findings 0 blocking/0 nit · score 83/100 -->',
  '<!-- dsh-checks: classes=1,2,4,5,6,7 sweeps=pins,flags,series axes=1,6 -->',
  '',
  '**Merge verdict: no blocking findings — ready to merge.**',
  'Head `def456abc123` is clean.',
  '',
  'Findings: 0 blocking · 0 nit',
  '**Score: 83/100** — scope 3/3 · correctness 3/3 · validation 2/3 · claims 3/3 · simplicity 2/3.',
  '',
  '_auto-review round 1/3 · verdict: clean_',
].join('\n')

const LEGACY_456_APPROVAL = [
  '**Merge verdict: no blocking findings — approved.**',
  '',
  'Auto-review round 4 found nothing blocking at feedfacecafe, and no approval could be posted at the time. The head has not moved since that review, so nothing was reviewed again: this approval closes it out.',
].join('\n')

/* --------------------------------------------------------------------------
 * Config
 * ------------------------------------------------------------------------ */

test('resolveConfig returns contract defaults', () => {
  assert.deepEqual(resolveConfig(), CONFIG_DEFAULTS)
  assert.deepEqual(resolveConfig({}), {
    login: '',
    maxPullRequests: 100,
    refreshMs: 300000,
    requestTimeoutMs: 45000,
    cacheTtlMs: 15000,
    snapshotFile: '',
  })
  assert.deepEqual(resolveConfig(null), resolveConfig({}))
  assert.deepEqual(resolveConfig('ignored'), resolveConfig({}))
})

test('resolveConfig clamps numeric values and trims login', () => {
  assert.deepEqual(resolveConfig({ login: '  octo-dev  ' }).login, 'octo-dev')
  assert.equal(resolveConfig({ maxPullRequests: 0 }).maxPullRequests, 1)
  assert.equal(resolveConfig({ maxPullRequests: 999 }).maxPullRequests, 200)
  assert.equal(resolveConfig({ maxPullRequests: 42.9 }).maxPullRequests, 42)
  assert.equal(resolveConfig({ maxPullRequests: '55' }).maxPullRequests, 55)
  assert.equal(resolveConfig({ maxPullRequests: 'nope' }).maxPullRequests, 100)
  assert.equal(resolveConfig({ refreshMs: 1 }).refreshMs, 15000)
  assert.equal(resolveConfig({ refreshMs: 9999999 }).refreshMs, 600000)
  assert.equal(resolveConfig({ requestTimeoutMs: 1 }).requestTimeoutMs, 2000)
  assert.equal(resolveConfig({ requestTimeoutMs: 999999 }).requestTimeoutMs, 120000)
  assert.equal(resolveConfig({ cacheTtlMs: -5 }).cacheTtlMs, 0)
  assert.equal(resolveConfig({ snapshotFile: '  /tmp/pr-snapshot.json  ' }).snapshotFile, '/tmp/pr-snapshot.json')
  assert.equal(resolveConfig({ cacheTtlMs: 999999 }).cacheTtlMs, 300000)
})

test('resolveConfig rejects unknown keys and bad login values', () => {
  assert.throws(() => resolveConfig({ nope: 1 }), /unknown config key\(s\): nope/)
  assert.throws(() => resolveConfig({ login: 42 }), /login must be a string/)
  assert.throws(() => resolveConfig({ login: 'a b' }), /must not contain whitespace/)
})

/* --------------------------------------------------------------------------
 * Status classification
 * ------------------------------------------------------------------------ */

test('classifyStatus: merged wins, open splits on draft, closed otherwise', () => {
  assert.equal(classifyStatus({ state: 'open', draft: false, merged: false }), 'ready')
  assert.equal(classifyStatus({ state: 'open', draft: true, merged: false }), 'draft')
  assert.equal(classifyStatus({ state: 'open', isDraft: true }), 'draft')
  assert.equal(classifyStatus({ state: 'closed', draft: false, merged: false }), 'closed')
  assert.equal(classifyStatus({ state: 'closed', draft: true, merged: true }), 'merged')
  assert.equal(classifyStatus({ state: 'CLOSED', mergedAt: '2026-01-01T00:00:00Z' }), 'merged')
  assert.equal(classifyStatus({ state: 'MERGED' }), 'merged')
  assert.equal(classifyStatus('open', true, false), 'draft')
  assert.equal(classifyStatus('open', false, false), 'ready')
  assert.equal(classifyStatus('closed', false, true), 'merged')
  assert.equal(classifyStatus('closed', false, false), 'closed')
})

/* --------------------------------------------------------------------------
 * CI check normalization and aggregation
 * ------------------------------------------------------------------------ */

test('normalizeCheckRun maps every conclusion and non-completed status', () => {
  const cases = [
    ['SUCCESS', 'pass'],
    ['NEUTRAL', 'neutral'],
    ['SKIPPED', 'skipped'],
    ['FAILURE', 'fail'],
    ['CANCELLED', 'fail'],
    ['TIMED_OUT', 'fail'],
    ['ACTION_REQUIRED', 'fail'],
    ['STARTUP_FAILURE', 'fail'],
    ['STALE', 'pending'],
    ['', 'pending'],
    ['SOMETHING_NEW', 'pending'],
  ]
  for (const [conclusion, expected] of cases) {
    const check = normalizeCheckRun({ __typename: 'CheckRun', name: 'job', status: 'COMPLETED', conclusion })
    assert.equal(check.state, expected, `conclusion ${conclusion}`)
    assert.equal(check.name, 'job')
    assert.equal(check.raw, conclusion === '' ? 'COMPLETED' : conclusion)
    assert.deepEqual(Object.keys(check), ['name', 'state', 'raw'])
  }
  // Non-completed status overrides even a failing conclusion.
  const running = normalizeCheckRun({ name: 'job', status: 'IN_PROGRESS', conclusion: 'FAILURE' })
  assert.equal(running.state, 'pending')
  assert.equal(running.raw, 'IN_PROGRESS')
  const queued = normalizeCheckRun({ name: 'job', status: 'QUEUED', conclusion: 'SUCCESS' })
  assert.equal(queued.state, 'pending')
  assert.equal(queued.raw, 'QUEUED')
  // Completed without a conclusion is pending.
  assert.equal(normalizeCheckRun({ name: 'job', status: 'COMPLETED', conclusion: null }).state, 'pending')
})

test('normalizeCheckRun handles REST lowercase fields, app and url', () => {
  const check = normalizeCheckRun(restCheckRun({ name: 'build', conclusion: 'success' }))
  assert.deepEqual(check, {
    name: 'build',
    state: 'pass',
    raw: 'SUCCESS',
    app: 'github-actions',
    url: 'https://github.com/actions/build',
  })
  const inProgress = normalizeCheckRun(restCheckRun({ name: 'build', status: 'in_progress', conclusion: null }))
  assert.equal(inProgress.state, 'pending')
  assert.equal(inProgress.raw, 'IN_PROGRESS')
})

test('normalizeStatusContext maps states; normalizeCheck dispatches by __typename', () => {
  assert.deepEqual(normalizeStatusContext({ __typename: 'StatusContext', context: 'lint', state: 'SUCCESS' }), {
    name: 'lint', state: 'pass', raw: 'SUCCESS',
  })
  assert.equal(normalizeStatusContext({ context: 'lint', state: 'failure' }).state, 'fail')
  assert.equal(normalizeStatusContext({ context: 'lint', state: 'ERROR' }).state, 'fail')
  assert.equal(normalizeStatusContext({ context: 'lint', state: 'PENDING' }).state, 'pending')
  assert.equal(normalizeStatusContext({ context: 'lint', state: 'EXPECTED' }).state, 'pending')
  assert.equal(normalizeStatusContext({ context: 'lint', state: 'WHATEVER' }).state, 'pending')
  const restStatusCheck = normalizeCheck(restStatus({ context: 'legacy/ci', state: 'success' }))
  assert.deepEqual(restStatusCheck, {
    name: 'legacy/ci',
    state: 'pass',
    raw: 'SUCCESS',
    app: 'github-actions[bot]',
    url: 'https://ci.example/legacy/ci',
  })
  // Inference without __typename.
  assert.equal(normalizeCheck({ name: 'x', status: 'COMPLETED', conclusion: 'SUCCESS' }).state, 'pass')
  assert.equal(normalizeCheck({ context: 'x', state: 'SUCCESS' }).state, 'pass')
  assert.equal(normalizeCheck({}), null)
  assert.equal(normalizeCheck(null), null)
})

test('aggregateChecks: none/fail/pending/pass precedence and counts', () => {
  const none = aggregateChecks([])
  assert.deepEqual({ ...none, checks: [] }, {
    state: 'none', total: 0, passed: 0, failed: 0, pending: 0, skipped: 0, neutral: 0, checks: [],
  })
  const pass = aggregateChecks([
    { name: 'build', state: 'pass', raw: 'SUCCESS' },
    { name: 'deploy', state: 'skipped', raw: 'SKIPPED' },
    { name: 'advisory', state: 'neutral', raw: 'NEUTRAL' },
  ])
  assert.equal(pass.state, 'pass')
  assert.deepEqual(
    { total: pass.total, passed: pass.passed, failed: pass.failed, pending: pass.pending, skipped: pass.skipped, neutral: pass.neutral },
    { total: 3, passed: 1, failed: 0, pending: 0, skipped: 1, neutral: 1 },
  )
  const pending = aggregateChecks([
    { name: 'build', state: 'pass', raw: 'SUCCESS' },
    { name: 'deploy', state: 'pending', raw: 'IN_PROGRESS' },
  ])
  assert.equal(pending.state, 'pending')
  const fail = aggregateChecks([
    { name: 'build', state: 'pass', raw: 'SUCCESS' },
    { name: 'deploy', state: 'pending', raw: 'IN_PROGRESS' },
    { name: 'lint', state: 'fail', raw: 'FAILURE' },
  ])
  assert.equal(fail.state, 'fail')
  assert.equal(fail.failed, 1)
  assert.equal(fail.checks.length, 3)
  // Returned checks are copies, not shared references.
  const input = [{ name: 'x', state: 'pass', raw: 'SUCCESS' }]
  const out = aggregateChecks(input)
  out.checks[0].name = 'changed'
  assert.equal(input[0].name, 'x')
})

/* --------------------------------------------------------------------------
 * Auto-review: marker parsing and visible fallbacks
 * ------------------------------------------------------------------------ */

test('parseAutoReviewMarker parses the v2 marker format', () => {
  const parsed = parseAutoReviewMarker(MARKER_466_ROUND3)
  assert.deepEqual(parsed, {
    found: true,
    version: 2,
    round: '3/3',
    verdict: 'blockers',
    commit: 'abc123def456',
    blockingCount: 0,
    nitCount: 0,
    score: 73,
  })
  assert.equal(parseAutoReviewMarker('no marker here'), null)
  assert.equal(parseAutoReviewMarker(''), null)
  assert.equal(parseAutoReviewMarker(null), null)
  // Missing fields become null; invalid verdict words are not accepted.
  const sparse = parseAutoReviewMarker('<!-- dsh-auto-review v2 · verdict wobble · commit abc123 -->')
  assert.equal(sparse.round, null)
  assert.equal(sparse.verdict, null)
  assert.equal(sparse.commit, 'abc123')
  assert.equal(sparse.blockingCount, null)
  assert.equal(sparse.nitCount, null)
  assert.equal(sparse.score, null)
  // Full 40-char commit is preserved as written.
  const full = parseAutoReviewMarker('<!-- dsh-auto-review v2 · round 1/3 · verdict clean · commit def456abc1230000000000000000000000000002 · findings 0 blocking/0 nit · score 83/100 -->')
  assert.equal(full.commit, 'def456abc1230000000000000000000000000002')
  assert.equal(full.verdict, 'clean')
})

test('marker review: visible counts raise blocking/nit counts and block zero-count blockers', () => {
  const parsed = parseAutoReview(
    graphqlReview({ body: MARKER_466_ROUND3 }),
    { headSha: 'abc123def4560000000000000000000000000001' },
  )
  assert.equal(parsed.present, true)
  assert.equal(parsed.blocking, true)
  assert.equal(parsed.blockingCount, 1) // marker says 0, visible Merge verdict says 1
  assert.equal(parsed.nitCount, 0)
  assert.equal(parsed.score, 73)
  assert.equal(parsed.verdict, 'blockers')
  assert.equal(parsed.gate, false)
  assert.equal(parsed.stale, false)
  assert.equal(parsed.approved, false)
  assert.equal(parsed.commit, 'abc123def456')
  assert.equal(parsed.round, '3/3')
  assert.equal(parsed.reviewedAt, '2026-12-28T17:15:56Z')
  assert.equal(parsed.author, 'review-bot')
  assert.equal(parsed.source, 'marker')
  assert.equal(parsed.state, 'COMMENTED')
  assert.equal(parsed.body, MARKER_466_ROUND3)
  assert.deepEqual(Object.keys(parsed), [
    'present', 'blocking', 'blockingCount', 'nitCount', 'score', 'verdict',
    'gate', 'stale', 'approved', 'commit', 'round', 'reviewedAt', 'author',
    'url', 'source', 'state', 'body',
  ])

  // Blockers verdict with every count zero still reports one blocking finding.
  const zero = parseAutoReview(graphqlReview({
    body: '<!-- dsh-auto-review v2 · round 1/3 · verdict blockers · commit abcdef123456 · findings 0 blocking/0 nit · score 70/100 -->\n\n**Merge verdict: blockers — not ready to merge.**\n\nFindings: 0 blocking · 0 nit',
  }), { headSha: 'abcdef1234567890' })
  assert.equal(zero.blocking, true)
  assert.equal(zero.blockingCount, 1)

  // Visible Findings beats a lower marker nit count; marker score wins over visible score.
  const nit = parseAutoReview(graphqlReview({
    body: '<!-- dsh-auto-review v2 · round 2/3 · verdict clean · commit abcdef123456 · findings 0 blocking/1 nit · score 84/100 -->\n\n**Merge verdict: no blocking findings — ready to merge.**\n\nFindings: 0 blocking · 3 nit\n**Score: 50/100**',
  }), { headSha: 'abcdef1234567890' })
  assert.equal(nit.verdict, 'clean')
  assert.equal(nit.blocking, false)
  assert.equal(nit.nitCount, 3)
  assert.equal(nit.score, 84)

  // A clean verdict can still be blocking when the visible body reports blockers.
  const inconsistent = parseAutoReview(graphqlReview({
    body: '<!-- dsh-auto-review v2 · round 1/3 · verdict clean · commit abcdef123456 · findings 0 blocking/0 nit -->\n\nFindings: 2 blocking · 0 nit',
  }), { headSha: 'abcdef1234567890' })
  assert.equal(inconsistent.verdict, 'clean')
  assert.equal(inconsistent.blockingCount, 2)
  assert.equal(inconsistent.blocking, true)
  assert.equal(inconsistent.score, null)
})

test('marker review: score fallback, gate verdict and approval state', () => {
  const visibleScore = parseAutoReview(graphqlReview({
    body: '<!-- dsh-auto-review v2 · round 1/3 · verdict clean · commit abcdef123456 · findings 0 blocking/0 nit -->\n\n**Merge verdict: no blocking findings — ready to merge.**\n\n**Score: 81/100** — scope 3/3.',
    state: 'APPROVED',
  }), { headSha: 'abcdef1234567890' })
  assert.equal(visibleScore.score, 81)
  assert.equal(visibleScore.approved, true)
  assert.equal(visibleScore.source, 'marker')

  const gate = parseAutoReview(graphqlReview({
    body: '<!-- dsh-auto-review v2 · round 1/3 · verdict gate · commit abcdef123456 · findings 0 blocking/0 nit · score 90/100 -->\n\n**Merge verdict: gate — nothing semantic blocking; the repository gate fails.**\n\nFindings: 0 blocking · 0 nit',
  }), { headSha: 'abcdef1234567890' })
  assert.equal(gate.verdict, 'gate')
  assert.equal(gate.gate, true)
  assert.equal(gate.blocking, false)
  assert.equal(gate.blockingCount, 0)
})

test('stale is prefix matching against the current head SHA in either direction', () => {
  const body = MARKER_456_CLEAN
  const fullHead = 'def456abc1230000000000000000000000000002'
  assert.equal(parseAutoReview(graphqlReview({ body }), { headSha: fullHead }).stale, false)
  assert.equal(parseAutoReview(graphqlReview({ body }), { headSha: 'def456abc123' }).stale, false)
  const fullCommit = body.replace('commit def456abc123', `commit ${fullHead}`)
  assert.equal(parseAutoReview(graphqlReview({ body: fullCommit }), { headSha: 'def456abc123' }).stale, false)
  assert.equal(parseAutoReview(graphqlReview({ body }), { headSha: 'deadbeefdeadbeef' }).stale, true)
  // No head SHA or no commit: cannot be stale.
  assert.equal(parseAutoReview(graphqlReview({ body }), {}).stale, false)
  const noCommit = parseAutoReview(graphqlReview({
    body: '<!-- dsh-auto-review v2 · round 1/3 · verdict clean · findings 0 blocking/0 nit · score 80/100 -->',
  }), { headSha: fullHead })
  assert.equal(noCommit.commit, null)
  assert.equal(noCommit.stale, false)
})

/* --------------------------------------------------------------------------
 * Auto-review: legacy fallback
 * ------------------------------------------------------------------------ */

test('legacy: Merge verdict with blocking finding(s) count and commit', () => {
  const body = '**Merge verdict: 3 blocking finding(s) — not ready to merge.**\n\nReviewed at the live head `cafebabe12340000000000000000000000000004`. The head has moved twice since the round-1 review of `abc123d`.'
  assert.equal(classifyReviewBody(body), 'legacy')
  const parsed = parseAutoReview(restReview({ body, submittedAt: '2026-09-28T20:49:36Z' }), { headSha: 'deadbeef' })
  assert.equal(parsed.present, true)
  assert.equal(parsed.source, 'legacy')
  assert.equal(parsed.verdict, 'blockers')
  assert.equal(parsed.blocking, true)
  assert.equal(parsed.blockingCount, 3)
  assert.equal(parsed.nitCount, 0)
  assert.equal(parsed.score, null)
  assert.equal(parsed.round, null)
  assert.equal(parsed.commit, 'cafebabe12340000000000000000000000000004')
  assert.equal(parsed.stale, true)
  assert.equal(parsed.approved, false)
  assert.equal(parsed.state, 'COMMENTED')
})

test('legacy: Verdict not ready with N P1 / N P2 wording', () => {
  const body = 'Verdict: **not ready to merge** — 2 P1 and 4 P2 findings, no P0. Round 1 is comment-only; no approval is requested here.\n\nReviewed: head `cafed00d1234` (one file).'
  assert.equal(classifyReviewBody(body), 'legacy')
  const parsed = parseAutoReview(restReview({ body, submittedAt: '2026-09-24T09:22:38Z' }))
  assert.equal(parsed.verdict, 'blockers')
  assert.equal(parsed.blocking, true)
  assert.equal(parsed.blockingCount, 2)
  assert.equal(parsed.nitCount, 4)
  assert.equal(parsed.commit, 'cafed00d1234')
  assert.equal(parsed.round, null)
  assert.equal(parsed.approved, false)

  // A bare "not ready to merge" with no counts still gets blockingCount 1.
  const bare = parseAutoReview(restReview({ body: 'Verdict: **not ready to merge**' }))
  assert.equal(bare.verdict, 'blockers')
  assert.equal(bare.blocking, true)
  assert.equal(bare.blockingCount, 1)
})

test('legacy: clean verdict ignores refs like "round-1 P1" and parses round/commit', () => {
  const body = '**Merge verdict: no blocking findings — the two round-1 P1 items are fixed in `deadbeef`; three P2 nits remain (patch replay metadata, one comment, sizing headroom) and none of them block merge.** This is round 2 of 3 and is comment-only.\n\n**Reviewed revision:** `deadbeefcafebabe1234567890abcdef12345678` (`feature-branch`) vs `main`.'
  const parsed = parseAutoReview(restReview({ body, submittedAt: '2026-09-25T04:18:12Z' }))
  assert.equal(parsed.verdict, 'clean')
  assert.equal(parsed.blocking, false)
  assert.equal(parsed.blockingCount, 0)
  assert.equal(parsed.nitCount, 0)
  assert.equal(parsed.round, '2/3')
  assert.equal(parsed.commit, 'deadbeefcafebabe1234567890abcdef12345678')
  assert.equal(parsed.source, 'legacy')
})

test('legacy: ready to merge, approval text, and score/round parsing', () => {
  const approvedText = parseAutoReview(restReview({
    body: '**Merge verdict: no blocking findings — ready to merge.**\n\nApproving at `deadbeefcafebabe1234567890abcdef12345678` — approved.',
    state: 'COMMENTED',
  }))
  assert.equal(approvedText.verdict, 'clean')
  assert.equal(approvedText.approved, true)
  assert.equal(approvedText.commit, 'deadbeefcafebabe1234567890abcdef12345678')

  const readyVerdict = parseAutoReview(restReview({ body: 'Verdict: **ready to merge**\n\nRound 3 of 3.\n\nScore: 86/100' }))
  assert.equal(readyVerdict.verdict, 'clean')
  assert.equal(readyVerdict.score, 86)
  assert.equal(readyVerdict.round, '3/3')

  const findings = parseAutoReview(restReview({
    body: '**Merge verdict: 1 blocking finding — not ready to merge.**\n\nFindings: 1 blocking · 2 nit\n\n**Score: 64/100** — scope 2/3.\n\nReviewed revision: `abcdef1234567890`',
    state: 'APPROVED',
  }))
  assert.equal(findings.blocking, true)
  assert.equal(findings.blockingCount, 1)
  assert.equal(findings.nitCount, 2)
  assert.equal(findings.score, 64)
  assert.equal(findings.approved, true) // state APPROVED is enough
})

test('legacy: #456-style approval at an older commit parses and is stale', () => {
  const parsed = parseAutoReview(
    restReview({ body: LEGACY_456_APPROVAL, state: 'APPROVED', submittedAt: '2026-12-30T07:53:54Z' }),
    { headSha: 'def456abc1230000000000000000000000000002' },
  )
  assert.equal(parsed.present, true)
  assert.equal(parsed.source, 'legacy')
  assert.equal(parsed.verdict, 'clean')
  assert.equal(parsed.blocking, false)
  assert.equal(parsed.approved, true)
  assert.equal(parsed.commit, 'feedfacecafe')
  assert.equal(parsed.stale, true)
  assert.equal(parsed.score, null)
  assert.equal(parsed.round, null)
})

test('non-auto-review bodies are not classified as auto-review', () => {
  assert.equal(classifyReviewBody(''), null)
  assert.equal(classifyReviewBody('LGTM'), null)
  assert.equal(classifyReviewBody('**P1** — Pin the stream'), null) // inline anchor, no summary verdict
  assert.equal(classifyReviewBody('Looks good. One question: **Merge verdict** is not written here.'), null)
  assert.equal(parseAutoReview(graphqlReview({ body: 'LGTM' })), null)
  // A v2 marker wins over legacy wording in the same body.
  const both = MARKER_456_CLEAN + '\n\n**Merge verdict: 1 blocking finding — not ready to merge.**'
  assert.equal(classifyReviewBody(both), 'marker')
  assert.equal(parseAutoReview(graphqlReview({ body: both }), { headSha: 'def456abc123' }).verdict, 'clean')
})

/* --------------------------------------------------------------------------
 * analyzeAutoReviews: latest selection, rounds, classifications
 * ------------------------------------------------------------------------ */

test('analyzeAutoReviews picks latest by submittedAt with input-order tie-break', () => {
  const older = graphqlReview({ body: MARKER_466_ROUND1, submittedAt: '2026-12-28T16:50:40Z', author: 'review-bot', url: 'u1' })
  const middle = graphqlReview({ body: MARKER_466_ROUND2, submittedAt: '2026-12-28T17:10:32Z', author: 'review-bot', url: 'u2' })
  const latest = graphqlReview({ body: MARKER_466_ROUND3, submittedAt: '2026-12-28T17:15:56Z', author: 'review-bot', url: 'u3' })
  const human = graphqlReview({ body: '', author: 'octo-dev', submittedAt: '2026-12-28T17:02:31Z' })
  const analysis = analyzeAutoReviews([latest, human, older, middle], { headSha: 'abc123def4560000000000000000000000000001' })
  assert.equal(analysis.present, true)
  assert.equal(analysis.latest.reviewedAt, '2026-12-28T17:15:56Z')
  assert.equal(analysis.latest.url, 'u3')
  assert.deepEqual(analysis.rounds.map((round) => round.round), ['3/3', '2/3', '1/3'])
  assert.deepEqual(analysis.rounds.map((round) => round.url), ['u3', 'u2', 'u1'])
  assert.deepEqual(analysis.rounds.map((round) => round.blockingCount), [1, 1, 2])
  assert.deepEqual(analysis.autoReviewAuthors, ['review-bot'])
  assert.deepEqual(analysis.autoReviewReviewIds, [])
  assert.equal(analysis.reviews.length, 4)
  assert.deepEqual(analysis.reviews.map((review) => review.autoReview), [true, false, true, true])
  assert.deepEqual(analysis.reviews.map((review) => review.autoReviewSource), ['marker', null, 'marker', 'marker'])

  // Equal timestamps: later input wins as "latest".
  const tieA = graphqlReview({ body: MARKER_466_ROUND2, submittedAt: '2026-12-28T17:10:32Z', url: 'tie-a' })
  const tieB = graphqlReview({ body: MARKER_466_ROUND3, submittedAt: '2026-12-28T17:10:32Z', url: 'tie-b' })
  const tied = analyzeAutoReviews([tieA, tieB], { headSha: 'abc123def456' })
  assert.equal(tied.latest.url, 'tie-b')
  assert.deepEqual(tied.rounds.map((round) => round.url), ['tie-b', 'tie-a'])
})

test('analyzeAutoReviews with no auto-review returns empty shape and helpers', () => {
  const analysis = analyzeAutoReviews([graphqlReview({ body: 'LGTM', author: 'human' })], { headSha: 'abc' })
  assert.equal(analysis.present, false)
  assert.equal(analysis.latest, null)
  assert.deepEqual(analysis.rounds, [])
  assert.deepEqual(analysis.autoReviewAuthors, [])
  assert.deepEqual(analysis.autoReviewReviewIds, [])
  assert.deepEqual(toListAutoReview(analysis.latest), {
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
  })
  assert.deepEqual(toDetailAutoReview(analysis), {
    ...EMPTY_AUTO_REVIEW,
    rounds: [],
  })
  assert.deepEqual(emptyAutoReview(), EMPTY_AUTO_REVIEW)
  assert.notEqual(emptyAutoReview(), EMPTY_AUTO_REVIEW)
  assert.equal(Object.isFrozen(EMPTY_AUTO_REVIEW), true)
})

test('toListAutoReview omits body; toDetailAutoReview adds body and rounds', () => {
  const analysis = analyzeAutoReviews([
    graphqlReview({ body: MARKER_466_ROUND3, submittedAt: '2026-12-28T17:15:56Z', author: 'review-bot', url: 'u3' }),
    graphqlReview({ body: MARKER_466_ROUND2, submittedAt: '2026-12-28T17:10:32Z', author: 'review-bot', url: 'u2' }),
  ], { headSha: 'abc123def456' })
  const listShape = toListAutoReview(analysis.latest)
  assert.equal('body' in listShape, false)
  assert.equal('rounds' in listShape, false)
  assert.equal(listShape.present, true)
  assert.equal(listShape.source, 'marker')
  assert.equal(listShape.state, 'COMMENTED')
  assert.equal(listShape.blocking, true)
  assert.equal(listShape.blockingCount, 1)
  const detailShape = toDetailAutoReview(analysis)
  assert.equal(detailShape.body, MARKER_466_ROUND3)
  assert.equal(detailShape.rounds.length, 2)
  assert.equal(detailShape.rounds[0].url, 'u3')
  assert.equal(detailShape.rounds[1].url, 'u2')
  assert.equal(detailShape.rounds[0].body, MARKER_466_ROUND3)
  assert.equal(detailShape.rounds[1].body, MARKER_466_ROUND2)
  assert.equal(detailShape.rounds[0].present, true)
  assert.equal(detailShape.rounds[0].state, 'COMMENTED')
  assert.equal(detailShape.rounds[0].source, 'marker')
})

/* --------------------------------------------------------------------------
 * Author types, threads and timeline
 * ------------------------------------------------------------------------ */

test('authorType: self, bot, human', () => {
  assert.equal(authorType('octo-dev', 'octo-dev'), 'self')
  assert.equal(authorType('OCTO-DEV', 'octo-dev'), 'self')
  assert.equal(authorType('dependabot[bot]', 'octo-dev'), 'bot')
  assert.equal(authorType('dependabot[bot]', 'octo-dev'), 'bot')
  assert.equal(authorType('review-bot', 'octo-dev'), 'human')
  assert.equal(authorType(null, 'octo-dev'), 'human')
  assert.equal(authorType('someone', null), 'human')
  assert.equal(authorType('x[bot]', 'x[bot]'), 'self')
})

test('buildThreads groups replies recursively and handles orphan replies', () => {
  resetIds()
  const comments = [
    restReviewComment({ id: 10, author: 'review-bot', body: '**P1** — root', createdAt: '2026-12-28T16:50:45Z', reviewId: 900 }),
    restReviewComment({ id: 11, author: 'octo-dev', body: 'reply 1', createdAt: '2026-12-28T17:02:31Z', inReplyToId: 10, reviewId: 901 }),
    restReviewComment({ id: 12, author: 'review-bot', body: 'reply 2', createdAt: '2026-12-28T17:05:00Z', inReplyToId: 11 }),
    restReviewComment({ id: 20, author: 'octo-dev', body: 'orphan reply', createdAt: '2026-12-28T15:00:00Z', inReplyToId: 999 }),
    restReviewComment({ id: 30, author: 'human', body: 'other root', createdAt: '2026-12-28T16:00:00Z', path: 'other.py', line: null, originalLine: 5 }),
  ]
  const threads = buildThreads(comments, { prAuthor: 'octo-dev', autoReviewAuthors: ['review-bot'], autoReviewReviewIds: ['900'] })
  assert.equal(threads.length, 3)
  // Sorted by root time ascending: id 20 (15:00), id 30 (16:00), id 10 (16:50).
  assert.deepEqual(threads.map((thread) => thread.id), ['20', '30', '10'])

  const orphan = threads[0]
  assert.equal(orphan.createdAt, '2026-12-28T15:00:00Z')
  assert.equal(orphan.comments.length, 1)
  assert.equal(orphan.comments[0].isReply, true)
  assert.equal(orphan.comments[0].autoReview, false)

  const other = threads[1]
  assert.deepEqual(other, {
    kind: 'thread',
    id: '30',
    path: 'other.py',
    line: null,
    originalLine: 5,
    autoReview: false,
    createdAt: '2026-12-28T16:00:00Z',
    url: 'https://github.com/acme/widget/pull/466#discussion_r30',
    diffHunk: '',
    comments: [{
      id: '30',
      author: 'human',
      authorType: 'human',
      body: 'other root',
      createdAt: '2026-12-28T16:00:00Z',
      url: 'https://github.com/acme/widget/pull/466#discussion_r30',
      autoReview: false,
      isReply: false,
    }],
  })

  const root = threads[2]
  assert.equal(root.autoReview, true) // root autoReview via auto-review review id
  assert.deepEqual(root.comments.map((comment) => comment.id), ['10', '11', '12'])
  assert.deepEqual(root.comments.map((comment) => comment.authorType), ['human', 'self', 'human'])
  assert.deepEqual(root.comments.map((comment) => comment.autoReview), [true, false, false])
  assert.deepEqual(root.comments.map((comment) => comment.isReply), [false, true, true])
})

test('buildThreads autoReview tagging: review id, P0/P1/P2 body + author, replies never', () => {
  const threads = buildThreads([
    restReviewComment({ id: 1, author: 'review-bot', body: '**P0** — build fails', reviewId: 1 }),
    restReviewComment({ id: 2, author: 'octo-dev', body: '**P1** — author is self, not auto author', reviewId: 2 }),
    restReviewComment({ id: 3, author: 'other-human', body: '**P1** — not the auto-review author', reviewId: 3 }),
    restReviewComment({ id: 4, author: 'review-bot', body: '**P2** — nit with no dash mismatch', reviewId: 4 }),
    restReviewComment({ id: 5, author: 'review-bot', body: '**P1** — no style ambiguity', reviewId: 5 }),
    restReviewComment({ id: 6, author: 'review-bot', body: 'plain body attached to a summary review', reviewId: 777 }),
    restReviewComment({ id: 7, author: 'review-bot', body: 'reply attached to summary review', reviewId: 777, inReplyToId: 6 }),
    restReviewComment({ id: 8, author: 'review-bot', body: '**P1** — old style hyphen', reviewId: 8 }),
  ], { prAuthor: 'octo-dev', autoReviewAuthors: ['review-bot'], autoReviewReviewIds: ['777'] })
  const flags = new Map()
  for (const thread of threads) {
    for (const comment of thread.comments) flags.set(comment.id, comment.autoReview)
  }
  assert.equal(flags.get('1'), true)
  assert.equal(flags.get('2'), false)
  assert.equal(flags.get('3'), false)
  assert.equal(flags.get('4'), true)
  assert.equal(flags.get('5'), true)
  assert.equal(flags.get('6'), true)
  assert.equal(flags.get('7'), false)
  assert.equal(flags.get('8'), true)
  // Both 6 (root, attached to auto-review review) and reply 7 live in one thread.
  const thread = threads.find((entry) => entry.comments.some((comment) => comment.id === '6'))
  assert.deepEqual(thread.comments.map((comment) => comment.id), ['6', '7'])
})

test('buildThreads survives reply cycles without looping and keeps every comment', () => {
  const threads = buildThreads([
    restReviewComment({ id: 30, author: 'a', body: 'cycle a', inReplyToId: 31 }),
    restReviewComment({ id: 31, author: 'b', body: 'cycle b', inReplyToId: 30 }),
    restReviewComment({ id: 32, author: 'c', body: 'tail', inReplyToId: 31 }),
  ])
  const ids = threads.flatMap((thread) => thread.comments.map((comment) => comment.id)).sort()
  assert.deepEqual(ids, ['30', '31', '32'])
  for (const thread of threads) {
    assert.ok(thread.comments.length >= 1)
  }
})

test('regression: buildThreads/buildTimeline accept Set as well as array auto-review collections', () => {
  const comments = [
    restReviewComment({ id: 1, author: 'review-bot', body: '**P1** — anchored', reviewId: 5 }),
    restReviewComment({ id: 2, author: 'octo-dev', body: 'reply', inReplyToId: 1, reviewId: 5 }),
  ]
  // Direct Set options must not throw and must still tag the root.
  const viaSet = buildThreads(comments, {
    prAuthor: 'octo-dev',
    autoReviewAuthors: new Set(['review-bot']),
    autoReviewReviewIds: new Set([5, 6]),
  })
  assert.equal(viaSet.length, 1)
  assert.equal(viaSet[0].autoReview, true)
  assert.deepEqual(viaSet[0].comments.map((comment) => comment.autoReview), [true, false])

  // buildTimeline wraps analysis collections into Sets before calling
  // buildThreads; this used to throw "(options.autoReviewAuthors ?? []).map
  // is not a function" on every real manager.detail() call.
  const analysis = analyzeAutoReviews([
    restReview({ id: 1, author: 'review-bot', body: MARKER_456_CLEAN }),
  ], { headSha: 'def456abc123' })
  const result = buildTimeline({ prAuthor: 'octo-dev', reviews: [], issueComments: [], reviewComments: comments, analysis })
  assert.equal(result.counts.threads, 1)
  assert.equal(result.timeline[0].autoReview, true)
  assert.deepEqual(result.timeline[0].comments.map((comment) => comment.autoReview), [true, false])
})

test('buildTimeline: human reviews, issue comments, auto-review exclusion and ordering', () => {
  const prAuthor = 'octo-dev'
  const reviews = [
    // Auto-review summaries (marker + legacy) are excluded from the human timeline.
    restReview({ id: 1, author: 'review-bot', state: 'COMMENTED', body: MARKER_456_CLEAN, submittedAt: '2026-12-28T10:00:00Z' }),
    restReview({ id: 2, author: 'review-bot', state: 'APPROVED', body: LEGACY_456_APPROVAL, submittedAt: '2026-12-28T11:00:00Z' }),
    // Empty COMMENTED review is omitted.
    restReview({ id: 3, author: 'octo-dev', state: 'COMMENTED', body: '', submittedAt: '2026-12-28T09:00:00Z' }),
    // Empty APPROVED review is included (approval without body).
    restReview({ id: 4, author: 'human-approver', state: 'APPROVED', body: '', submittedAt: '2026-12-28T12:00:00Z' }),
    // Empty CHANGES_REQUESTED review is included.
    restReview({ id: 5, author: 'human-requester', state: 'CHANGES_REQUESTED', body: '', submittedAt: '2026-12-28T08:00:00Z' }),
    // Empty DISMISSED review is omitted.
    restReview({ id: 6, author: 'alice-dev', state: 'DISMISSED', body: '', submittedAt: '2026-12-28T07:00:00Z' }),
    // Non-empty COMMENTED review is included.
    restReview({ id: 7, author: 'human-reviewer', state: 'COMMENTED', body: 'Looks good overall.', submittedAt: '2026-12-28T13:00:00Z' }),
  ]
  const issueComments = [
    restIssueComment({ id: 100, author: 'alice-dev', body: 'LGTM', createdAt: '2026-12-28T06:35:16Z' }),
    restIssueComment({ id: 101, author: 'octo-dev', body: 'Thanks!', createdAt: '2026-12-28T06:40:00Z' }),
  ]
  const reviewComments = [
    restReviewComment({ id: 200, author: 'review-bot', body: '**P1** — root', createdAt: '2026-12-28T06:35:20Z', reviewId: 900 }),
    restReviewComment({ id: 201, author: 'octo-dev', body: 'Fixed', createdAt: '2026-12-28T06:36:00Z', inReplyToId: 200 }),
  ]
  const result = buildTimeline({ prAuthor, reviews, issueComments, reviewComments })
  assert.equal(result.counts.issueComments, 2)
  assert.equal(result.counts.humanReviews, 3) // ids 4 (APPROVED empty), 5 (CHANGES_REQUESTED empty), 7 (non-empty)
  assert.equal(result.counts.threads, 1)
  assert.equal(result.counts.inlineComments, 2)
  assert.equal(result.timeline.length, 2 + 3 + 1)
  assert.deepEqual(
    result.timeline.map((entry) => `${entry.kind}:${entry.id}`),
    [
      'issue:issue-100', // 06:35:16
      'thread:200', // 06:35:20
      'issue:issue-101', // 06:40:00
      'review:review-5', // 08:00:00
      'review:review-4', // 12:00:00
      'review:review-7', // 13:00:00
    ],
  )
  const issue = result.timeline[0]
  assert.deepEqual(issue, {
    kind: 'issue',
    id: 'issue-100',
    author: 'alice-dev',
    authorType: 'human',
    body: 'LGTM',
    createdAt: '2026-12-28T06:35:16Z',
    url: 'https://github.com/acme/widget/pull/455#issuecomment-100',
  })
  const approval = result.timeline.find((entry) => entry.id === 'review-4')
  assert.deepEqual(approval, {
    kind: 'review',
    id: 'review-4',
    author: 'human-approver',
    authorType: 'human',
    state: 'APPROVED',
    body: '',
    createdAt: '2026-12-28T12:00:00Z',
    url: 'https://github.com/acme/widget/pull/466#pullrequestreview-4',
  })
  const thread = result.timeline.find((entry) => entry.kind === 'thread')
  assert.equal(thread.autoReview, true)
  assert.deepEqual(thread.comments.map((comment) => [comment.author, comment.authorType, comment.autoReview, comment.isReply]), [
    ['review-bot', 'human', true, false],
    ['octo-dev', 'self', false, true],
  ])
})

test('buildTimeline ties keep issue -> review -> thread order', () => {
  const stamp = '2026-12-30T00:00:00Z'
  const result = buildTimeline({
    prAuthor: 'octo-dev',
    reviews: [restReview({ id: 1, author: 'human', state: 'COMMENTED', body: 'review body', submittedAt: stamp })],
    issueComments: [restIssueComment({ id: 2, author: 'human', body: 'issue body', createdAt: stamp })],
    reviewComments: [restReviewComment({ id: 3, author: 'human', body: 'thread body', createdAt: stamp })],
  })
  assert.deepEqual(result.timeline.map((entry) => entry.kind), ['issue', 'review', 'thread'])
})

test('timeline prefers REST html_url (github.com) over the api.github.com url field', () => {
  const result = buildTimeline({
    prAuthor: 'octo-dev',
    reviews: [{
      id: 3,
      user: { login: 'human-reviewer' },
      state: 'COMMENTED',
      body: 'review body',
      submitted_at: '2026-12-28T00:00:00Z',
      url: 'https://api.github.com/repos/o/r/pulls/1/reviews/3',
      html_url: 'https://github.com/o/r/pull/1#pullrequestreview-3',
    }],
    issueComments: [{
      id: 1,
      user: { login: 'alice-dev' },
      body: 'LGTM',
      created_at: '2026-12-28T00:00:01Z',
      url: 'https://api.github.com/repos/o/r/issues/comments/1',
      html_url: 'https://github.com/o/r/pull/1#issuecomment-1',
    }],
    reviewComments: [{
      id: 2,
      user: { login: 'human-reviewer' },
      body: 'inline body',
      created_at: '2026-12-28T00:00:02Z',
      path: 'a.py',
      line: 1,
      original_line: 1,
      pull_request_review_id: 3,
      url: 'https://api.github.com/repos/o/r/pulls/comments/2',
      html_url: 'https://github.com/o/r/pull/1#discussion_r2',
    }],
  })
  assert.equal(result.timeline[0].url, 'https://github.com/o/r/pull/1#pullrequestreview-3')
  assert.equal(result.timeline[1].url, 'https://github.com/o/r/pull/1#issuecomment-1')
  assert.equal(result.timeline[2].url, 'https://github.com/o/r/pull/1#discussion_r2')
  assert.equal(result.timeline[2].comments[0].url, 'https://github.com/o/r/pull/1#discussion_r2')
  // Already-normalized review objects only carry `url`, which is then kept.
  const normalized = buildTimeline({
    prAuthor: 'octo-dev',
    reviews: [],
    issueComments: [],
    reviewComments: [],
    analysis: {
      reviews: [{ id: '9', author: 'human', state: 'COMMENTED', body: 'hi', submittedAt: '2026-12-28T00:00:00Z', url: 'https://github.com/o/r/pull/1#pullrequestreview-9', autoReview: false }],
      autoReviewAuthors: [],
      autoReviewReviewIds: [],
    },
  })
  assert.equal(normalized.timeline[0].url, 'https://github.com/o/r/pull/1#pullrequestreview-9')
})

/* --------------------------------------------------------------------------
 * Grouping, sorting, summary
 * ------------------------------------------------------------------------ */

function listItem({ repo = 'acme/widget', number = 1, status = 'ready', state = 'open', updatedAt = '2026-12-28T00:00:00Z', ci = { state: 'pass' }, autoReview = {}, ...rest } = {}) {
  const [repoOwner, repoName] = repo.split('/')
  return {
    id: `${repo}#${number}`,
    repo,
    repoOwner,
    repoName,
    number,
    title: `PR ${number}`,
    url: `https://github.com/${repo}/pull/${number}`,
    state,
    draft: status === 'draft',
    merged: status === 'merged',
    status,
    author: 'octo-dev',
    baseRef: 'main',
    headRef: 'branch',
    headSha: 'abc123',
    createdAt: '2026-12-01T00:00:00Z',
    updatedAt,
    mergedAt: status === 'merged' ? updatedAt : null,
    ci,
    autoReview,
    ...rest,
  }
}

test('sortPullRequests: status order, updatedAt desc, number desc', () => {
  const items = [
    listItem({ number: 1, status: 'closed', updatedAt: '2026-12-30T00:00:00Z' }),
    listItem({ number: 2, status: 'merged', updatedAt: '2026-12-29T00:00:00Z' }),
    listItem({ number: 3, status: 'draft', updatedAt: '2026-12-28T00:00:00Z' }),
    listItem({ number: 4, status: 'ready', updatedAt: '2026-12-27T00:00:00Z' }),
    listItem({ number: 5, status: 'ready', updatedAt: '2026-12-30T00:00:00Z' }),
    listItem({ number: 6, status: 'ready', updatedAt: '2026-12-30T00:00:00Z' }),
    listItem({ number: 7, status: 'draft', updatedAt: '2026-12-30T00:00:00Z' }),
    listItem({ number: 8, status: 'merged', updatedAt: '2026-12-30T00:00:00Z' }),
    listItem({ number: 9, status: 'closed', updatedAt: '2026-12-30T00:00:00Z' }),
  ]
  assert.deepEqual(sortPullRequests(items).map((item) => item.number), [6, 5, 4, 7, 3, 8, 2, 9, 1])
  // Equal updatedAt falls back to number descending.
  const tiedNumbers = [listItem({ number: 10, status: 'ready' }), listItem({ number: 11, status: 'ready' })]
  assert.deepEqual(sortPullRequests(tiedNumbers).map((item) => item.number), [11, 10])
  // Fully tied entries keep their input order (stable sort).
  const tied = [
    listItem({ number: 12, status: 'ready', title: 'first' }),
    listItem({ number: 12, status: 'ready', title: 'second' }),
  ]
  assert.deepEqual(sortPullRequests(tied).map((item) => item.title), ['first', 'second'])
})

test('groupPullRequests: openCount desc, latest updatedAt desc, repo asc; item order inside', () => {
  const items = [
    listItem({ repo: 'z/repo', number: 1, status: 'closed', state: 'closed', updatedAt: '2026-12-20T00:00:00Z' }),
    listItem({ repo: 'a/repo', number: 2, status: 'merged', state: 'closed', updatedAt: '2026-12-20T00:00:00Z' }),
    listItem({ repo: 'm/repo', number: 3, status: 'ready', state: 'open', updatedAt: '2026-12-10T00:00:00Z' }),
    listItem({ repo: 'm/repo', number: 4, status: 'draft', state: 'open', updatedAt: '2026-12-11T00:00:00Z' }),
    listItem({ repo: 'm/repo', number: 5, status: 'closed', state: 'closed', updatedAt: '2026-12-12T00:00:00Z' }),
    listItem({ repo: 'm/repo', number: 6, status: 'merged', state: 'closed', updatedAt: '2026-12-13T00:00:00Z' }),
    listItem({ repo: 'b/repo', number: 7, status: 'ready', state: 'open', updatedAt: '2026-12-25T00:00:00Z' }),
  ]
  const groups = groupPullRequests(items)
  // m/repo has openCount 2; b/repo openCount 1 (updated later than a/repo? a/repo openCount 0).
  // openCount 1: b/repo (12-25). openCount 0 tie: a/repo and z/repo both (12-20) -> repo name asc.
  assert.deepEqual(groups.map((group) => [group.repo, group.count, group.openCount, group.updatedAt]), [
    ['m/repo', 4, 2, '2026-12-13T00:00:00Z'],
    ['b/repo', 1, 1, '2026-12-25T00:00:00Z'],
    ['a/repo', 1, 0, '2026-12-20T00:00:00Z'],
    ['z/repo', 1, 0, '2026-12-20T00:00:00Z'],
  ])
  assert.deepEqual(groups[0].pullRequests.map((item) => item.number), [3, 4, 6, 5])
})

test('summarizePullRequests counts open PRs only for blocking/gate/ciFailed/ciPending', () => {
  const items = [
    listItem({ number: 1, status: 'ready', state: 'open', ci: { state: 'fail' }, autoReview: { blocking: true, gate: false } }),
    listItem({ number: 2, status: 'draft', state: 'open', ci: { state: 'pending' }, autoReview: { blocking: false, gate: true } }),
    listItem({ number: 3, status: 'merged', state: 'closed', ci: { state: 'fail' }, autoReview: { blocking: true, gate: true } }),
    listItem({ number: 4, status: 'closed', state: 'closed', ci: { state: 'pending' }, autoReview: { blocking: true } }),
    listItem({ number: 5, status: 'ready', state: 'open', ci: { state: 'pass' }, autoReview: { blocking: false, gate: false } }),
  ]
  assert.deepEqual(summarizePullRequests(items), {
    total: 5,
    open: 3,
    ready: 2,
    draft: 1,
    merged: 1,
    closed: 1,
    blocking: 1,
    gate: 1,
    ciFailed: 1,
    ciPending: 1,
  })
  assert.deepEqual(summarizePullRequests([]), {
    total: 0, open: 0, ready: 0, draft: 0, merged: 0, closed: 0, blocking: 0, gate: 0, ciFailed: 0, ciPending: 0,
  })
})

/* --------------------------------------------------------------------------
 * Token discovery
 * ------------------------------------------------------------------------ */

test('parseGhHostsToken handles gh hosts.yml variants', () => {
  assert.equal(parseGhHostsToken('github.com:\n    oauth_token: gho_abc123\n    user: octo-dev\n'), 'gho_abc123')
  assert.equal(parseGhHostsToken("'github.com':\n  oauth_token: 'gho_quoted'\n"), 'gho_quoted')
  assert.equal(parseGhHostsToken('github.com:\n  oauth_token: gho_with_comment # note\n'), 'gho_with_comment')
  assert.equal(parseGhHostsToken('github.com: {oauth_token: gho_inline, user: octo-dev}\n'), 'gho_inline')
  assert.equal(parseGhHostsToken('other.example.com:\n  oauth_token: nope\ngithub.com:\n  user: octo-dev\n'), null)
  assert.equal(parseGhHostsToken('github.com:\n  oauth_token: ""\n'), null)
  // Another host's token is ignored even if it appears before github.com.
  assert.equal(parseGhHostsToken('gitlab.com:\n  oauth_token: glpat-nope\ngithub.com:\n  oauth_token: gho_right\n'), 'gho_right')
})

test('parseGitCredentialsToken extracts the password of the github.com entry', () => {
  assert.equal(parseGitCredentialsToken('https://octo-dev:ghp_secret@github.com\n'), 'ghp_secret')
  assert.equal(parseGitCredentialsToken('https://user:pass@gitlab.com\nhttps://octo-dev:ghp_right@github.com\n'), 'ghp_right')
  assert.equal(parseGitCredentialsToken('https://ghp_bare@github.com\n'), 'ghp_bare')
  assert.equal(parseGitCredentialsToken('https://octo-dev:ghp_enc%2Foded@github.com\n'), 'ghp_enc/oded')
  assert.equal(parseGitCredentialsToken('https://octo-dev:ghp_port@github.com:443/\n'), 'ghp_port')
  assert.equal(parseGitCredentialsToken('https://octo-dev:ghp_other@notgithub.com\n'), null)
  assert.equal(parseGitCredentialsToken(''), null)
})

test('discoverToken precedence: explicit token > GH_TOKEN > GITHUB_TOKEN > gh hosts > git-credentials', async () => {
  const readCalls = []
  const readFile = async (filePath) => {
    readCalls.push(filePath)
    if (filePath.endsWith('.config/gh/hosts.yml')) return 'github.com:\n  oauth_token: gho_hosts\n'
    if (filePath.endsWith('.git-credentials')) return 'https://octo-dev:ghp_creds@github.com\n'
    throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
  }
  const options = { env: { GH_TOKEN: 'env-gh', GITHUB_TOKEN: 'env-github' }, home: '/home/tester', readFile }
  assert.equal(await discoverToken({ ...options, token: 'explicit-token' }), 'explicit-token')
  assert.equal(readCalls.length, 0)
  assert.equal(await discoverToken(options), 'env-gh')
  assert.equal(await discoverToken({ ...options, env: { GITHUB_TOKEN: 'env-github' } }), 'env-github')
  assert.equal(await discoverToken({ ...options, env: { GH_TOKEN: '  ', GITHUB_TOKEN: '' } }), 'gho_hosts')
  assert.ok(readCalls.includes('/home/tester/.config/gh/hosts.yml'))
  assert.equal(await discoverToken({ ...options, env: {}, readFile: async (filePath) => {
    if (filePath.endsWith('.git-credentials')) return 'https://octo-dev:ghp_creds@github.com\n'
    throw new Error('ENOENT')
  } }), 'ghp_creds')
})

test('discoverToken tolerates missing/unreadable files and throws github_no_token without leaking secrets', async () => {
  const readFile = async () => {
    throw Object.assign(new Error('EACCES'), { code: 'EACCES' })
  }
  await assert.rejects(
    () => discoverToken({ env: {}, home: '/home/nobody', readFile }),
    (error) => {
      assert.ok(error instanceof GitHubError)
      assert.equal(error.status, 401)
      assert.equal(error.code, 'github_no_token')
      assert.match(error.message, /No GitHub token found/)
      assert.equal(error.message.includes('ghp_'), false)
      return true
    },
  )
  // Sync readFile is also supported.
  const token = await discoverToken({
    env: {},
    home: '/home/sync',
    readFile: (filePath) => {
      if (filePath.endsWith('.git-credentials')) return 'https://octo-dev:ghp_sync@github.com\n'
      throw new Error('ENOENT')
    },
  })
  assert.equal(token, 'ghp_sync')
})

test('discoverToken falls back to the real home directory for empty home values', async () => {
  const seen = []
  await assert.rejects(
    () => discoverToken({
      env: {},
      home: '   ',
      readFile: (filePath) => {
        seen.push(filePath)
        throw new Error('ENOENT')
      },
    }),
    (error) => error instanceof GitHubError && error.code === 'github_no_token',
  )
  assert.deepEqual(seen, [
    path.join(os.homedir(), '.config', 'gh', 'hosts.yml'),
    path.join(os.homedir(), '.git-credentials'),
  ])
})

/* --------------------------------------------------------------------------
 * GitHubManager.list
 * ------------------------------------------------------------------------ */

test('list builds the full payload, applies status/CI/auto-review, grouping and summary', async () => {
  resetIds()
  const mkContexts = (nodes, totalCount) => ({ totalCount: totalCount ?? nodes.length, nodes })
  const passNodes = [checkRun('build', 'SUCCESS'), checkRun('pre-commit', 'SUCCESS'), checkRun('integration', 'SUCCESS'), checkRun('deploy', 'SKIPPED')]
  const prs = [
    graphqlPr({
      number: 466,
      title: 'Draft stream',
      draft: true,
      head: 'abc123def4560000000000000000000000000001',
      updatedAt: '2026-12-28T17:15:56Z',
      contexts: mkContexts(passNodes),
      reviews: [
        gqlReview({ body: MARKER_466_ROUND1, submittedAt: '2026-12-28T16:50:40Z', url: 'r1' }),
        gqlReview({ body: MARKER_466_ROUND2, submittedAt: '2026-12-28T17:10:32Z', url: 'r2' }),
        gqlReview({ body: MARKER_466_ROUND3, submittedAt: '2026-12-28T17:15:56Z', url: 'r3' }),
      ],
    }),
    graphqlPr({
      number: 456,
      title: 'Clean PR',
      head: 'def456abc1230000000000000000000000000002',
      updatedAt: '2026-12-30T08:18:11Z',
      contexts: mkContexts(passNodes),
      reviews: [
        gqlReview({ body: LEGACY_456_APPROVAL, state: 'APPROVED', submittedAt: '2026-12-30T07:53:54Z', url: 'legacy' }),
        gqlReview({ body: MARKER_456_CLEAN, state: 'APPROVED', submittedAt: '2026-12-30T08:18:11Z', url: 'clean' }),
      ],
    }),
    graphqlPr({
      number: 460,
      title: 'Pending and gated',
      head: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      updatedAt: '2026-12-30T07:00:00Z',
      contexts: mkContexts([checkRun('build', 'SUCCESS'), checkRun('deploy', 'SUCCESS', 'IN_PROGRESS')]),
      reviews: [
        gqlReview({
          body: '<!-- dsh-auto-review v2 · round 1/3 · verdict gate · commit aaaaaaaaaaaa · findings 0 blocking/0 nit · score 90/100 -->\n\n**Merge verdict: gate — nothing semantic blocking; the repository gate fails.**\n\nFindings: 0 blocking · 0 nit',
          submittedAt: '2026-12-30T06:00:00Z',
          url: 'gate',
        }),
      ],
    }),
    graphqlPr({
      number: 450,
      title: 'Merged with red CI',
      state: 'MERGED',
      merged: true,
      head: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      updatedAt: '2026-12-29T00:00:00Z',
      contexts: mkContexts([checkRun('build', 'FAILURE')]),
      reviews: [gqlReview({ author: 'human', body: 'LGTM', submittedAt: '2026-12-29T00:00:00Z' })],
    }),
    graphqlPr({
      number: 440,
      title: 'Closed without checks',
      state: 'CLOSED',
      head: 'cccccccccccccccccccccccccccccccccccccccc',
      updatedAt: '2026-12-30T00:00:00Z',
    }),
    graphqlPr({
      repo: 'octo-dev/widget',
      number: 5,
      title: 'Fork draft',
      draft: true,
      head: 'dddddddddddddddddddddddddddddddddddddddd',
      updatedAt: '2026-12-20T00:00:00Z',
      contexts: mkContexts([checkRun('build', 'SUCCESS')]),
    }),
    graphqlPr({
      repo: 'acme/gadget',
      number: 12,
      title: 'Stale auto-review',
      head: 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee',
      updatedAt: '2026-12-31T00:00:00Z',
      contexts: mkContexts([checkRun('build', 'SUCCESS')]),
      reviews: [
        gqlReview({
          body: '<!-- dsh-auto-review v2 · round 1/3 · verdict clean · commit deadbeef1234 · findings 0 blocking/0 nit · score 80/100 -->\n\n**Merge verdict: no blocking findings — ready to merge.**',
          submittedAt: '2026-12-30T00:00:00Z',
          url: 'stale',
        }),
      ],
    }),
    graphqlPr({
      repo: 'alice-dev/widget',
      number: 3,
      title: 'Merged in fork',
      state: 'MERGED',
      merged: true,
      head: 'ffffffffffffffffffffffffffffffffffffffff',
      updatedAt: '2026-12-01T00:00:00Z',
    }),
    graphqlPr({
      repo: 'other-org/widget',
      number: 4,
      title: 'Merged in fork 2',
      state: 'MERGED',
      merged: true,
      head: '1111111111111111111111111111111111111111',
      updatedAt: '2026-12-01T00:00:00Z',
    }),
  ]
  const { manager, calls } = makeManager({ prs })
  const payload = await manager.list()
  assert.equal(payload.ok, undefined)
  assert.deepEqual(Object.keys(payload), ['login', 'viewer', 'generatedAt', 'refreshMs', 'summary', 'groups', 'pullRequests', 'warnings'])
  assert.equal(payload.login, 'octo-dev')
  assert.equal(payload.viewer, 'octo-dev')
  assert.equal(payload.refreshMs, 300000)
  assert.equal(payload.warnings.length, 0)
  assert.match(payload.generatedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)

  // Auth header used the discovered token and the search query matches the contract.
  assert.equal(calls[0].pathname, '/user')
  assert.equal(calls[1].pathname, '/graphql')
  assert.equal(calls[0].headers.authorization, 'Bearer test-token')
  assert.equal(calls[1].headers.authorization, 'Bearer test-token')
  assert.equal(calls[1].body.variables.query, 'is:pr author:octo-dev sort:updated-desc')
  assert.match(calls[1].body.query, /statusCheckRollup/)
  assert.match(calls[1].body.query, /contexts\(first: 50\)/)
  assert.match(calls[1].body.query, /__typename/)
  assert.match(calls[1].body.query, /\.\.\. on CheckRun \{ name status conclusion \}/)
  assert.match(calls[1].body.query, /\.\.\. on StatusContext \{ context state \}/)
  assert.match(calls[1].body.query, /reviews\(last: 50\)/)
  assert.equal(calls.some((call) => call.url.includes('test-token')), false)

  assert.deepEqual(payload.summary, {
    total: 9,
    open: 5,
    ready: 3,
    draft: 2,
    merged: 3,
    closed: 1,
    blocking: 1,
    gate: 1,
    ciFailed: 0,
    ciPending: 1,
  })
  assert.deepEqual(payload.groups.map((group) => group.repo), [
    'acme/widget',
    'acme/gadget',
    'octo-dev/widget',
    'alice-dev/widget',
    'other-org/widget',
  ])
  assert.deepEqual(payload.groups.map((group) => [group.repo, group.count, group.openCount]), [
    ['acme/widget', 5, 3],
    ['acme/gadget', 1, 1],
    ['octo-dev/widget', 1, 1],
    ['alice-dev/widget', 1, 0],
    ['other-org/widget', 1, 0],
  ])
  assert.deepEqual(payload.pullRequests.map((pr) => pr.id), payload.groups.flatMap((group) => group.pullRequests.map((pr) => pr.id)))
  assert.deepEqual(payload.groups[0].pullRequests.map((pr) => pr.number), [456, 460, 466, 450, 440])

  // List item shape and values (#466).
  const pr466 = payload.pullRequests.find((pr) => pr.id === 'acme/widget#466')
  assert.deepEqual(Object.keys(pr466), [
    'id', 'repo', 'repoOwner', 'repoName', 'number', 'title', 'url', 'state', 'draft', 'merged',
    'status', 'author', 'baseRef', 'headRef', 'headSha', 'createdAt', 'updatedAt', 'mergedAt',
    'ci', 'autoReview',
  ])
  assert.equal(pr466.repoOwner, 'acme')
  assert.equal(pr466.repoName, 'widget')
  assert.equal(pr466.number, 466)
  assert.equal(pr466.url, 'https://github.com/acme/widget/pull/466')
  assert.equal(pr466.state, 'open')
  assert.equal(pr466.draft, true)
  assert.equal(pr466.merged, false)
  assert.equal(pr466.status, 'draft')
  assert.equal(pr466.author, 'octo-dev')
  assert.equal(pr466.baseRef, 'main')
  assert.equal(pr466.headRef, 'feature-branch')
  assert.equal(pr466.headSha, 'abc123def4560000000000000000000000000001')
  assert.equal(pr466.mergedAt, null)
  assert.deepEqual(pr466.ci, {
    state: 'pass',
    total: 4,
    passed: 3,
    failed: 0,
    pending: 0,
    skipped: 1,
    neutral: 0,
    checks: [
      { name: 'build', state: 'pass', raw: 'SUCCESS' },
      { name: 'pre-commit', state: 'pass', raw: 'SUCCESS' },
      { name: 'integration', state: 'pass', raw: 'SUCCESS' },
      { name: 'deploy', state: 'skipped', raw: 'SKIPPED' },
    ],
  })
  assert.equal(pr466.ci.checks.every((check) => !('url' in check) && !('app' in check)), true)
  assert.equal('body' in pr466.autoReview, false)
  assert.deepEqual(pr466.autoReview, {
    present: true,
    blocking: true,
    blockingCount: 1,
    nitCount: 0,
    score: 73,
    verdict: 'blockers',
    gate: false,
    stale: false,
    approved: false,
    commit: 'abc123def456',
    round: '3/3',
    reviewedAt: '2026-12-28T17:15:56Z',
    author: 'review-bot',
    url: 'r3',
    source: 'marker',
    state: 'COMMENTED',
  })

  // #456 clean + approved (latest marker wins over the earlier legacy approval).
  const pr456 = payload.pullRequests.find((pr) => pr.number === 456)
  assert.equal(pr456.status, 'ready')
  assert.equal(pr456.autoReview.verdict, 'clean')
  assert.equal(pr456.autoReview.score, 83)
  assert.equal(pr456.autoReview.approved, true)
  assert.equal(pr456.autoReview.blocking, false)
  assert.equal(pr456.autoReview.stale, false)
  assert.equal(pr456.autoReview.source, 'marker')
  assert.equal(pr456.autoReview.state, 'APPROVED')

  // #460 pending CI + gate verdict (blocking false, gate true).
  const pr460 = payload.pullRequests.find((pr) => pr.number === 460)
  assert.equal(pr460.ci.state, 'pending')
  assert.equal(pr460.ci.total, 2)
  assert.equal(pr460.autoReview.gate, true)
  assert.equal(pr460.autoReview.blocking, false)

  // #450 merged closes over red CI; auto-review absent because the review is human.
  const pr450 = payload.pullRequests.find((pr) => pr.number === 450)
  assert.equal(pr450.status, 'merged')
  assert.equal(pr450.merged, true)
  assert.equal(pr450.ci.state, 'fail')
  assert.equal(pr450.autoReview.present, false)
  assert.equal(pr450.autoReview.blocking, false)

  // #440 has no rollup at all -> CI none.
  const pr440 = payload.pullRequests.find((pr) => pr.number === 440)
  assert.equal(pr440.status, 'closed')
  assert.deepEqual(pr440.ci, {
    state: 'none', total: 0, passed: 0, failed: 0, pending: 0, skipped: 0, neutral: 0, checks: [],
  })

  // Stale auto-review flag on gadget #12.
  const pr12 = payload.pullRequests.find((pr) => pr.id === 'acme/gadget#12')
  assert.equal(pr12.autoReview.present, true)
  assert.equal(pr12.autoReview.stale, true)
  assert.equal(pr12.autoReview.verdict, 'clean')
  assert.equal(pr12.autoReview.blocking, false)
})

test('list warns once when GraphQL contexts are truncated', async () => {
  const nodes = Array.from({ length: 50 }, (_, index) => checkRun(`job-${index}`, 'SUCCESS'))
  const prs = [
    graphqlPr({ number: 7, contexts: { totalCount: 60, nodes } }),
    graphqlPr({ number: 8, contexts: { totalCount: 61, nodes: [checkRun('build', 'SUCCESS')] } }),
  ]
  const { manager } = makeManager({ prs })
  const payload = await manager.list()
  assert.equal(payload.warnings.length, 1)
  assert.match(payload.warnings[0], /CI counts are incomplete for 2 pull request\(s\)/)
  const pr7 = payload.pullRequests.find((pr) => pr.number === 7)
  assert.equal(pr7.ci.total, 50)
  assert.equal(pr7.ci.state, 'pass')
})

test('list paginates search, respects maxPullRequests cap, and honours config.login', async () => {
  const prs = Array.from({ length: 130 }, (_, index) => graphqlPr({
    number: index + 1,
    updatedAt: new Date(Date.UTC(2026, 11, 30) - index * 60000).toISOString(),
  }))
  const { manager, calls } = makeManager({ config: { login: 'otheruser', maxPullRequests: 200 }, prs })
  const payload = await manager.list()
  assert.equal(payload.login, 'otheruser')
  assert.equal(payload.viewer, 'octo-dev')
  assert.equal(payload.pullRequests.length, 130)
  assert.equal(payload.summary.total, 130)
  const graphqlCalls = calls.filter((call) => call.pathname === '/graphql')
  assert.equal(graphqlCalls.length, 2)
  assert.equal(graphqlCalls[0].body.variables.first === 100, true)
  assert.equal(graphqlCalls[0].body.variables.after, null)
  assert.equal(graphqlCalls[1].body.variables.first, 100)
  assert.equal(graphqlCalls[1].body.variables.after, '100')
  assert.equal(graphqlCalls[0].body.variables.query, 'is:pr author:otheruser sort:updated-desc')

  const capped = makeManager({ config: { maxPullRequests: 25 }, prs })
  const cappedPayload = await capped.manager.list()
  assert.equal(cappedPayload.pullRequests.length, 25)
  assert.equal(cappedPayload.summary.total, 25)
  const cappedCalls = capped.calls.filter((call) => call.pathname === '/graphql')
  assert.equal(cappedCalls.length, 1)
  assert.equal(cappedCalls[0].body.variables.first, 25)
  // Stable sort: newest updatedAt first, so the first 25 PRs are retained.
  assert.deepEqual(cappedPayload.pullRequests.map((pr) => pr.number).slice(0, 3), [1, 2, 3])
})

test('list skips non-PullRequest search nodes and tolerates missing fields', async () => {
  const prs = [
    { __typename: 'Issue', number: 1 },
    graphqlPr({ number: 2, title: '', reviews: undefined, commits: undefined }),
  ]
  const { manager } = makeManager({ prs })
  const payload = await manager.list()
  assert.equal(payload.pullRequests.length, 1)
  const item = payload.pullRequests[0]
  assert.equal(item.number, 2)
  assert.equal(item.title, '')
  assert.equal(item.ci.state, 'none')
  assert.equal(item.autoReview.present, false)
  assert.equal(item.url, 'https://github.com/acme/widget/pull/2')
})

test('list warns when the PR cap or the 50-review list window truncates data', async () => {
  const prs = [1, 2, 3, 4, 5].map((number) => graphqlPr({ number }))
  prs[0].reviews.totalCount = 60
  const { manager } = makeManager({ config: { maxPullRequests: 3 }, prs })
  const payload = await manager.list()
  assert.equal(payload.pullRequests.length, 3)
  assert.equal(payload.summary.total, 3)
  assert.ok(payload.warnings.some((warning) => /^Showing 3 of 5 pull requests; raise maxPullRequests/.test(warning)), payload.warnings.join('\n'))
  assert.ok(payload.warnings.some((warning) => /^Auto-review summaries are incomplete for 1 pull request\(s\): more than 50 reviews/.test(warning)), payload.warnings.join('\n'))
})

test('snapshot: persists list/detail, serves them offline, and never writes the token', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-github-prs-snap-'))
  const file = path.join(dir, 'nested', 'snapshot.json')
  try {
    const fx = detailFixture466()
    const { manager } = makeManager({
      config: { snapshotFile: file },
      prs: [graphqlPr({ number: 466 })],
      detailFixtures: [fx],
      snapshot: true,
    })
    const list = await manager.list()
    assert.equal(list.pullRequests[0].id, 'acme/widget#466')
    const detail = await manager.detail({ repo: 'acme/widget', number: 466 })
    assert.equal(detail.pullRequest.id, 'acme/widget#466')

    assert.equal(fs.existsSync(file), true)
    const raw = fs.readFileSync(file, 'utf8')
    assert.equal(raw.includes('test-token'), false)
    assert.equal(raw.includes('authorization'), false)
    const stored = JSON.parse(raw)
    assert.equal(stored.version, 1)
    assert.equal(stored.login, 'octo-dev')
    assert.ok(stored.list)
    assert.ok(stored.details['acme/widget#466'])

    // A fresh manager with a fetch that must not run serves both snapshots.
    const offlineFetch = createFetch(async () => { throw new Error('snapshot read must not touch the network') })
    const offline = new GitHubManager({
      config: resolveConfig({ login: 'octo-dev', snapshotFile: file }),
      fetchImpl: offlineFetch.fetchImpl,
      token: 'test-token',
      snapshot: true,
    })
    const snapList = await offline.listSnapshot()
    assert.equal(snapList.payload.login, 'octo-dev')
    assert.deepEqual(snapList.payload.pullRequests.map((pr) => pr.id), ['acme/widget#466'])
    const snapDetail = await offline.detailSnapshot({ repo: 'acme/widget', number: 466 })
    assert.equal(snapDetail.payload.pullRequest.id, 'acme/widget#466')

    // A different tracked account never reads another account's snapshot.
    const other = new GitHubManager({
      config: resolveConfig({ login: 'someone-else', snapshotFile: file }),
      fetchImpl: offlineFetch.fetchImpl,
      token: 'test-token',
      snapshot: true,
    })
    assert.equal(await other.listSnapshot(), null)
    assert.equal(await other.detailSnapshot({ repo: 'acme/widget', number: 466 }), null)

    // Corrupt files are ignored rather than breaking the page.
    fs.writeFileSync(file, '{not json')
    const corrupt = new GitHubManager({
      config: resolveConfig({ login: 'octo-dev', snapshotFile: file }),
      fetchImpl: offlineFetch.fetchImpl,
      token: 'test-token',
      snapshot: true,
    })
    assert.equal(await corrupt.listSnapshot(), null)
    assert.equal(await corrupt.detailSnapshot({ repo: 'acme/widget', number: 466 }), null)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('list: partial GraphQL errors with usable data produce a warning and a payload', async () => {
  const pr = graphqlPr({ number: 1 })
  const { manager } = makeManager({
    prs: [pr],
    handler: async (call) => {
      if (call.pathname === '/user') return { login: 'octo-dev' }
      return {
        data: { search: { issueCount: 1, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [pr] } },
        errors: [{ message: 'something minor went wrong' }],
      }
    },
  })
  const payload = await manager.list()
  assert.equal(payload.pullRequests.length, 1)
  assert.equal(payload.warnings.length, 1)
  assert.match(payload.warnings[0], /partial errors: something minor went wrong/)
})

/* --------------------------------------------------------------------------
 * GitHubManager.detail
 * ------------------------------------------------------------------------ */

function detailFixture466() {
  const review1 = restReview({ id: 6533509228, author: 'review-bot', state: 'COMMENTED', body: MARKER_466_ROUND1, submittedAt: '2026-12-28T16:50:40Z' })
  const review2 = restReview({ id: 6533510274, author: 'review-bot', state: 'COMMENTED', body: '', submittedAt: '2026-12-28T16:50:45Z' })
  const review3 = restReview({ id: 6533664181, author: 'octo-dev', state: 'COMMENTED', body: '', submittedAt: '2026-12-28T17:02:31Z' })
  const review4 = restReview({ id: 6533771648, author: 'review-bot', state: 'COMMENTED', body: MARKER_466_ROUND2, submittedAt: '2026-12-28T17:10:32Z' })
  const review5 = restReview({ id: 6533838608, author: 'review-bot', state: 'COMMENTED', body: MARKER_466_ROUND3, submittedAt: '2026-12-28T17:15:56Z' })
  return {
    pr: restPr({
      number: 466,
      draft: true,
      head: 'abc123def4560000000000000000000000000001',
      body: '# Draft stream\nPR description',
    }),
    checkRuns: [
      restCheckRun({ name: 'deploy', conclusion: 'skipped' }),
      restCheckRun({ name: 'build', conclusion: 'success' }),
      restCheckRun({ name: 'pre-commit', conclusion: 'success' }),
      restCheckRun({ name: 'integration', conclusion: 'success' }),
    ],
    statuses: [],
    reviews: [review1, review2, review3, review4, review5],
    reviewComments: [
      restReviewComment({
        id: 9000000001,
        author: 'review-bot',
        body: '**P1** — Pin the copy stream, not just the event\n\nDetails.',
        createdAt: '2026-12-28T16:50:45Z',
        path: 'tests/test_widget_pipeline.py',
        line: 444,
        originalLine: 390,
        reviewId: 6533510274,
      }),
      restReviewComment({
        id: 9000000002,
        author: 'octo-dev',
        body: 'Fixed in abc123def4: Pipeline.emit_batch() now enters runtime.stream.',
        createdAt: '2026-12-28T17:02:31Z',
        path: 'tests/test_widget_pipeline.py',
        line: 444,
        originalLine: 390,
        reviewId: 6533664181,
        inReplyToId: 9000000001,
      }),
    ],
    issueComments: [],
  }
}

test('detail for #466-like PR: CI, auto-review rounds, thread with self reply and counts', async () => {
  const fx = detailFixture466()
  const { manager, calls } = makeManager({ detailFixtures: [fx] })
  const detail = await manager.detail({ repo: 'acme/widget', number: 466 })
  assert.equal(detail.ok, undefined)
  assert.deepEqual(Object.keys(detail), ['generatedAt', 'pullRequest', 'ci', 'autoReview', 'timeline', 'counts', 'warnings'])
  assert.equal(detail.warnings.length, 0)

  // Requests: PR first, then check-runs/status/reviews/review comments/issue comments.
  assert.equal(calls.length, 6)
  assert.equal(calls[0].pathname, '/repos/acme/widget/pulls/466')
  assert.deepEqual(calls.slice(1).map((call) => call.pathname).sort(), [
    '/repos/acme/widget/commits/abc123def4560000000000000000000000000001/check-runs',
    '/repos/acme/widget/commits/abc123def4560000000000000000000000000001/status',
    '/repos/acme/widget/issues/466/comments',
    '/repos/acme/widget/pulls/466/comments',
    '/repos/acme/widget/pulls/466/reviews',
  ])

  const pr = detail.pullRequest
  assert.equal(pr.id, 'acme/widget#466')
  assert.equal(pr.status, 'draft')
  assert.equal(pr.draft, true)
  assert.equal(pr.body, '# Draft stream\nPR description')
  assert.equal(pr.additions, 86)
  assert.equal(pr.deletions, 20)
  assert.equal(pr.changedFiles, 2)
  assert.equal(pr.mergeable, true)
  assert.equal(pr.mergeableState, 'clean')
  assert.deepEqual(pr.labels, [])
  assert.equal(pr.ci, detail.ci)
  assert.equal(pr.autoReview.body, undefined)
  assert.equal(pr.autoReview.blocking, true)
  assert.deepEqual(Object.keys(pr), [
    'id', 'repo', 'repoOwner', 'repoName', 'number', 'title', 'url', 'state', 'draft', 'merged',
    'status', 'author', 'baseRef', 'headRef', 'headSha', 'createdAt', 'updatedAt', 'mergedAt',
    'ci', 'autoReview', 'body', 'additions', 'deletions', 'changedFiles', 'mergeable',
    'mergeableState', 'labels',
  ])

  assert.deepEqual(detail.ci, {
    state: 'pass',
    total: 4,
    passed: 3,
    failed: 0,
    pending: 0,
    skipped: 1,
    neutral: 0,
    checks: [
      {
        name: 'deploy', state: 'skipped', raw: 'SKIPPED', app: 'github-actions',
        url: 'https://github.com/actions/deploy',
      },
      {
        name: 'build', state: 'pass', raw: 'SUCCESS', app: 'github-actions',
        url: 'https://github.com/actions/build',
      },
      {
        name: 'pre-commit', state: 'pass', raw: 'SUCCESS', app: 'github-actions',
        url: 'https://github.com/actions/pre-commit',
      },
      {
        name: 'integration', state: 'pass', raw: 'SUCCESS', app: 'github-actions',
        url: 'https://github.com/actions/integration',
      },
    ],
  })

  assert.deepEqual(Object.keys(detail.autoReview), [
    'present', 'blocking', 'blockingCount', 'nitCount', 'score', 'verdict', 'gate', 'stale',
    'approved', 'commit', 'round', 'reviewedAt', 'author', 'url', 'source', 'state', 'body', 'rounds',
  ])
  assert.equal(detail.autoReview.present, true)
  assert.equal(detail.autoReview.blocking, true)
  assert.equal(detail.autoReview.blockingCount, 1)
  assert.equal(detail.autoReview.nitCount, 0)
  assert.equal(detail.autoReview.score, 73)
  assert.equal(detail.autoReview.verdict, 'blockers')
  assert.equal(detail.autoReview.round, '3/3')
  assert.equal(detail.autoReview.stale, false)
  assert.equal(detail.autoReview.approved, false)
  assert.equal(detail.autoReview.source, 'marker')
  assert.equal(detail.autoReview.author, 'review-bot')
  assert.equal(detail.autoReview.reviewedAt, '2026-12-28T17:15:56Z')
  assert.equal(detail.autoReview.url, 'https://github.com/acme/widget/pull/466#pullrequestreview-6533838608')
  assert.equal(detail.autoReview.body, MARKER_466_ROUND3)
  assert.equal(detail.autoReview.state, 'COMMENTED')
  assert.equal(detail.autoReview.rounds.length, 3)
  assert.deepEqual(detail.autoReview.rounds.map((round) => round.round), ['3/3', '2/3', '1/3'])
  assert.deepEqual(detail.autoReview.rounds.map((round) => round.blockingCount), [1, 1, 2])
  assert.deepEqual(detail.autoReview.rounds.map((round) => round.nitCount), [0, 1, 0])
  assert.deepEqual(detail.autoReview.rounds.map((round) => round.score), [73, 73, 61])
  assert.deepEqual(detail.autoReview.rounds.map((round) => round.state), ['COMMENTED', 'COMMENTED', 'COMMENTED'])
  assert.deepEqual(detail.autoReview.rounds.map((round) => round.source), ['marker', 'marker', 'marker'])
  assert.equal(detail.autoReview.rounds[2].body, MARKER_466_ROUND1)

  assert.deepEqual(detail.counts, {
    issueComments: 0,
    humanReviews: 0,
    threads: 1,
    inlineComments: 2,
    autoReviewRounds: 3,
    autoReviewBlocking: 1,
    total: 2,
  })
  assert.equal(detail.timeline.length, 1)
  assert.deepEqual(detail.timeline[0], {
    kind: 'thread',
    id: '9000000001',
    path: 'tests/test_widget_pipeline.py',
    line: 444,
    originalLine: 390,
    autoReview: true,
    createdAt: '2026-12-28T16:50:45Z',
    url: 'https://github.com/acme/widget/pull/466#discussion_r9000000001',
    diffHunk: '',
    comments: [
      {
        id: '9000000001',
        author: 'review-bot',
        authorType: 'human',
        body: '**P1** — Pin the copy stream, not just the event\n\nDetails.',
        createdAt: '2026-12-28T16:50:45Z',
        url: 'https://github.com/acme/widget/pull/466#discussion_r9000000001',
        autoReview: true,
        isReply: false,
      },
      {
        id: '9000000002',
        author: 'octo-dev',
        authorType: 'self',
        body: 'Fixed in abc123def4: Pipeline.emit_batch() now enters runtime.stream.',
        createdAt: '2026-12-28T17:02:31Z',
        url: 'https://github.com/acme/widget/pull/466#discussion_r9000000002',
        autoReview: false,
        isReply: true,
      },
    ],
  })
})

test('detail for #456-like PR: latest clean/approved marker, legacy round kept in rounds, human-only timeline', async () => {
  resetIds()
  const fx = {
    pr: restPr({
      number: 456,
      title: 'Clean PR',
      draft: false,
      head: 'def456abc1230000000000000000000000000002',
      labels: [{ name: 'bug', color: 'd73a4a', description: 'ignored' }],
    }),
    checkRuns: [
      restCheckRun({ name: 'build', conclusion: 'success' }),
      restCheckRun({ name: 'deploy', conclusion: 'skipped' }),
    ],
    statuses: [restStatus({ context: 'legacy/ci', state: 'success' })],
    reviews: [
      restReview({ id: 11, author: 'human-reviewer', state: 'COMMENTED', body: 'Looks good.', submittedAt: '2026-12-20T00:00:00Z' }),
      restReview({ id: 12, author: 'human-approver', state: 'APPROVED', body: '', submittedAt: '2026-12-21T00:00:00Z' }),
      restReview({ id: 13, author: 'octo-dev', state: 'COMMENTED', body: '', submittedAt: '2026-12-22T00:00:00Z' }),
      restReview({ id: 14, author: 'alice-dev', state: 'DISMISSED', body: '', submittedAt: '2026-12-23T00:00:00Z' }),
      restReview({ id: 15, author: 'review-bot', state: 'COMMENTED', body: MARKER_466_ROUND1, submittedAt: '2026-12-24T00:00:00Z' }),
      restReview({ id: 16, author: 'review-bot', state: 'APPROVED', body: LEGACY_456_APPROVAL, submittedAt: '2026-12-29T00:00:00Z' }),
      restReview({ id: 17, author: 'review-bot', state: 'APPROVED', body: MARKER_456_CLEAN, submittedAt: '2026-12-30T00:00:00Z' }),
    ],
    reviewComments: [],
    issueComments: [restIssueComment({ id: 500, author: 'alice-dev', body: 'LGTM', createdAt: '2026-12-25T00:00:00Z' })],
  }
  const { manager } = makeManager({ detailFixtures: [fx] })
  const detail = await manager.detail({ repo: 'acme/widget', number: 456 })
  assert.equal(detail.pullRequest.status, 'ready')
  assert.deepEqual(detail.pullRequest.labels, [{ name: 'bug', color: 'd73a4a' }])

  // check-runs then status contexts.
  assert.equal(detail.ci.total, 3)
  assert.equal(detail.ci.passed, 2)
  assert.equal(detail.ci.skipped, 1)
  assert.equal(detail.ci.state, 'pass')
  const statusRow = detail.ci.checks.find((check) => check.name === 'legacy/ci')
  assert.deepEqual(statusRow, {
    name: 'legacy/ci',
    state: 'pass',
    raw: 'SUCCESS',
    app: 'github-actions[bot]',
    url: 'https://ci.example/legacy/ci',
  })

  // Latest is the marker approval at the current head.
  assert.equal(detail.autoReview.source, 'marker')
  assert.equal(detail.autoReview.verdict, 'clean')
  assert.equal(detail.autoReview.blocking, false)
  assert.equal(detail.autoReview.score, 83)
  assert.equal(detail.autoReview.approved, true)
  assert.equal(detail.autoReview.state, 'APPROVED')
  assert.equal(detail.autoReview.stale, false)
  assert.equal(detail.autoReview.commit, 'def456abc123')
  assert.equal(detail.autoReview.rounds.length, 3)
  assert.deepEqual(detail.autoReview.rounds.map((round) => round.source), ['marker', 'legacy', 'marker'])
  assert.deepEqual(detail.autoReview.rounds.map((round) => round.verdict), ['clean', 'clean', 'blockers'])
  assert.deepEqual(detail.autoReview.rounds.map((round) => round.approved), [true, true, false])
  // The legacy approval names an older commit -> stale relative to current head.
  assert.equal(detail.autoReview.rounds[1].stale, true)
  assert.equal(detail.autoReview.rounds[1].commit, 'feedfacecafe')
  assert.equal(detail.autoReview.rounds[0].stale, false)

  // Human timeline: non-empty COMMENTED, empty APPROVED, LGTM issue comment.
  // Auto-review summaries, empty COMMENTED, empty DISMISSED and self empty COMMENTED omitted.
  assert.equal(detail.counts.issueComments, 1)
  assert.equal(detail.counts.humanReviews, 2)
  assert.equal(detail.counts.threads, 0)
  assert.equal(detail.counts.inlineComments, 0)
  assert.equal(detail.counts.autoReviewRounds, 3)
  assert.equal(detail.counts.autoReviewBlocking, 0)
  assert.equal(detail.counts.total, 3)
  assert.deepEqual(detail.timeline.map((entry) => `${entry.kind}:${entry.id}`), [
    'review:review-11',
    'review:review-12',
    'issue:issue-500',
  ])
  assert.equal(detail.timeline[1].body, '')
  assert.equal(detail.timeline[1].state, 'APPROVED')
})

test('detail paginates reviews, review comments, issue comments and check runs', async () => {
  resetIds()
  const markerIndexes = new Set([0, 1, 2])
  const reviews = Array.from({ length: 220 }, (_, index) => restReview({
    id: 1000 + index,
    author: index < 3 ? 'review-bot' : 'human',
    state: 'COMMENTED',
    body: index < 3
      ? `<!-- dsh-auto-review v2 · round ${index + 1}/3 · verdict clean · commit abcdef123456 · findings 0 blocking/0 nit · score 80/100 -->\n\n**Merge verdict: no blocking findings — ready to merge.**`
      : '',
    submittedAt: new Date(Date.UTC(2026, 0, 1) + index * 1000).toISOString(),
  }))
  // Make the three marker reviews the newest so the last page contains them.
  const latestMarkers = reviews.slice(0, 3)
  const restReviews = reviews.slice(3).concat(latestMarkers)
  assert.ok(markerIndexes.size === 3)

  const issueComments = Array.from({ length: 101 }, (_, index) => restIssueComment({
    id: 5000 + index,
    author: index % 2 === 0 ? 'alice-dev' : 'octo-dev',
    body: `comment ${index}`,
    createdAt: new Date(Date.UTC(2026, 1, 1) + index * 1000).toISOString(),
  }))

  const reviewComments = []
  reviewComments.push(restReviewComment({
    id: 9000,
    author: 'review-bot',
    body: '**P1** — root on page 1',
    createdAt: '2026-02-01T00:00:00Z',
    reviewId: 1000,
  }))
  for (let index = 1; index < 100; index += 1) {
    reviewComments.push(restReviewComment({
      id: 9000 + index,
      author: 'human',
      body: `filler ${index}`,
      createdAt: new Date(Date.UTC(2026, 1, 1) + index * 1000).toISOString(),
    }))
  }
  reviewComments.push(restReviewComment({
    id: 9500,
    author: 'octo-dev',
    body: 'reply on page 2',
    createdAt: '2026-02-02T00:00:00Z',
    reviewId: 2000,
    inReplyToId: 9000,
  }))
  assert.equal(reviewComments.length, 101)

  const checkRuns = Array.from({ length: 120 }, (_, index) => restCheckRun({ name: `job-${index}`, conclusion: 'success' }))
  const statuses = [
    restStatus({ context: 'legacy/a', state: 'success' }),
    restStatus({ context: 'legacy/b', state: 'success' }),
  ]
  const fx = {
    pr: restPr({ number: 777, head: '1234567890abcdef1234567890abcdef12345678' }),
    checkRuns,
    checkRunsTotal: 120,
    statuses,
    reviews: restReviews,
    reviewComments,
    issueComments,
  }
  const { manager, calls } = makeManager({ detailFixtures: [fx] })
  const detail = await manager.detail({ repo: 'acme/widget', number: 777 })
  assert.equal(detail.warnings.length, 0)
  const pages = (pathname) => calls.filter((call) => call.pathname === pathname).map((call) => Number(call.searchParams.get('page') ?? 1))
  assert.deepEqual(pages('/repos/acme/widget/pulls/777/reviews'), [1, 2, 3])
  assert.deepEqual(pages('/repos/acme/widget/pulls/777/comments'), [1, 2])
  assert.deepEqual(pages('/repos/acme/widget/issues/777/comments'), [1, 2])
  assert.deepEqual(pages('/repos/acme/widget/commits/1234567890abcdef1234567890abcdef12345678/check-runs'), [1, 2])

  assert.equal(detail.ci.total, 122)
  assert.equal(detail.ci.passed, 122)
  assert.equal(detail.ci.state, 'pass')
  assert.equal(detail.autoReview.rounds.length, 3)
  assert.equal(detail.counts.issueComments, 101)
  assert.equal(detail.counts.humanReviews, 0)
  assert.equal(detail.counts.inlineComments, 101)
  assert.equal(detail.counts.threads, 100)
  const rootThread = detail.timeline.find((entry) => entry.kind === 'thread' && entry.id === '9000')
  assert.deepEqual(rootThread.comments.map((comment) => [comment.id, comment.authorType, comment.isReply]), [
    ['9000', 'human', false],
    ['9500', 'self', true],
  ])
  assert.equal(rootThread.autoReview, true)
  assert.equal(rootThread.comments[1].autoReview, false)
})

test('detail warns and caps each collection at 500 items', async () => {
  resetIds()
  const reviews = Array.from({ length: 501 }, (_, index) => restReview({ id: 1000 + index, author: 'human', body: '', submittedAt: new Date(Date.UTC(2026, 0, 1) + index * 1000).toISOString() }))
  const issueComments = Array.from({ length: 501 }, (_, index) => restIssueComment({ id: 5000 + index, body: `c${index}`, createdAt: new Date(Date.UTC(2026, 0, 1) + index * 1000).toISOString() }))
  const reviewComments = Array.from({ length: 501 }, (_, index) => restReviewComment({ id: 9000 + index, body: `r${index}`, createdAt: new Date(Date.UTC(2026, 0, 1) + index * 1000).toISOString() }))
  // 500 check runs reported, but total_count says 600 -> truncated.
  const checkRuns = Array.from({ length: 500 }, (_, index) => restCheckRun({ name: `job-${index}`, conclusion: 'success' }))
  const fx = {
    pr: restPr({ number: 888, head: 'abcdefabcdefabcdefabcdefabcdefabcdefabcd' }),
    checkRuns,
    checkRunsTotal: 600,
    statuses: [],
    reviews,
    reviewComments,
    issueComments,
  }
  const { manager, calls } = makeManager({ detailFixtures: [fx] })
  const detail = await manager.detail({ repo: 'acme/widget', number: 888 })
  assert.equal(detail.warnings.length, 4)
  assert.ok(detail.warnings.some((warning) => /^Reviews for acme\/widget#888 exceed 500/.test(warning)))
  assert.ok(detail.warnings.some((warning) => /^Review comments for acme\/widget#888 exceed 500/.test(warning)))
  assert.ok(detail.warnings.some((warning) => /^Issue comments for acme\/widget#888 exceed 500/.test(warning)))
  assert.ok(detail.warnings.some((warning) => /^Check runs for acme\/widget#888 exceed 500/.test(warning)))
  assert.equal(detail.counts.issueComments, 500)
  assert.equal(detail.counts.inlineComments, 500)
  assert.equal(detail.counts.threads, 500)
  assert.equal(detail.counts.humanReviews, 0)
  assert.equal(detail.ci.total, 500)
  assert.equal(calls.filter((call) => call.pathname.endsWith('/reviews')).length, 5)
  assert.equal(calls.filter((call) => call.pathname.endsWith('/comments')).length, 10)
  assert.equal(calls.filter((call) => call.pathname.endsWith('/check-runs')).length, 5)
  // No sixth page is ever requested.
  assert.equal(calls.some((call) => call.searchParams.get('page') === '6'), false)
})

test('detail tolerates a missing head SHA and still returns CI none with a warning', async () => {
  const pr = restPr({ number: 999, head: '' })
  const { manager, calls } = makeManager({
    handler: async (call) => {
      if (call.pathname === '/repos/acme/widget/pulls/999') return pr
      if (call.pathname.endsWith('/reviews')) return []
      if (call.pathname.endsWith('/comments')) return []
      throw new Error(`unexpected request ${call.url}`)
    },
  })
  const detail = await manager.detail({ repo: 'acme/widget', number: '999' })
  assert.equal(detail.pullRequest.number, 999)
  assert.equal(detail.ci.state, 'none')
  assert.equal(detail.warnings.length, 1)
  assert.match(detail.warnings[0], /CI status is unknown/)
  assert.equal(calls.some((call) => call.pathname.includes('/commits/')), false)
})

/* --------------------------------------------------------------------------
 * Caching, force and coalescing
 * ------------------------------------------------------------------------ */

test('list caches within TTL, refetches after expiry and on force; cacheTtlMs=0 disables', async () => {
  const prs = [graphqlPr({ number: 1 })]
  let clock = Date.parse('2026-12-30T09:00:00.000Z')
  const { manager, calls } = makeManager({ config: { cacheTtlMs: 15000 }, prs, now: () => new Date(clock) })
  const first = await manager.list()
  assert.equal(calls.length, 2)
  assert.equal(first.generatedAt, '2026-12-30T09:00:00.000Z')

  // Mutating the returned payload must not corrupt the cache.
  first.pullRequests[0].title = 'mutated'
  first.summary.total = 999

  clock += 14999
  const second = await manager.list()
  assert.equal(calls.length, 2)
  assert.equal(second.pullRequests[0].title, 'PR 1')
  assert.equal(second.summary.total, 1)

  clock += 2
  const third = await manager.list()
  assert.equal(calls.length, 4)
  assert.equal(third.generatedAt, new Date(clock).toISOString())

  clock += 1
  const forced = await manager.list({ force: true })
  assert.equal(calls.length, 6)
  assert.equal(forced.generatedAt, new Date(clock).toISOString())
  await manager.list({ force: 'true' })
  assert.equal(calls.length, 8)

  const noCache = makeManager({ config: { cacheTtlMs: 0 }, prs, now: () => new Date(clock) })
  await noCache.manager.list()
  await noCache.manager.list()
  assert.equal(noCache.calls.length, 4)
})

test('detail caches per PR, refetches on force and expiry', async () => {
  const fx = detailFixture466()
  let clock = Date.parse('2026-12-30T09:00:00.000Z')
  const { manager, calls } = makeManager({ config: { cacheTtlMs: 15000 }, detailFixtures: [fx], now: () => new Date(clock) })
  const first = await manager.detail({ repo: 'acme/widget', number: 466 })
  assert.equal(calls.length, 6)
  first.pullRequest.title = 'mutated'
  const again = await manager.detail({ repo: 'acme/widget', number: 466 })
  assert.equal(calls.length, 6)
  assert.equal(again.pullRequest.title, 'PR title')
  await manager.detail({ repo: 'acme/widget', number: 466, force: true })
  assert.equal(calls.length, 12)
  clock += 15000
  await manager.detail({ repo: 'acme/widget', number: 466 })
  assert.equal(calls.length, 18)
  // Different PR number is a separate cache key and separate fetch.
  await manager.detail({ repo: 'acme/widget', number: 467 }).catch(() => {})
  assert.equal(calls.length, 19) // PR fetch for 467 attempted (handler throws afterwards)
})

test('concurrent list and detail calls coalesce into one in-flight fetch', async () => {
  resetIds()
  const prs = [graphqlPr({ number: 1 })]
  const userGate = deferred()
  const graphqlGate = deferred()
  const { fetchImpl, calls } = createFetch(async (call) => {
    if (call.pathname === '/user') return jsonResponse(await userGate.promise)
    if (call.pathname === '/graphql') return jsonResponse({
      data: { search: { issueCount: 1, pageInfo: { hasNextPage: false, endCursor: null }, nodes: prs } },
    })
    throw new Error(`unexpected ${call.url}`)
  })
  const manager = new GitHubManager({ config: resolveConfig({ login: 'octo-dev', cacheTtlMs: 15000 }), fetchImpl, token: 'tok', snapshot: false })
  const p1 = manager.list()
  const p2 = manager.list()
  const p3 = manager.list({ force: true })
  userGate.resolve({ login: 'octo-dev' })
  graphqlGate.resolve()
  const [r1, r2, r3] = await Promise.all([p1, p2, p3])
  assert.equal(calls.filter((call) => call.pathname === '/user').length, 1)
  assert.equal(calls.filter((call) => call.pathname === '/graphql').length, 1)
  assert.deepEqual(r1, r2)
  assert.deepEqual(r1, r3)

  // Detail coalescing: PR fetch gated, all five follow-ups only requested once.
  const fx = detailFixture466()
  const prGate = deferred()
  const detailHandler = makeDetailHandler(fx)
  const detailFetch = createFetch(async (call) => {
    if (call.pathname === '/repos/acme/widget/pulls/466') {
      await prGate.promise
      return fx.pr
    }
    return detailHandler(call)
  })
  const detailManager = new GitHubManager({ config: resolveConfig({ login: 'octo-dev', cacheTtlMs: 15000 }), fetchImpl: detailFetch.fetchImpl, token: 'tok', snapshot: false })
  const d1 = detailManager.detail({ repo: 'acme/widget', number: 466 })
  const d2 = detailManager.detail({ repo: 'acme/widget', number: 466 })
  const d3 = detailManager.detail({ repo: 'acme/widget', number: 466, force: true })
  prGate.resolve()
  const [r4, r5, r6] = await Promise.all([d1, d2, d3])
  assert.equal(detailFetch.calls.length, 6)
  assert.equal(detailFetch.calls.filter((call) => call.pathname.endsWith('/pulls/466')).length, 1)
  assert.equal(r4.autoReview.score, 73)
  assert.deepEqual(r4, r5)
  assert.deepEqual(r4, r6)
})

/* --------------------------------------------------------------------------
 * Token discovery through the manager + token hygiene
 * ------------------------------------------------------------------------ */

test('manager resolves token from env/home/git-credentials and never leaks it', async () => {
  const prs = [graphqlPr({ number: 1 })]
  const handler = async (call) => {
    if (call.pathname === '/user') return { login: 'octo-dev' }
    return { data: { search: { issueCount: 1, pageInfo: { hasNextPage: false, endCursor: null }, nodes: prs } } }
  }
  const { fetchImpl, calls } = createFetch(handler)

  // env.GH_TOKEN
  const envManager = new GitHubManager({
    config: resolveConfig({ login: 'octo-dev' }),
    snapshot: false,
    env: { GH_TOKEN: 'tok-env-secret' },
    home: '/nonexistent',
    readFile: () => { throw new Error('should not read files') },
    fetchImpl,
  })
  const envPayload = await envManager.list()
  assert.equal(calls[0].headers.authorization, 'Bearer tok-env-secret')
  assert.equal(JSON.stringify(envPayload).includes('tok-env-secret'), false)
  assert.equal(calls.some((call) => call.url.includes('tok-env-secret')), false)

  // gh hosts.yml via injected home/readFile.
  const fileReads = []
  const hostsManager = new GitHubManager({
    config: resolveConfig({ login: 'octo-dev' }),
    snapshot: false,
    env: {},
    home: '/home/tester',
    readFile: async (filePath) => {
      fileReads.push(filePath)
      if (filePath === '/home/tester/.config/gh/hosts.yml') return 'github.com:\n  oauth_token: gho_hosts_secret\n'
      throw new Error('ENOENT')
    },
    fetchImpl,
  })
  await hostsManager.list()
  assert.equal(calls[calls.length - 2].headers.authorization, 'Bearer gho_hosts_secret')
  assert.ok(fileReads.includes('/home/tester/.config/gh/hosts.yml'))

  // ~/.git-credentials fallback.
  const credsManager = new GitHubManager({
    config: resolveConfig({ login: 'octo-dev' }),
    snapshot: false,
    env: {},
    home: '/home/tester',
    readFile: async (filePath) => {
      if (filePath === '/home/tester/.git-credentials') return 'https://octo-dev:ghp_creds_secret@github.com\n'
      throw new Error('ENOENT')
    },
    fetchImpl,
  })
  await credsManager.list()
  assert.equal(calls[calls.length - 2].headers.authorization, 'Bearer ghp_creds_secret')
})

test('manager with no token throws github_no_token before any fetch', async () => {
  resetIds()
  const { fetchImpl, calls } = createFetch(async () => {
    throw new Error('fetch must not be called without a token')
  })
  const manager = new GitHubManager({
    config: resolveConfig({ login: 'octo-dev' }),
    snapshot: false,
    env: {},
    home: '/home/nobody',
    readFile: () => { throw new Error('ENOENT') },
    fetchImpl,
  })
  await assert.rejects(
    () => manager.list(),
    (error) => {
      assert.ok(error instanceof GitHubError)
      assert.equal(error.status, 401)
      assert.equal(error.code, 'github_no_token')
      return true
    },
  )
  assert.equal(calls.length, 0)
})

/* --------------------------------------------------------------------------
 * Validation and error mapping
 * ------------------------------------------------------------------------ */

test('detail validates repo and number before fetching', async () => {
  const { manager, calls } = makeManager({})
  for (const repo of ['not-a-repo', 'a/b/c', '../x', 'a/..', 'a b/c', '', null, 42]) {
    await assert.rejects(
      () => manager.detail({ repo, number: 1 }),
      (error) => error instanceof GitHubError && error.status === 400 && error.code === 'bad_request',
      `repo ${String(repo)}`,
    )
  }
  for (const number of [0, -1, 1.5, '0', 'abc', '1.2', null, undefined, Number.MAX_SAFE_INTEGER + 2, 1e30]) {
    await assert.rejects(
      () => manager.detail({ repo: 'owner/name', number }),
      (error) => error instanceof GitHubError && error.status === 400 && error.code === 'bad_request',
      `number ${String(number)}`,
    )
  }
  assert.equal(calls.length, 0)
})

test('HTTP error mapping: 401, 403, 403 rate limit, 429, 422, 500, network, timeout', async () => {
  const baseConfig = resolveConfig({ login: 'octo-dev' })
  const makeErrorManager = (handler, options = {}) => {
    const { fetchImpl } = createFetch(handler)
    return new GitHubManager({ config: baseConfig, token: 'tok-secret-123', fetchImpl, snapshot: false, ...options })
  }

  // 401
  await assert.rejects(
    () => makeErrorManager(() => rawResponse('{"message":"Bad credentials"}', { status: 401 })).list(),
    (error) => {
      assert.equal(error.status, 401)
      assert.equal(error.code, 'github_unauthorized')
      assert.equal(error.message.includes('tok-secret-123'), false)
      return true
    },
  )

  // 403 forbidden (no rate-limit signal)
  await assert.rejects(
    () => makeErrorManager(() => rawResponse('{"message":"Resource not accessible by personal access token"}', { status: 403 })).list(),
    (error) => {
      assert.equal(error.status, 403)
      assert.equal(error.code, 'github_forbidden')
      assert.match(error.message, /denied access: Resource not accessible/)
      return true
    },
  )

  // 403 with x-ratelimit-remaining: 0 and x-ratelimit-reset -> 429 naming the reset time.
  const resetEpoch = 1798624800
  const resetIso = new Date(resetEpoch * 1000).toISOString()
  await assert.rejects(
    () => makeErrorManager(() => rawResponse('{"message":"API rate limit exceeded"}', {
      status: 403,
      headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(resetEpoch) },
    })).list(),
    (error) => {
      assert.equal(error.status, 429)
      assert.equal(error.code, 'github_rate_limited')
      assert.equal(error.message, `GitHub rate limit exhausted; resets at ${resetIso}`)
      return true
    },
  )

  // 403 with secondary rate limit message but no headers -> still 429.
  await assert.rejects(
    () => makeErrorManager(() => rawResponse('{"message":"You have exceeded a secondary rate limit"}', { status: 403 })).list(),
    (error) => error.status === 429 && error.code === 'github_rate_limited' && /try again later/.test(error.message),
  )

  // 429 with retry-after (relative to the injected clock).
  const fixedNow = Date.parse('2026-12-30T09:00:00.000Z')
  await assert.rejects(
    () => makeErrorManager(
      () => rawResponse('{"message":"slow down"}', { status: 429, headers: { 'retry-after': '30' } }),
      { now: () => new Date(fixedNow) },
    ).list(),
    (error) => {
      assert.equal(error.status, 429)
      assert.equal(error.code, 'github_rate_limited')
      assert.equal(error.message, `GitHub rate limit exhausted; resets at ${new Date(fixedNow + 30000).toISOString()}`)
      return true
    },
  )

  // 422 maps to 400 bad_request.
  await assert.rejects(
    () => makeErrorManager(() => rawResponse('{"message":"Validation Failed"}', { status: 422 })).list(),
    (error) => error.status === 400 && error.code === 'bad_request',
  )

  // 500 maps to 503 unreachable.
  await assert.rejects(
    () => makeErrorManager(() => rawResponse('server exploded', { status: 500 })).list(),
    (error) => {
      assert.equal(error.status, 503)
      assert.equal(error.code, 'github_unreachable')
      assert.match(error.message, /temporarily unavailable \(HTTP 500\)/)
      return true
    },
  )

  // Network failure, with the token embedded in the thrown message: it must be redacted.
  await assert.rejects(
    () => makeErrorManager(() => { throw new Error('connect ECONNREFUSED for tok-secret-123') }).list(),
    (error) => {
      assert.equal(error.status, 503)
      assert.equal(error.code, 'github_unreachable')
      assert.match(error.message, /GitHub request failed/)
      assert.equal(error.message.includes('tok-secret-123'), false)
      assert.match(error.message, /\[redacted\]/)
      return true
    },
  )

  // Timeout: a fetch that never settles rejects with 503 after requestTimeoutMs.
  const started = Date.now()
  await assert.rejects(
    () => makeErrorManager(() => new Promise(() => {}), { requestTimeoutMs: 30 }).list(),
    (error) => {
      assert.equal(error.status, 503)
      assert.equal(error.code, 'github_unreachable')
      assert.match(error.message, /timed out after 30ms/)
      return true
    },
  )
  assert.ok(Date.now() - started < 2000)
})

test('GraphQL error mapping: 502 without data, 429 on RATE_LIMITED, partial warnings, redaction', async () => {
  const baseConfig = resolveConfig({ login: 'octo-dev' })
  const makeManagerFor = (graphqlResponse, { headers = {} } = {}) => {
    const { fetchImpl, calls } = createFetch(async (call) => {
      if (call.pathname === '/user') return { login: 'octo-dev' }
      if (call.pathname === '/graphql') {
        return rawResponse(JSON.stringify(graphqlResponse), { status: 200, headers })
      }
      throw new Error(`unexpected ${call.url}`)
    })
    return { manager: new GitHubManager({ config: baseConfig, token: 'tok-graphql-secret', fetchImpl, snapshot: false }), calls }
  }

  // Errors with no usable data -> 502 github_graphql, message redacted.
  await assert.rejects(
    () => makeManagerFor({ errors: [{ message: 'Something failed for tok-graphql-secret' }], data: null }).manager.list(),
    (error) => {
      assert.equal(error.status, 502)
      assert.equal(error.code, 'github_graphql')
      assert.match(error.message, /Something failed/)
      assert.equal(error.message.includes('tok-graphql-secret'), false)
      return true
    },
  )

  // Errors with data.search === null are also 502.
  await assert.rejects(
    () => makeManagerFor({ errors: [{ message: 'Query failed' }], data: { search: null } }).manager.list(),
    (error) => error.status === 502 && error.code === 'github_graphql' && /Query failed/.test(error.message),
  )

  // RATE_LIMITED errors -> 429 github_rate_limited using the reset header.
  const resetEpoch = 1798624800
  await assert.rejects(
    () => makeManagerFor(
      { errors: [{ type: 'RATE_LIMITED', message: 'API rate limit exceeded' }], data: null },
      { headers: { 'x-ratelimit-reset': String(resetEpoch), 'x-ratelimit-remaining': '0' } },
    ).manager.list(),
    (error) => {
      assert.equal(error.status, 429)
      assert.equal(error.code, 'github_rate_limited')
      assert.equal(error.message, `GitHub rate limit exhausted; resets at ${new Date(resetEpoch * 1000).toISOString()}`)
      return true
    },
  )

  // Unreadable JSON from GraphQL -> 502.
  const { fetchImpl } = createFetch(async (call) => {
    if (call.pathname === '/user') return { login: 'octo-dev' }
    return rawResponse('not json at all', { status: 200 })
  })
  const unreadableManager = new GitHubManager({ config: baseConfig, token: 'tok', fetchImpl, snapshot: false })
  await assert.rejects(
    () => unreadableManager.list(),
    (error) => error.status === 502 && error.code === 'github_graphql' && /unreadable/.test(error.message),
  )
})

test('detail error mapping: 404 names the PR, 404 on reviews names the collection', async () => {
  const baseConfig = resolveConfig({ login: 'octo-dev' })
  const prNotFound = createFetch(async (call) => {
    if (call.pathname === '/repos/acme/widget/pulls/404') {
      return rawResponse('{"message":"Not Found"}', { status: 404 })
    }
    throw new Error(`unexpected ${call.url}`)
  })
  const manager = new GitHubManager({ config: baseConfig, token: 'tok', fetchImpl: prNotFound.fetchImpl, snapshot: false })
  await assert.rejects(
    () => manager.detail({ repo: 'acme/widget', number: 404 }),
    (error) => {
      assert.equal(error.status, 404)
      assert.equal(error.code, 'github_not_found')
      assert.match(error.message, /PR acme\/widget#404 was not found or is not visible to the token/)
      return true
    },
  )

  const fx = detailFixture466()
  const handler = makeDetailHandler(fx)
  const reviewNotFound = createFetch(async (call) => {
    if (call.pathname.endsWith('/reviews')) return rawResponse('{"message":"Not Found"}', { status: 404 })
    return handler(call)
  })
  const reviewsManager = new GitHubManager({ config: baseConfig, token: 'tok', fetchImpl: reviewNotFound.fetchImpl, snapshot: false })
  await assert.rejects(
    () => reviewsManager.detail({ repo: 'acme/widget', number: 466 }),
    (error) => {
      assert.equal(error.status, 404)
      assert.equal(error.code, 'github_not_found')
      assert.match(error.message, /Reviews for acme\/widget#466 were not found/)
      return true
    },
  )
})

test('normalizePullRequest handles REST and GraphQL inputs, including missing fields', () => {
  const fromRest = normalizePullRequest(restPr({ number: 5, state: 'closed', merged: true, mergedAt: '2026-01-02T00:00:00Z', draft: true }))
  assert.equal(fromRest.id, 'acme/widget#5')
  assert.equal(fromRest.repo, 'acme/widget')
  assert.equal(fromRest.status, 'merged') // merged wins over closed and draft
  assert.equal(fromRest.state, 'closed')
  assert.equal(fromRest.merged, true)
  assert.equal(fromRest.mergedAt, '2026-01-02T00:00:00Z')
  assert.equal(fromRest.url, 'https://github.com/acme/widget/pull/5')
  const fromGraphql = normalizePullRequest(graphqlPr({ number: 6, state: 'MERGED', merged: true, mergedAt: '2026-01-03T00:00:00Z' }))
  assert.equal(fromGraphql.status, 'merged')
  assert.equal(fromGraphql.url, 'https://github.com/acme/widget/pull/6')
  const bare = normalizePullRequest({ number: 7 })
  assert.equal(bare.status, 'ready')
  assert.equal(bare.author, null)
  assert.equal(bare.baseRef, '')
  assert.equal(bare.headRef, '')
  assert.equal(bare.headSha, '')
  assert.equal(bare.createdAt, null)
  assert.equal(bare.updatedAt, null)
  assert.equal(bare.mergedAt, null)
})
