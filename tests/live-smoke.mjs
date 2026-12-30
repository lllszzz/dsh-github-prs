#!/usr/bin/env node
// Read-only live GitHub smoke for dsh-github-prs.
//
// This script only issues GET requests plus a GraphQL query (POST /graphql with
// a read-only `query` document): it never comments, approves, closes, edits, or
// otherwise mutates anything on GitHub.
//
// It exits 0 with a clear SKIP line when no GitHub token is discoverable. When
// a token exists it checks the authenticated user's (or
// `GITHUB_PR_LIVE_LOGIN`'s) authored PRs against structural invariants, without
// hardcoding any account, repository, PR number, title, or comment. The token
// is never printed or written to disk, and payloads/errors are checked for
// token leakage. Snapshots are disabled so this script never touches the local
// cache.
//
// Run: node tests/live-smoke.mjs

import assert from 'node:assert/strict'

import {
  GitHubError,
  GitHubManager,
  classifyReviewBody,
  discoverToken,
  resolveConfig,
} from '../lib/github.js'

let checks = 0
async function check(label, fn) {
  await fn()
  checks += 1
  console.log(`ok ${checks} - ${label}`)
}

function assertTimelineShape(label, detail) {
  const counts = detail.counts
  const issueEntries = detail.timeline.filter((entry) => entry.kind === 'issue')
  const reviewEntries = detail.timeline.filter((entry) => entry.kind === 'review')
  const threadEntries = detail.timeline.filter((entry) => entry.kind === 'thread')
  assert.equal(issueEntries.length, counts.issueComments, `${label}: issue count`)
  assert.equal(reviewEntries.length, counts.humanReviews, `${label}: human review count`)
  assert.equal(threadEntries.length, counts.threads, `${label}: thread count`)
  const inline = threadEntries.reduce((sum, thread) => sum + thread.comments.length, 0)
  assert.equal(inline, counts.inlineComments, `${label}: inline comment count`)
  assert.equal(counts.total, counts.issueComments + counts.humanReviews + counts.inlineComments, `${label}: total`)
  assert.equal(counts.autoReviewRounds, detail.autoReview.rounds.length, `${label}: autoReviewRounds`)
  assert.equal(counts.autoReviewBlocking, detail.autoReview.blockingCount, `${label}: autoReviewBlocking`)
  let previous = -Infinity
  for (const entry of detail.timeline) {
    const time = Date.parse(entry.createdAt)
    assert.ok(Number.isFinite(time), `${label}: timeline entry ${entry.id} has a createdAt`)
    assert.ok(time >= previous, `${label}: timeline ascending at ${entry.id}`)
    previous = time
  }
  // Auto-review summary reviews never appear on the human timeline.
  for (const entry of reviewEntries) {
    assert.equal(classifyReviewBody(entry.body), null, `${label}: human review ${entry.id} is not auto-review`)
  }
  // Replies are never auto-review; thread roots/comments keep author types.
  for (const thread of threadEntries) {
    assert.ok(thread.comments.length >= 1, `${label}: thread ${thread.id} has comments`)
    for (const comment of thread.comments) {
      assert.ok(['self', 'human', 'bot'].includes(comment.authorType), `${label}: authorType`)
      if (comment.isReply) assert.equal(comment.autoReview, false, `${label}: reply ${comment.id} not auto-review`)
    }
  }
}

async function main() {
  let token
  try {
    token = await discoverToken()
  } catch (error) {
    if (error instanceof GitHubError && error.code === 'github_no_token') {
      console.log('SKIP: no GitHub token discovered (set GH_TOKEN / GITHUB_TOKEN, or use gh/git-credentials); live smoke not run')
      return
    }
    throw error
  }
  assert.ok(typeof token === 'string' && token.length > 0, 'discovered token is non-empty')

  const configuredLogin = String(process.env.GITHUB_PR_LIVE_LOGIN || '').trim()
  const manager = new GitHubManager({
    config: resolveConfig({ login: configuredLogin }),
    token,
    snapshot: false,
  })

  let payload
  await check('list loads for the tracked account without exposing the token', async () => {
    payload = await manager.list({ force: true })
    assert.ok(payload && Array.isArray(payload.pullRequests) && Array.isArray(payload.groups), 'list payload shape')
    assert.equal(typeof payload.login, 'string', 'login string')
    assert.equal(typeof payload.viewer, 'string', 'viewer string')
    if (configuredLogin !== '') assert.equal(payload.login.toLowerCase(), configuredLogin.toLowerCase(), 'tracked login matches configured login')
    assert.equal(JSON.stringify(payload).includes(token), false, 'token must not appear in the list payload')
  })
  console.log(`   @${payload.login} (viewer @${payload.viewer}): ${payload.summary.total} PR(s), ${payload.summary.open} open, ${payload.summary.blocking} open blocking, ${payload.groups.length} repo folder(s)`)

  await check('summary and groups are internally consistent', async () => {
    const items = payload.pullRequests
    assert.equal(payload.summary.total, items.length)
    assert.equal(payload.summary.open, items.filter((pr) => pr.state === 'open').length)
    assert.equal(payload.summary.merged, items.filter((pr) => pr.status === 'merged').length)
    assert.equal(payload.summary.closed, items.filter((pr) => pr.status === 'closed').length)
    assert.equal(payload.summary.blocking, items.filter((pr) => pr.state === 'open' && pr.autoReview?.blocking === true).length)
    const grouped = payload.groups.flatMap((group) => group.pullRequests)
    assert.equal(grouped.length, items.length)
    for (const group of payload.groups) {
      assert.ok(group.pullRequests.every((pr) => pr.repo === group.repo), `group ${group.repo} contains only its repo`)
    }
  })

  if (payload.pullRequests.length === 0) {
    console.log(`PASS: ${checks} live checks passed (tracked account has no authored PRs; detail checks skipped)`)
    return
  }

  // Inspect up to six PRs to cover auto-review rounds and an inline thread with
  // a reply. Structure is asserted for every detail we fetch.
  const candidates = payload.pullRequests.slice(0, 6)
  let autoReviewDetail = null
  let replyDetail = null
  let firstDetail = null
  for (const candidate of candidates) {
    const detail = await manager.detail({ repo: candidate.repo, number: candidate.number })
    if (!firstDetail) firstDetail = detail
    assertTimelineShape(candidate.id, detail)
    assert.equal(detail.pullRequest.id, candidate.id, `${candidate.id}: detail matches list item`)
    assert.equal(JSON.stringify(detail).includes(token), false, `${candidate.id}: token must not appear in detail`)
    if (!autoReviewDetail && detail.autoReview.present && detail.autoReview.rounds.length > 0) autoReviewDetail = detail
    if (!replyDetail && detail.timeline.some((entry) => entry.kind === 'thread' && entry.comments.some((comment) => comment.isReply))) replyDetail = detail
    if (autoReviewDetail && replyDetail) break
  }

  await check('detail structure and timeline counts match for fetched PRs', async () => {
    assert.ok(firstDetail, 'at least one detail fetched')
    assertTimelineShape(firstDetail.pullRequest.id, firstDetail)
    for (const detail of [autoReviewDetail, replyDetail]) {
      if (detail) assertTimelineShape(detail.pullRequest.id, detail)
    }
  })

  if (autoReviewDetail) {
    await check('auto-review detail carries verdict, score, rounds, and stale flag', async () => {
      const auto = autoReviewDetail.autoReview
      assert.ok(auto.verdict === 'clean' || auto.verdict === 'blockers' || auto.verdict === 'gate', 'auto-review verdict')
      assert.ok(auto.rounds.length >= 1, 'at least one auto-review round')
      assert.ok(typeof auto.rounds[0].body === 'string', 'latest round has a body')
      assert.equal(typeof auto.blocking, 'boolean', 'blocking boolean')
      assert.equal(typeof auto.stale, 'boolean', 'stale boolean')
      if (auto.commit && autoReviewDetail.pullRequest.headSha) {
        assert.equal(auto.stale, !autoReviewDetail.pullRequest.headSha.toLowerCase().startsWith(auto.commit.toLowerCase()), 'stale matches head vs reviewed commit')
      }
      assert.equal(autoReviewDetail.timeline.some((entry) => entry.kind === 'review' && entry.body && classifyReviewBody(entry.body) !== null), false, 'auto-review summaries are not duplicated in the human timeline')
    })
  } else {
    console.log('note: no auto-review summary found in the first six PRs; auto-review checks skipped')
  }

  if (replyDetail) {
    await check('inline thread exposes an auto-review root and a reply', async () => {
      const thread = replyDetail.timeline.find((entry) => entry.kind === 'thread' && entry.comments.some((comment) => comment.isReply))
      assert.ok(thread, 'reply thread exists')
      assert.ok(thread.comments.some((comment) => comment.isReply === true), 'reply flagged')
      for (const comment of thread.comments) {
        if (comment.isReply) assert.equal(comment.autoReview, false, 'reply is not auto-review')
      }
      const reply = thread.comments.find((comment) => comment.isReply === true)
      assert.ok(['self', 'human', 'bot'].includes(reply.authorType), 'reply authorType')
    })
  } else {
    console.log('note: no inline reply found in the first six PRs; reply checks skipped')
  }

  await check('missing PR is a 404 and the error never contains the token', async () => {
    let error = null
    try {
      await manager.detail({ repo: firstDetail.pullRequest.repo, number: 999999999 })
    } catch (caught) {
      error = caught
    }
    assert.ok(error instanceof GitHubError, 'GitHubError thrown')
    assert.equal(error.status, 404, '404 status')
    assert.equal(error.code, 'github_not_found', 'github_not_found code')
    assert.equal(String(error.message).includes(token), false, 'token must not appear in the error message')
  })

  console.log(`PASS: ${checks} live checks passed (read-only; snapshots disabled)`)
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
