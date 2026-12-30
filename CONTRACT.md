# dsh-github-prs — internal contract

This document is the single source of truth for the Host, Client, and tests of
the **My pull requests** plugin. The plugin is read-only toward GitHub: it
never comments, approves, closes, or edits anything.

## Identity

| Item | Value |
| --- | --- |
| Directory | `dsh-plugins/github-prs` |
| Package | `dsh-github-prs` |
| Bundle row id | `github-prs` |
| Sidebar panel id | `github-prs` |
| Main slot key | `github-prs` |
| Host API prefix | `/github-prs/api` |
| Agent tools | `github_pr_list`, `github_pr_read` |
| Locale namespace | `dsh-github-prs` |

## Config

`resolveConfig(raw)` validates unknown keys and clamps numeric values.

| Key | Default | Range | Meaning |
| --- | --- | --- | --- |
| `login` | `''` | string | GitHub login whose authored PRs are tracked. Empty means the token owner. |
| `maxPullRequests` | `100` | 1–200 | Maximum PRs retained; newest-updated first when capped. |
| `refreshMs` | `300000` | 15000–600000 | Client poll cadence (five minutes), returned in the list payload. |
| `requestTimeoutMs` | `45000` | 2000–120000 | Per GitHub HTTP request timeout (GitHub can be slow through a proxy). |
| `cacheTtlMs` | `15000` | 0–300000 | Host-side list/detail cache TTL; `force` bypasses it. |
| `snapshotFile` | `''` | string | Optional snapshot path; empty uses `$XDG_CACHE_HOME/dsh-github-prs/snapshot.json` or `~/.cache/dsh-github-prs/snapshot.json`. Relative paths resolve against `home`. |

## Snapshot cache

Every successful `list()` / `detail()` payload is also written to a local
snapshot cache so reopening the page is instant:

- The snapshot is a single JSON file (`version: 1`) containing `login`,
  `savedAt`, one `list` payload, and up to `SNAPSHOT_MAX_DETAILS` (30) most
  recently viewed detail payloads keyed by `owner/repo#number` in lowercase.
- It contains only the sanitized payloads; the GitHub token is never written.
  Writes are atomic (temp file + rename) with mode 0600; the directory mode is
  0700. A corrupt, unreadable, or foreign-account snapshot is ignored and
  replaced by the next successful fetch.
- Snapshots are keyed by the tracked `login`: when `config.login` is set, a
  snapshot whose `login` differs is ignored.
- Snapshot reads (`listSnapshot()` / `detailSnapshot({repo, number})`) never
  touch the network and never throw for a missing/corrupt file. `snapshot: false`
  on a `GitHubManager` disables all snapshot reads/writes (used by offline
  tests and live smoke).
- Tests and live smoke disable snapshots so they never overwrite the real cache.

Unknown config keys are an error. `Config` uses the StandardSchemaV1 shape from
`dsh-codex-sessions/index.js`.

## GitHub access and token discovery

No `gh` CLI is required. The Host uses the GitHub REST and GraphQL APIs with a
token discovered in this order:

1. `process.env.GH_TOKEN`
2. `process.env.GITHUB_TOKEN`
3. `~/.config/gh/hosts.yml` → `github.com` → `oauth_token`
4. `~/.git-credentials` → the password of the `https://…@github.com` entry

The token is never returned to the Client, written into tool results, placed in
error messages, or logged. Discovery is injectable for tests
(`env`, `home`, `readFile`, `token`).

`login` is resolved as: explicit `config.login`, else the authenticated viewer
from `GET /user`. The viewer is still fetched for the header. The search query
is `is:pr author:<login> sort:updated-desc`.

Errors use `GitHubError extends Error` with `.status` (HTTP-like), `.code`, and
`.message`:

| Status | Code | When |
| --- | --- | --- |
| 400 | `bad_request` | Invalid `repo`/`number`/arguments |
| 401 | `github_no_token` | No token found |
| 401 | `github_unauthorized` | GitHub rejects the token |
| 403 | `github_forbidden` | Access denied without a rate-limit signal |
| 404 | `github_not_found` | PR/repo missing or not visible to the token |
| 429 | `github_rate_limited` | Rate limit exhausted; message names the reset time |
| 502 | `github_graphql` | GraphQL returned errors without usable data |
| 503 | `github_unreachable` | Network failure / timeout |

## Status classification

Exactly one of four labels:

- `merged` — GitHub `merged === true` (REST: `merged_at != null`)
- `closed` — closed and not merged
- `draft` — open and draft
- `ready` — open and not draft

`merged` wins over `closed`; open states split on draft.

## CI aggregation

GraphQL list data comes from
`commits(last: 1).nodes[0].commit.statusCheckRollup.contexts.nodes` and must
request `__typename`:

- `CheckRun`: `name`, `status`, `conclusion`
- `StatusContext`: `context`, `state`

REST detail data comes from `/commits/{sha}/check-runs` and
`/commits/{sha}/status` (the `statuses` array).

Each check is normalized to:

```js
{ name: 'build', state: 'pass', raw: 'SUCCESS', app: 'github-actions', url: 'https://…' }
```

`state` is one of `pass`, `fail`, `pending`, `skipped`, `neutral`.
Mapping rules:

- CheckRun `conclusion`: `SUCCESS` → pass; `NEUTRAL` → neutral;
  `SKIPPED` → skipped; `FAILURE`, `CANCELLED`, `TIMED_OUT`,
  `ACTION_REQUIRED`, `STARTUP_FAILURE` → fail; `STALE` → pending.
- CheckRun with a non-`COMPLETED` status → pending regardless of conclusion.
- StatusContext: `SUCCESS` → pass; `FAILURE`, `ERROR` → fail;
  `PENDING`, `EXPECTED` → pending.

Aggregate:

```js
{
  state: 'pass' | 'fail' | 'pending' | 'none',
  total: 4, passed: 3, failed: 0, pending: 0, skipped: 1, neutral: 0,
  checks: [ /* normalized checks */ ]
}
```

- `total === 0` → `none`
- any `fail` → `fail`
- else any `pending` → `pending`
- else → `pass` (skipped/neutral still count toward the aggregate and are
  listed in the counts)

`totalCount` on the GraphQL contexts connection may be present; if more
contexts exist than the requested page, the Host adds one list warning rather
than silently implying the counts are complete. (Current PRs have 4 contexts.)

## Auto-review parsing

The auto reviewer posts a summary review with a hidden marker. Preferred form:

```html
<!-- dsh-auto-review v2 · round 2/3 · verdict blockers · commit abc123def456 · findings 0 blocking/1 nit · score 73/100 -->
```

Parse from the **latest** matching review (by `submittedAt`, tie-break on
input order):

- `round`: `"2/3"`
- `verdict`: `clean` | `blockers` | `gate`
- `commit`: short or full SHA as written
- `blockingCount`: marker count, but never lower than the visible
  `Findings: N blocking` line or `**Merge verdict: N blocking finding…**` line.
  A `blockers` verdict with all counts zero is still `blocking: true` with
  `blockingCount >= 1`.
- `nitCount`: max of marker and visible `Findings:` nit count.
- `score`: marker `score NN/100`, else `**Score: NN/100**`, else `null`.
- `blocking`: `verdict === 'blockers' || blockingCount > 0`
- `gate`: `verdict === 'gate'`
- `approved`: review state `APPROVED`
- `stale`: `commit` does not prefix-match the current `headSha`
- `source`: `'marker'`

Legacy fallback (reviews without the v2 marker):

- body has `**Merge verdict:` or `Verdict: **not ready to merge**` /
  `Verdict: **ready to merge**`
- `verdict`: `clean` when it says `no blocking findings` / `ready to merge`
  (and not `not ready`), else `blockers`
- `blockingCount` / `nitCount` from `Findings: N blocking · M nit`,
  `N blocking finding(s)`, or `N P1` / `N P2` wording; minimum 1 when verdict
  is `blockers`
- `score`, `round`, `commit` are parsed when present, otherwise `null`
- `approved`: `state === 'APPROVED'` or text `— approved.`
- `source`: `'legacy'`

Pre-v2 reports that use only `## Review — head` / `Reviewed at head` headings
without a `Merge verdict`/`Verdict` line are not classified as auto-review
rounds; they stay in the human review timeline. Use the v2 marker or a legacy
`Merge verdict`/`Verdict` line when supported reports matter.

No matching review:

```js
{
  present: false, blocking: false, blockingCount: 0, nitCount: 0,
  score: null, verdict: null, gate: false, stale: false, approved: false,
  commit: null, round: null, reviewedAt: null, author: null, url: null,
  source: null, state: null, body: ''
}
```

`reviews(last: 50)` is requested in the list query; detail fetches all reviews
with REST pagination and builds `rounds` newest-first from every auto-review
summary review. Auto-review summary reviews are excluded from the human
timeline; their inline comments remain in review threads.

## List payload (`GET /github-prs/api/state`)

Query:

- optional `refresh=1` / `refresh=true` forces a GitHub re-fetch;
- optional `snapshot=1` returns the local list snapshot immediately without
  touching GitHub. The response adds `snapshot: true` and
  `snapshotSavedAt: ISO|null`; with no usable snapshot it is
  `{ ok: true, snapshot: false }`. `refresh=1` wins over `snapshot=1`.

```js
{
  ok: true,
  login: 'octo-dev',
  viewer: 'octo-dev',
  generatedAt: '2026-12-30T09:00:00.000Z',
  refreshMs: 300000,
  summary: {
    total: 6, open: 3, ready: 1, draft: 2, merged: 2, closed: 1,
    blocking: 1,     // open PRs with autoReview.blocking
    gate: 0,         // open PRs with autoReview.gate
    ciFailed: 0,     // open PRs with ci.state === 'fail'
    ciPending: 0     // open PRs with ci.state === 'pending'
  },
  groups: [
    {
      repo: 'acme/widget',
      count: 4,
      openCount: 2,
      updatedAt: '2026-12-28T17:15:56.000Z',
      pullRequests: [ /* list items */ ]
    }
  ],
  pullRequests: [ /* same list items, flat */ ],
  warnings: [ /* short display strings */ ]
}
```

List item:

```js
{
  id: 'acme/widget#42',
  repo: 'acme/widget',
  repoOwner: 'acme',
  repoName: 'widget',
  number: 42,
  title: '…',
  url: 'https://github.com/acme/widget/pull/42',
  state: 'open',              // GitHub open/closed
  draft: true,
  merged: false,
  status: 'draft',            // ready | draft | merged | closed
  author: 'octo-dev',
  baseRef: 'main',
  headRef: 'feature/draft-stream',
  headSha: 'abc123def456…',
  createdAt: '2026-12-28T…Z',
  updatedAt: '2026-12-28T…Z',
  mergedAt: null,
  ci: { /* aggregate; checks: [{ name, state, raw }] */ },
  autoReview: {
    present: true, blocking: true, blockingCount: 1, nitCount: 0,
    score: 73, verdict: 'blockers', gate: false, stale: false,
    approved: false, commit: 'abc123def456', round: '3/3',
    reviewedAt: '2026-12-28T17:15:56Z', author: 'review-bot',
    url: 'https://github.com/…/pull/42#pullrequestreview-…',
    source: 'marker'
  }
}
```

List `autoReview` omits `body`; it includes `source` for transparency. It may
also include `state` and `body` omitted. `ci.checks` entries have no URLs in
the list (GraphQL does not provide them).

Group ordering: `openCount` descending, then latest `updatedAt` descending,
then repo name ascending.

Item ordering inside a group: `ready`, `draft`, `merged`, `closed`; then
`updatedAt` descending, then number descending.

Summary `blocking/gate/ciFailed/ciPending` count **open** PRs only.

## Detail payload (`GET /github-prs/api/pr?repo=owner/name&number=123`)

Query: `repo` must match `^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$`; `number` is a
positive integer. Optional `refresh=1`. Optional `snapshot=1` returns the
local detail snapshot for that PR with `snapshot: true` and
`snapshotSavedAt`; a miss is `{ ok: true, snapshot: false }`. `refresh=1` wins
over `snapshot=1`; validation/auth still apply.

```js
{
  ok: true,
  generatedAt: '2026-12-30T09:00:00.000Z',
  pullRequest: {
    /* all list-item fields plus: */
    body: '…',
    additions: 12, deletions: 3, changedFiles: 2,
    mergeable: true, mergeableState: 'clean',
    labels: [{ name: 'bug', color: 'd73a4a' }]
  },
  ci: {
    /* aggregate, checks from REST with app/url/raw, including StatusContext rows */
  },
  autoReview: {
    /* latest summary plus body, state, source, and: */
    rounds: [
      {
        /* summary fields */ body: '…', state: 'COMMENTED', source: 'marker'
      }
    ]
  },
  timeline: [ /* ascending by createdAt */
    {
      kind: 'issue', id: 'issue-123', author: 'octo-dev',
      authorType: 'self', body: '…', createdAt: '…', url: '…'
    },
    {
      kind: 'review', id: 'review-456', author: 'reviewer',
      authorType: 'human', state: 'APPROVED', body: '…',
      createdAt: '…', url: '…'
    },
    {
      kind: 'thread', id: '9000000001', path: 'tests/x.py',
      line: 444, originalLine: 444, autoReview: true,
      createdAt: '…', url: '…', diffHunk: '@@ -440,7 +440,9 @@',
      comments: [
        {
          id: '9000000001', author: 'review-bot', authorType: 'human',
          body: '**P1** — …', createdAt: '…', url: '…',
          autoReview: true, isReply: false
        },
        {
          id: '9000000002', author: 'octo-dev', authorType: 'self',
          body: 'Fixed in …', createdAt: '…', url: '…',
          autoReview: false, isReply: true
        }
      ]
    }
  ],
  counts: {
    issueComments: 1, humanReviews: 1, threads: 1,
    inlineComments: 2, autoReviewRounds: 3, autoReviewBlocking: 1,
    total: 4
  },
  warnings: []
}
```

Rules:

- `authorType`: `'self'` when author login equals the PR author; `'bot'` when
  the login ends with `[bot]`; otherwise `'human'`.
- `autoReview` on an inline comment is true when its
  `pull_request_review_id` belongs to a review classified as auto-review, or
  its body starts with `**P0** —`, `**P1** —`, or `**P2** —` from the same
  auto-review author. Replies are never auto-review, even inside an
  auto-review thread.
- Review threads group by `in_reply_to_id` (recursively to the root). A reply
  whose parent is outside the fetched pages becomes its own thread.
- A thread's `diffHunk` is the root review comment's `diff_hunk` (empty string
  when GitHub does not return one).
- Timeline review entries are human review summaries only: non-auto-review
  reviews with a non-empty body, or `APPROVED` / `CHANGES_REQUESTED` even with
  an empty body. Empty `COMMENTED` reviews are omitted (their inline comments
  are in threads). Auto-review summary reviews are omitted from the timeline
  (shown in `autoReview.rounds`).
- Timeline ordering is ascending by `createdAt`; ties keep a stable order
  (issue, review, thread). Threads sort by root comment time and keep comments
  ascending.
- REST review comments include replies; paginate issue comments, reviews, and
  review comments up to 500 each (5 pages of 100) before warning.
- Detail `autoReview.rounds` are newest-first; `autoReview` top-level is the
  newest round, or the empty shape with `body: ''`, `rounds: []`.
- `counts.total` = issue comments + human reviews + all inline comments.
- Warnings are short English strings; the Client translates known error codes
  and shows warning text as-is.

All names, counts, repositories, PR numbers, comments, and hashes in the
examples above are fictional placeholders. The timeline snippet is illustrative
and matches the `counts` numbers shown.

## HTTP handler

`createApiHandler({ manager, config })` exported from `index.js`; mirrors
`dsh-codex-sessions`:

- route prefix `/github-prs/api`; routes `state` and `pr` only, GET only;
  both accept `snapshot=1` for local reads and `refresh=1` for forced GitHub
  reads
- requires an `owner` principal (`assertOwner`); rejects non-owner with 403
- validates query parameters; catches `GitHubError` and generic errors
- returns `{ ok: false, error: { code, message } }` with the mapped status
- response headers: `content-type: application/json; charset=utf-8`,
  `cache-control: no-store`

## Agent tools

`createToolDefinitions({ manager, config })`:

- `github_pr_list`: optional `status` (`all` default, `open`, `merged`,
  `closed`, `blocking`, `ci_failed`), optional `repo`, optional `refresh`.
  Returns the list payload filtered/grouped consistently; tool output must be
  lossless JSON. `blocking` means **open** PRs with
  `autoReview.blocking || autoReview.gate`; `ci_failed` means **open** PRs
  with `ci.state === 'fail'` (the same open-only scope as the summary
  counters). Render a compact text summary with one line per PR plus group
  headings.
- `github_pr_read`: required `repo` (owner/name) and `number`, optional
  `refresh`. Returns the detail payload (possibly heavy; cap body text at
  20k chars per comment? Preserve comments as data, truncate only in render
  if needed). Render summary, latest auto-review verdict/score, CI, and a
  count/list of human-visible comments/threads, including human replies.

Both tools rethrow errors as tool failures with `.code` and a short message;
never include tokens or raw headers.

## Client

- `client.js` registers `sidebar.panellist` id `github-prs` order 31 and `main`
  key `github-prs`; locale namespace `dsh-github-prs`; requires only `react`.
- Uses only `--dsw-alias-*` theme tokens (plus `--dsh-frame-top-clearance`
  for the macOS header, as codex does); no harness package imports.
- Page:
  - Header: title, tracked login, summary chips (total / open / blocking /
    CI failed), refresh button, search input, status filter chips
    (全部 / 开放 / 已合并 / 已关闭 / 阻塞中 maybe) — exact labels in locale.
  - Left list grouped into repository **folders**: each repo is a bordered card
    with a sticky, brand-tinted folder bar containing a folder icon, owner
    initials badge, `owner/name`, count pills (`N PRs`, `N open`, `N blocking`
    when > 0), and a rotating chevron. Clicking the bar toggles that folder
    (`aria-expanded`); collapse state persists in
    `localStorage[dsh-github-prs:collapsed-repos]`. The list head has
    `Expand all` / `Collapse all` buttons (disabled when already fully
    expanded/collapsed). Collapsing the current PR's folder keeps its detail
    visible; expanding a folder with no selection selects its first PR. Rows
    show `#number`, title, status badge (`ready`/`draft`/`merged`/`closed`),
    CI badge, auto-review badge (`blocking`/`clean`/`gate`/`unreviewed` with
    score), relative updated time, and selected state. Clicking a row selects
    it and loads detail.
  - Right detail: PR header (title, repo#number, status, author, branches,
    updated time, GitHub link), summary strip (CI counts, auto-review
    verdict/score/blocking/staleness, comment counts), PR description
    collapsible, auto-review card (latest body with Markdown, older rounds in
    collapsible list), CI checks list, and discussion timeline (issue comments,
    human reviews, inline review threads with human replies; auto-review
    comments labelled). Markdown rendering must be safe (React elements only,
    no `dangerouslySetInnerHTML`), external links `target="_blank"` +
    `rel="noreferrer noopener"` and only `http(s)` URLs.
  - Loading, empty, error, stale-refresh and missing-token states. Errors show
    code-specific guidance and a retry button. If list refresh fails after a
    successful load, keep the old data and show a warning banner.
  - Responsive: single-column list/detail with a sticky detail bar/back button
    at <= 960px; works in light and dark themes; minimum usable at 390px.
  - On open, first request `state?snapshot=1` (and `pr?...&snapshot=1` for the
    selected PR). If a snapshot exists it is rendered immediately with a
    `Snapshot` badge and the live GitHub refresh runs in the background; the
    badge clears when fresh state arrives. If no snapshot exists, fall back to
    the normal blocking load. While a snapshot list is shown, its
    `snapshotSavedAt`/`generatedAt` drives the "Updated" time; the background
    refresh starts a spinner in the refresh button.
  - Poll list every `refreshMs` (five minutes by default; pause when
    `document.hidden`; refresh immediately on becoming visible if the interval
    elapsed). The selected detail is reloaded on every successful list refresh
    (snapshot first, then live) so new comments, CI, and review rounds are
    picked up; a failed list refresh keeps the previous list (or snapshot) with
    a retry notice in the header, including the error title. Manual refresh
    forces `refresh=1` for both list and detail; a click landing during a
    silent poll queues one forced refresh instead of being dropped.
  - Auto-select the first PR in an expanded folder on first load so the page is
    not blank; on narrow screens the list stays visible until the user opens a
    row. A manually collapsed folder keeps the selected PR's detail; changing
    filters/search moves selection to the first PR in an expanded matching
    folder (or clears it when every matching folder is collapsed). Selecting a
    row moves keyboard focus to the detail heading; "Back to list" returns
    focus to the selected row. Search/filter changes reset the list scroll and
    refocus the search box when it was cleared.
  - No write actions toward GitHub and no token input in the UI (token lives
    on the Host).
- Accessibility: buttons have labels/titles, selected row uses aria-current,
  filter chips use aria-pressed, search has aria-label, focus-visible outline.

## Testing

- `tests/github.test.mjs`: pure parsing/aggregation/threading/grouping plus
  `GitHubManager` against an injected fake fetch (pagination, cache, force,
  token discovery, error mapping).
- `tests/host-harness.mjs`: route auth/validation/happy-path and tool
  definitions against a fake manager; no network.
- `tests/live-smoke.mjs`: optional read-only live GitHub smoke if a token
  exists (or `GITHUB_PR_LIVE_LOGIN` names the tracked account); checks
  anonymous structural invariants, timeline counts, auto-review rounds, an
  inline reply, and token redaction. Never hardcodes an account, repository,
  PR, title, or commit; never mutates GitHub; skips cleanly with no token.
- `tests/client-static.mjs`: source invariants (allowed tokens, no forbidden
  imports, no dangerous HTML, panel registration) plus a mocked React render
  covering list grouping, row selection/detail fetch, comments rendering, and
  error/empty states if a lightweight shim is practical.
