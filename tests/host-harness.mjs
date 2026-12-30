// Host-side offline tests for dsh-github-prs.
//
// Exercises the real route handler, tool definitions, Config schema, and
// apply() wiring against a fake GitHubManager. No network or profile state is
// touched.
// Run: node tests/host-harness.mjs

import assert from 'node:assert/strict'
import { Readable } from 'node:stream'

import { Config, apply, createApiHandler, createToolDefinitions } from '../index.js'
import { GitHubError, resolveConfig } from '../lib/github.js'

const OWNER = { principal: { kind: 'owner' }, signal: new AbortController().signal }
const GUEST = { principal: { kind: 'guest' }, signal: new AbortController().signal }
const ABORTED = { principal: { kind: 'owner' }, signal: AbortSignal.abort() }

let checks = 0
function check(label, condition, detail) {
  checks += 1
  if (!condition) {
    console.error(`FAIL ${label}${detail !== undefined ? `\n  ${typeof detail === 'string' ? detail : JSON.stringify(detail, null, 2)}` : ''}`)
    process.exitCode = 1
  } else {
    console.log(`ok   ${label}`)
  }
}

/* --------------------------------------------------------------------------
 * Fixture data (list and detail shapes from CONTRACT.md)
 * ------------------------------------------------------------------------ */
function auto({ present = true, verdict = 'clean', blocking = false, blockingCount = 0, score = 83, gate = false, stale = false, approved = false, round = '1/3' } = {}) {
  return {
    present, blocking, blockingCount, nitCount: 0, score, verdict, gate, stale, approved,
    commit: present ? 'abcdef123456' : null,
    round: present ? round : null,
    reviewedAt: present ? '2026-12-29T10:00:00Z' : null,
    author: present ? 'review-bot' : null,
    url: present ? 'https://github.com/o/r/pull/1#pullrequestreview-1' : null,
    source: present ? 'marker' : null,
    state: present ? (approved ? 'APPROVED' : 'COMMENTED') : null,
  }
}

function pr(overrides) {
  return {
    id: 'acme/widget#456',
    repo: 'acme/widget', repoOwner: 'acme', repoName: 'widget',
    number: 456,
    title: 'A ready PR',
    url: 'https://github.com/acme/widget/pull/456',
    state: 'open', draft: false, merged: false, status: 'ready',
    author: 'octo-dev', baseRef: 'main', headRef: 'feature',
    headSha: 'abcdef1234567890abcdef1234567890abcdef12',
    createdAt: '2026-12-20T00:00:00Z', updatedAt: '2026-12-29T10:00:00Z', mergedAt: null,
    ci: { state: 'pass', total: 3, passed: 2, failed: 0, pending: 0, skipped: 1, neutral: 0, checks: [{ name: 'build', state: 'pass', raw: 'SUCCESS' }] },
    autoReview: auto(),
    ...overrides,
  }
}

const pr456 = pr({})
const pr466 = pr({
  id: 'acme/widget#466', number: 466,
  title: 'Draft PR with a blocking auto review',
  url: 'https://github.com/acme/widget/pull/466',
  state: 'open', draft: true, status: 'draft',
  updatedAt: '2026-12-29T09:00:00Z',
  autoReview: auto({ verdict: 'blockers', blocking: true, blockingCount: 1, score: 73, round: '3/3' }),
})
const pr265 = pr({
  id: 'acme/widget#265', number: 265,
  title: 'Draft PR whose gate failed',
  url: 'https://github.com/acme/widget/pull/265',
  state: 'open', draft: true, status: 'draft',
  updatedAt: '2026-12-28T09:00:00Z',
  ci: { state: 'fail', total: 2, passed: 1, failed: 1, pending: 0, skipped: 0, neutral: 0, checks: [{ name: 'build', state: 'fail', raw: 'FAILURE' }] },
  autoReview: auto({ verdict: 'gate', blocking: false, blockingCount: 0, score: 55, gate: true }),
})
const pr2 = pr({
  id: 'octo-dev/widget#2', repo: 'octo-dev/widget', repoOwner: 'octo-dev', repoName: 'widget', number: 2,
  title: 'Fork PR without checks',
  url: 'https://github.com/octo-dev/widget/pull/2',
  state: 'open', draft: true, status: 'draft',
  updatedAt: '2026-12-27T09:00:00Z',
  ci: { state: 'none', total: 0, passed: 0, failed: 0, pending: 0, skipped: 0, neutral: 0, checks: [] },
  autoReview: auto({ present: false }),
})
const pr455 = pr({
  id: 'acme/widget#455', number: 455,
  title: 'Merged PR', url: 'https://github.com/acme/widget/pull/455',
  state: 'closed', draft: false, merged: true, status: 'merged',
  mergedAt: '2026-12-26T09:00:00Z', updatedAt: '2026-12-26T09:00:00Z',
})
const pr170 = pr({
  id: 'acme/gadget#170', repo: 'acme/gadget', repoOwner: 'acme', repoName: 'gadget', number: 170,
  title: 'Closed PR with failed CI',
  url: 'https://github.com/acme/gadget/pull/170',
  state: 'closed', draft: false, merged: false, status: 'closed',
  updatedAt: '2026-12-25T09:00:00Z',
  ci: { state: 'fail', total: 2, passed: 1, failed: 1, pending: 0, skipped: 0, neutral: 0, checks: [{ name: 'build', state: 'fail', raw: 'FAILURE' }] },
  autoReview: auto({ present: false }),
})

const allPrs = [pr456, pr466, pr265, pr2, pr455, pr170]
const groups = [
  { repo: 'acme/widget', count: 4, openCount: 3, updatedAt: pr456.updatedAt, pullRequests: [pr456, pr466, pr265, pr455] },
  { repo: 'octo-dev/widget', count: 1, openCount: 1, updatedAt: pr2.updatedAt, pullRequests: [pr2] },
  { repo: 'acme/gadget', count: 1, openCount: 0, updatedAt: pr170.updatedAt, pullRequests: [pr170] },
]
const listPayload = {
  login: 'octo-dev',
  viewer: 'octo-dev',
  generatedAt: '2026-12-29T10:00:00.000Z',
  refreshMs: 300000,
  summary: {
    total: 6, open: 4, ready: 1, draft: 3, merged: 1, closed: 1,
    blocking: 1, gate: 1, ciFailed: 1, ciPending: 0,
  },
  groups,
  pullRequests: allPrs,
  warnings: ['A list warning'],
}

const detail466 = {
  generatedAt: '2026-12-29T10:00:00.000Z',
  pullRequest: {
    ...pr466,
    body: '## Summary\n\nFix the draft-token staging order.\n\n- enter `copy_stream`',
    additions: 25, deletions: 4, changedFiles: 2,
    mergeable: true, mergeableState: 'clean',
    labels: [{ name: 'bug', color: 'd73a4a' }],
  },
  ci: {
    state: 'pass', total: 4, passed: 3, failed: 0, pending: 0, skipped: 1, neutral: 0,
    checks: [
      { name: 'build', state: 'pass', raw: 'SUCCESS', app: 'github-actions', url: 'https://github.com/o/r/runs/1' },
      { name: 'pre-commit', state: 'pass', raw: 'SUCCESS', app: 'github-actions', url: 'https://github.com/o/r/runs/2' },
      { name: 'integration', state: 'pass', raw: 'SUCCESS', app: 'github-actions', url: 'https://github.com/o/r/runs/3' },
      { name: 'deploy', state: 'skipped', raw: 'SKIPPED', app: 'github-actions', url: 'https://github.com/o/r/runs/4' },
    ],
  },
  autoReview: {
    ...pr466.autoReview,
    body: '**Merge verdict: 1 blocking finding — not ready to merge.**\n\n**Score: 73/100**',
    rounds: [
      { ...pr466.autoReview, body: '**Merge verdict: 1 blocking finding — not ready to merge.**\n\n**Score: 73/100**' },
      { ...pr466.autoReview, body: 'Round 2 body', round: '2/3' },
    ],
  },
  timeline: [
    {
      kind: 'thread', id: '9000000001', path: 'tests/test_widget_pipeline.py', line: 444, originalLine: 444,
      autoReview: true, createdAt: '2026-12-28T16:50:45Z',
      url: 'https://github.com/acme/widget/pull/466#discussion_r9000000001',
      comments: [
        {
          id: '9000000001', author: 'review-bot', authorType: 'human',
          body: '**P1** — Pin the copy stream, not just the event',
          createdAt: '2026-12-28T16:50:45Z', autoReview: true, isReply: false,
          url: 'https://github.com/acme/widget/pull/466#discussion_r9000000001',
        },
        {
          id: '9000000002', author: 'octo-dev', authorType: 'self',
          body: 'Fixed in abc123def4: `emit_batch()` now enters `runtime.stream(self.copy_stream)`.',
          createdAt: '2026-12-28T17:02:31Z', autoReview: false, isReply: true,
          url: 'https://github.com/acme/widget/pull/466#discussion_r9000000002',
        },
      ],
    },
    {
      kind: 'issue', id: 'issue-1', author: 'octo-dev', authorType: 'self',
      body: 'Pushed the fix and reran locally.', createdAt: '2026-12-28T17:03:00Z',
      url: 'https://github.com/acme/widget/pull/466#issuecomment-1',
    },
    {
      kind: 'review', id: 'review-9', author: 'alice-dev', authorType: 'human',
      state: 'APPROVED', body: '', createdAt: '2026-12-28T17:10:00Z',
      url: 'https://github.com/acme/widget/pull/466#pullrequestreview-9',
    },
  ],
  counts: {
    issueComments: 1, humanReviews: 1, threads: 1, inlineComments: 2,
    autoReviewRounds: 2, autoReviewBlocking: 1, total: 4,
  },
  warnings: ['A detail warning'],
}

class FakeManager {
  constructor() {
    this.calls = []
    this.listError = null
    this.detailError = null
    this.listSnapshotPayload = null
    this.detailSnapshotPayload = null
  }

  async list(options = {}) {
    this.calls.push({ op: 'list', force: Boolean(options.force) })
    if (this.listError) throw this.listError
    return structuredClone(listPayload)
  }

  async detail(options = {}) {
    this.calls.push({ op: 'detail', repo: options.repo, number: options.number, force: Boolean(options.force) })
    if (this.detailError) throw this.detailError
    if (options.repo !== 'acme/widget' || Number(options.number) !== 466) {
      throw new GitHubError(404, 'github_not_found', 'Pull request not found')
    }
    return structuredClone(detail466)
  }

  async listSnapshot() {
    this.calls.push({ op: 'listSnapshot' })
    if (!this.listSnapshotPayload) return null
    return structuredClone(this.listSnapshotPayload)
  }

  async detailSnapshot(options = {}) {
    this.calls.push({ op: 'detailSnapshot', repo: options.repo, number: options.number })
    if (!this.detailSnapshotPayload) return null
    return structuredClone(this.detailSnapshotPayload)
  }
}

function makeRequest({ method = 'GET', url, headers = {}, body } = {}) {
  const chunks = body === undefined ? [] : [Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))]
  const req = Readable.from(chunks)
  req.method = method
  req.url = url
  req.headers = { host: '127.0.0.1:3080', ...headers }
  return req
}

function makeResponse() {
  return {
    statusCode: 0,
    headers: {},
    headersSent: false,
    body: '',
    setHeader(name, value) {
      this.headers[String(name).toLowerCase()] = value
    },
    end(body) {
      this.body = body ?? ''
      this.headersSent = true
    },
  }
}

async function call(handler, options, peer = OWNER) {
  const req = makeRequest(options)
  const res = makeResponse()
  await handler(req, res, peer)
  let json = null
  if (res.body !== '') {
    try { json = JSON.parse(res.body) } catch { json = null }
  }
  return { status: res.statusCode, headers: res.headers, body: res.body, json }
}

function assertNoUndefined(value, path = '$') {
  assert.notEqual(value, undefined, `unexpected undefined at ${path}`)
  if (value === null || typeof value !== 'object') return
  if (Array.isArray(value)) {
    value.forEach((entry, index) => assertNoUndefined(entry, `${path}[${index}]`))
    return
  }
  for (const [key, entry] of Object.entries(value)) {
    assert.notEqual(entry, undefined, `unexpected undefined at ${path}.${key}`)
    assertNoUndefined(entry, `${path}.${key}`)
  }
}

/* --------------------------------------------------------------------------
 * Config and apply wiring
 * ------------------------------------------------------------------------ */

const cfgSchema = Config['~standard']
check('config: schema accepts defaults and returns normalized config', (() => {
  const result = cfgSchema.validate({ login: ' octo-dev ', maxPullRequests: 500, refreshMs: 1 })
  return result.value && result.value.login === 'octo-dev' && result.value.maxPullRequests === 200 && result.value.refreshMs === 15000
})())
check('config: schema rejects unknown keys', (() => {
  const result = cfgSchema.validate({ login: 'octo-dev', nope: 1 })
  return Array.isArray(result.issues) && result.issues[0].message.includes('unknown config key')
})())
check('config: explicit patch config parses', (() => {
  const value = resolveConfig({ login: 'octo-dev', maxPullRequests: 100, refreshMs: 300000, requestTimeoutMs: 20000, cacheTtlMs: 15000 })
  return value.login === 'octo-dev' && value.refreshMs === 300000
})())
check('config: default refresh is five minutes and snapshotFile is trimmed', (() => {
  return resolveConfig({}).refreshMs === 300000 && resolveConfig({ snapshotFile: '  /tmp/snap.json ' }).snapshotFile === '/tmp/snap.json'
})())

{
  const registered = { routes: [], tools: [], effects: [] }
  const ctx = {
    webServer: { register(spec) { registered.routes.push(spec); return () => {} } },
    tools: { register(definition) { registered.tools.push(definition); return () => {} } },
    effect(fn, label) {
      registered.effects.push(label)
      const cleanup = fn()
      return typeof cleanup === 'function' ? cleanup : () => {}
    },
  }
  apply(ctx, { login: 'octo-dev', maxPullRequests: 100, refreshMs: 300000, requestTimeoutMs: 20000, cacheTtlMs: 15000 })
  check('apply: registers prefix HTTP route', registered.routes.length === 1 && registered.routes[0].kind === 'prefix' && registered.routes[0].path === '/github-prs/api' && registered.routes[0].auth === 'required')
  check('apply: registers two agent tools', registered.tools.length === 2 && registered.tools.some((tool) => tool.name === 'github_pr_list') && registered.tools.some((tool) => tool.name === 'github_pr_read'))
  check('apply: registers dictionaries and dispose effects', registered.effects.length === 4, registered.effects)
}

/* --------------------------------------------------------------------------
 * HTTP routes
 * ------------------------------------------------------------------------ */
{
  const manager = new FakeManager()
  const handler = createApiHandler({ manager })

  const state = await call(handler, { url: '/github-prs/api/state' })
  check('route state: 200 and ok true', state.status === 200 && state.json.ok === true)
  check('route state: spreads list payload', state.json.login === 'octo-dev' && state.json.summary.total === 6 && state.json.groups.length === 3 && state.json.pullRequests.length === 6)
  check('route state: JSON headers', state.headers['content-type'] === 'application/json; charset=utf-8' && state.headers['cache-control'] === 'no-store' && state.headers['x-content-type-options'] === 'nosniff')
  check('route state: manager called without force', manager.calls.at(-1).op === 'list' && manager.calls.at(-1).force === false)

  const fresh = await call(handler, { url: '/github-prs/api/state?refresh=1' })
  check('route state: refresh=1 forces manager', fresh.status === 200 && manager.calls.at(-1).force === true)
  await call(handler, { url: '/github-prs/api/state?refresh=true' })
  check('route state: refresh=true forces manager', manager.calls.at(-1).force === true)
  await call(handler, { url: '/github-prs/api/state?refresh=0' })
  check('route state: refresh=0 does not force manager', manager.calls.at(-1).force === false)

  const detail = await call(handler, { url: '/github-prs/api/pr?repo=acme%2Fwidget&number=466' })
  check('route pr: 200 and detail payload', detail.status === 200 && detail.json.ok === true && detail.json.pullRequest.id === 'acme/widget#466' && detail.json.timeline.length === 3)
  check('route pr: raw detail warning preserved', Array.isArray(detail.json.warnings) && detail.json.warnings[0] === 'A detail warning')
  check('route pr: manager called with parsed repo and number', manager.calls.at(-1).op === 'detail' && manager.calls.at(-1).repo === 'acme/widget' && manager.calls.at(-1).number === 466 && manager.calls.at(-1).force === false)
  const freshDetail = await call(handler, { url: '/github-prs/api/pr?repo=acme%2Fwidget&number=466&refresh=1' })
  check('route pr: refresh bypasses cache', freshDetail.status === 200 && manager.calls.at(-1).force === true)

  const guest = await call(handler, { url: '/github-prs/api/state' }, GUEST)
  check('route auth: guest is forbidden', guest.status === 403 && guest.json.error.code === 'forbidden')
  const noPeer = await call(handler, { url: '/github-prs/api/state' }, null)
  check('route auth: missing peer is 401', noPeer.status === 401 && noPeer.json.error.code === 'unauthorized')
  const aborted = await call(handler, { url: '/github-prs/api/state' }, ABORTED)
  check('route auth: aborted peer is 401', aborted.status === 401 && aborted.json.error.code === 'unauthorized')

  const post = await call(handler, { url: '/github-prs/api/state', method: 'POST' })
  check('route method: POST is rejected as read-only', post.status === 405 && post.json.error.code === 'bad_request')
  const unknown = await call(handler, { url: '/github-prs/api/nope' })
  check('route unknown: 404', unknown.status === 404 && unknown.json.error.code === 'not_found')
  const root = await call(handler, { url: '/github-prs/api' })
  check('route root: 404', root.status === 404 && root.json.error.code === 'not_found')

  const noRepo = await call(handler, { url: '/github-prs/api/pr?number=466' })
  check('route validation: missing repo is 400', noRepo.status === 400 && noRepo.json.error.code === 'bad_request')
  const badRepo = await call(handler, { url: '/github-prs/api/pr?repo=bad&number=466' })
  check('route validation: malformed repo is 400', badRepo.status === 400 && badRepo.json.error.code === 'bad_request')
  const badNumber = await call(handler, { url: '/github-prs/api/pr?repo=acme%2Fwidget&number=0' })
  check('route validation: bad number is 400', badNumber.status === 400 && badNumber.json.error.code === 'bad_request')
  const missingPr = await call(handler, { url: '/github-prs/api/pr?repo=acme%2Fwidget&number=999' })
  check('route error: GitHubError mapping 404', missingPr.status === 404 && missingPr.json.error.code === 'github_not_found')

  manager.listError = new GitHubError(401, 'github_no_token', 'No GitHub token found')
  const noToken = await call(handler, { url: '/github-prs/api/state' })
  check('route error: missing token maps to 401/github_no_token', noToken.status === 401 && noToken.json.error.code === 'github_no_token' && /No GitHub token/.test(noToken.json.error.message))
  manager.listError = new GitHubError(429, 'github_rate_limited', 'GitHub rate limit exhausted; resets at 2026-12-30T10:00:00Z')
  const limited = await call(handler, { url: '/github-prs/api/state' })
  check('route error: rate limit maps to 429', limited.status === 429 && limited.json.error.code === 'github_rate_limited')
  manager.listError = new Error('boom')
  const internal = await call(handler, { url: '/github-prs/api/state' })
  check('route error: unexpected error maps to 500/internal', internal.status === 500 && internal.json.error.code === 'internal' && internal.json.error.message === 'boom')
  manager.listError = null
}

/* --------------------------------------------------------------------------
 * Snapshot routes (instant local reads, no GitHub calls)
 * ------------------------------------------------------------------------ */
{
  const manager = new FakeManager()
  manager.listSnapshotPayload = { payload: structuredClone(listPayload), savedAt: '2026-12-29T09:30:00.000Z' }
  manager.detailSnapshotPayload = { payload: structuredClone(detail466), savedAt: '2026-12-29T09:31:00.000Z' }
  const handler = createApiHandler({ manager })

  const snap = await call(handler, { url: '/github-prs/api/state?snapshot=1' })
  check('snapshot state: returns local snapshot with metadata', snap.status === 200 && snap.json.ok === true && snap.json.snapshot === true && snap.json.snapshotSavedAt === '2026-12-29T09:30:00.000Z' && snap.json.pullRequests.length === 6)
  check('snapshot state: does not call the network list', manager.calls.at(-1).op === 'listSnapshot')

  const snapDetail = await call(handler, { url: '/github-prs/api/pr?repo=acme%2Fwidget&number=466&snapshot=1' })
  check('snapshot pr: returns local detail with metadata', snapDetail.status === 200 && snapDetail.json.ok === true && snapDetail.json.snapshot === true && snapDetail.json.pullRequest.id === 'acme/widget#466' && snapDetail.json.snapshotSavedAt === '2026-12-29T09:31:00.000Z')
  check('snapshot pr: does not call the network detail', manager.calls.at(-1).op === 'detailSnapshot')

  // refresh wins over snapshot on both routes.
  const forced = await call(handler, { url: '/github-prs/api/state?snapshot=1&refresh=1' })
  check('snapshot state: refresh wins and fetches fresh data', forced.status === 200 && manager.calls.at(-1).op === 'list' && manager.calls.at(-1).force === true)
  const forcedDetail = await call(handler, { url: '/github-prs/api/pr?repo=acme%2Fwidget&number=466&snapshot=1&refresh=1' })
  check('snapshot pr: refresh wins and fetches fresh detail', forcedDetail.status === 200 && manager.calls.at(-1).op === 'detail' && manager.calls.at(-1).force === true)

  // No snapshot: an explicit miss, not an error, so the client falls back to loading.
  manager.listSnapshotPayload = null
  manager.detailSnapshotPayload = null
  const miss = await call(handler, { url: '/github-prs/api/state?snapshot=1' })
  check('snapshot state: miss is ok:true snapshot:false', miss.status === 200 && miss.json.ok === true && miss.json.snapshot === false && miss.json.groups === undefined)
  const detailMiss = await call(handler, { url: '/github-prs/api/pr?repo=acme%2Fwidget&number=466&snapshot=1' })
  check('snapshot pr: miss is ok:true snapshot:false', detailMiss.status === 200 && detailMiss.json.ok === true && detailMiss.json.snapshot === false && detailMiss.json.pullRequest === undefined)

  // Validation and auth still apply to snapshot reads.
  const badRepo = await call(handler, { url: '/github-prs/api/pr?repo=bad&number=466&snapshot=1' })
  check('snapshot pr: validates repo before reading', badRepo.status === 400 && badRepo.json.error.code === 'bad_request')
  const guest = await call(handler, { url: '/github-prs/api/state?snapshot=1' }, GUEST)
  check('snapshot auth: guest is forbidden', guest.status === 403 && guest.json.error.code === 'forbidden')
}

/* --------------------------------------------------------------------------
 * Agent tools
 * ------------------------------------------------------------------------ */
{
  const manager = new FakeManager()
  const tools = createToolDefinitions({ manager })
  const listTool = tools.find((tool) => tool.name === 'github_pr_list')
  const readTool = tools.find((tool) => tool.name === 'github_pr_read')
  check('tools: exported names and schemas', Boolean(listTool) && Boolean(readTool) && listTool.parameters.type === 'object' && readTool.parameters.required.includes('repo') && readTool.parameters.required.includes('number'))

  const all = await listTool.execute({}, {})
  assertNoUndefined(all)
  check('tool list: returns groups and summary', all.pullRequests.length === 6 && all.groups.length === 3 && all.summary.total === 6 && all.login === 'octo-dev')
  check('tool list: filter defaults to all', all.filter.status === 'all' && all.filter.repo === null && all.totalBeforeFilter === 6)
  const allText = listTool.output.render({}, all)[0].text
  check('tool list render: grouped headings and review/CI lines', allText.includes('## acme/widget') && allText.includes('#466 [draft]') && allText.includes('auto-review: BLOCKING (1) · 73/100') && allText.includes('auto-review: clean · 83/100') && allText.includes('ci: pass'))

  const blocking = await listTool.execute({ status: 'blocking' }, {})
  check('tool list: blocking includes blocking and gate, recomputes groups/summary', blocking.pullRequests.map((p) => p.id).sort().join(',') === 'acme/widget#265,acme/widget#466' && blocking.summary.total === 2 && blocking.summary.blocking === 1 && blocking.summary.gate === 1 && blocking.groups.length === 1)
  const open = await listTool.execute({ status: 'open' }, {})
  check('tool list: open filter', open.pullRequests.length === 4 && open.pullRequests.every((p) => p.state === 'open') && open.summary.open === 4)
  const merged = await listTool.execute({ status: 'merged' }, {})
  check('tool list: merged filter', merged.pullRequests.length === 1 && merged.pullRequests[0].id === 'acme/widget#455')
  const closed = await listTool.execute({ status: 'closed' }, {})
  check('tool list: closed filter', closed.pullRequests.length === 1 && closed.pullRequests[0].id === 'acme/gadget#170')
  const ciFailed = await listTool.execute({ status: 'ci_failed' }, {})
  check('tool list: ci_failed filter is open-only', ciFailed.pullRequests.length === 1 && ciFailed.pullRequests[0].id === 'acme/widget#265' && ciFailed.summary.ciFailed === 1)
  const fork = await listTool.execute({ repo: 'octo-dev/widget' }, {})
  check('tool list: repo filter', fork.pullRequests.length === 1 && fork.pullRequests[0].id === 'octo-dev/widget#2' && fork.groups.length === 1 && fork.summary.total === 1)
  const noMatch = await listTool.execute({ repo: 'nobody/none', status: 'all' }, {})
  check('tool list: empty repo filter warns', noMatch.pullRequests.length === 0 && noMatch.groups.length === 0 && noMatch.warnings.some((line) => line.includes('No tracked pull requests target nobody/none')))

  await listTool.execute({ refresh: true }, {})
  check('tool list: refresh forwards force', manager.calls.at(-1).op === 'list' && manager.calls.at(-1).force === true)
  await assert.rejects(() => listTool.execute({ status: 'nope' }, {}), (error) => error.code === 'bad_request')
  await assert.rejects(() => listTool.execute({ repo: 'bad repo' }, {}), (error) => error.code === 'bad_request')
  await assert.rejects(() => listTool.execute([], {}), (error) => error.code === 'bad_request')

  const detail = await readTool.execute({ repo: 'acme/widget', number: 466 }, {})
  assertNoUndefined(detail)
  check('tool read: returns detail shape', detail.pullRequest.id === 'acme/widget#466' && detail.timeline.length === 3 && detail.autoReview.rounds.length === 2 && detail.counts.inlineComments === 2)
  const detailText = readTool.output.render({}, detail)[0].text
  check('tool read render: summary, auto review, CI, timeline', detailText.includes('acme/widget#466: Draft PR with a blocking auto review') && detailText.includes('auto-review: BLOCKING (1) · 73/100') && detailText.includes('## CI checks') && detailText.includes('## Discussion timeline'))
  check('tool read render: inline auto-review root and human reply', detailText.includes('@review-bot [auto-review]') && detailText.includes('@octo-dev [me] (reply)') && detailText.includes('Fixed in abc123def4'))
  check('tool read render: human approval with empty body', detailText.includes('@alice-dev [human] · review · approved') && detailText.includes('(no review body)'))
  await readTool.execute({ repo: 'acme/widget', number: 466, refresh: true }, {})
  check('tool read: refresh forwards force', manager.calls.at(-1).op === 'detail' && manager.calls.at(-1).force === true)
  await assert.rejects(() => readTool.execute({ repo: 'acme/widget', number: 999 }, {}), (error) => error.code === 'github_not_found')
  await assert.rejects(() => readTool.execute({ repo: 'bad', number: 1 }, {}), (error) => error.code === 'bad_request')
  await assert.rejects(() => readTool.execute({ repo: 'acme/widget', number: 'x' }, {}), (error) => error.code === 'bad_request')

  manager.listError = new GitHubError(401, 'github_no_token', 'No GitHub token found')
  await assert.rejects(() => listTool.execute({}, {}), (error) => error.code === 'github_no_token' && /No GitHub token/.test(error.message))
  manager.listError = null
}

console.log(`\n${checks} checks`)
