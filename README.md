# dsh-github-prs

Track your authored GitHub pull requests inside DSH Web. PRs are grouped into collapsible repository folders and labelled `ready`, `draft`, `merged`, or `closed`, with CI status and the auto-review blocking verdict, score, and round. Open a PR to read its description, CI checks, auto-review rounds, and full discussion timeline — including inline review threads and human replies. Lists and viewed PR details are cached locally so reopening the page is instant while GitHub refreshes in the background.

The plugin is **read-only** toward GitHub: it never comments, approves, requests changes, closes, or merges PRs.

中文说明：[README.zh-CN.md](./README.zh-CN.md).

## Features

| Entry point | What it does |
|---|---|
| Sidebar **My pull requests** | Repository-folder cards (expand/collapse individually or all at once, remembered across opens) with folder icon, owner-initials badge, PR/open/blocking counts; status, CI, and auto-review badges; status/blocking/CI-failed filters; search; detail pane; snapshot-first open + background refresh; manual refresh and five-minute auto refresh |
| PR detail | Overview and status, CI check list, latest auto-review round plus history (verdict, blocking count, nit count, score, commit, staleness), description, chronological discussion timeline |
| Discussion timeline | Issue comments, human review summaries (including empty-body approvals), inline review threads with replies; auto-review inline comments are labelled; auto-review summary rounds live in the auto-review section and are not duplicated in the timeline |
| Agent tool `github_pr_list` | Lists/filters PRs by status or repo with summaries and grouped output |
| Agent tool `github_pr_read` | Reads one PR's description, CI, auto-review rounds, complete timeline, and replies |

## Status and data semantics

### PR status

| Label | Meaning |
|---|---|
| `ready` | Open and not a draft |
| `draft` | Open and a draft |
| `merged` | Merged |
| `closed` | Closed without merging |

### Repository folders and ordering

- PRs are grouped by target repository (`owner/name`); each repository is a bordered folder card with a brand-tinted sticky header, folder icon, owner-initials badge, `owner/name`, count pills (`N PRs`, `N open`, `N blocking` when > 0), and a rotating chevron.
- Click a folder header to expand/collapse it. Collapse state is stored in `localStorage` under `dsh-github-prs:collapsed-repos`; the list header has **Expand all / Collapse all**. Collapsing the folder that contains the selected PR keeps its detail visible; expanding a folder with no selection selects its first PR.
- Repository folders are ordered by open-PR count descending, then latest update descending, then repository name.
- PRs inside a folder are ordered `ready` → `draft` → `merged` → `closed`, then updated time descending, then number descending.
- The default view includes all states (including merged/closed history); filters can narrow to open, merged, closed, blocking, or CI failed.

### CI

- Source: check runs and commit statuses for the latest head commit.
- Each check is normalized to `pass`, `fail`, `pending`, `skipped`, or `neutral`.
- Aggregate state:
  - no checks → `none` ("No CI");
  - any failure/cancelled/timed-out/action-required/startup-failure → `fail` ("CI failed");
  - else any queued/in-progress → `pending` ("CI running");
  - else → `pass` ("CI passed", with skipped/neutral items listed separately).
- Row badges show only the aggregate. Open a PR to see each check, its raw result, source app (when GitHub provides it), and details link.

### Auto review

The plugin recognises DSH auto-review summaries:

1. **v2 marker** (preferred):

   ```html
   <!-- dsh-auto-review v2 · round 3/3 · verdict blockers · commit abc123def456 · findings 1 blocking/0 nit · score 73/100 -->
   ```

   `verdict` is `clean`, `blockers`, or `gate`; `score` is 0–100.
2. **Legacy fallback** for reviews without the marker that use `**Merge verdict:` / `Verdict: **not ready to merge**` wording. Missing score/round/commit fields stay empty.

Display rules:

- **Blocking**: `verdict=blockers` or a visible blocking count above zero. The blocker count is the maximum of the marker, `Findings: N blocking`, and `Merge verdict: N blocking finding` — some rounds keep an existing blocker while reporting only new blockers in the marker.
- **Gate**: `verdict=gate` means no semantic blocking, but the repository gate failed. It is shown separately and is included in the "Blocking" filter for open PRs.
- **Score**: `NN/100`; legacy reviews without a score show no score rather than `0`.
- **Round**: `round 3/3` appears as "round 3/3"; earlier summaries are collapsed under "Earlier review records".
- **Stale**: when the reviewed commit is not the current head, the badge and card show "stale" with a warning.
- **Approved vs clean**: an `APPROVED` latest round shows "Approved"; otherwise a clean round shows "Clean".
- Auto-review inline comments (`**P0** —`, `**P1** —`, `**P2** —` roots) stay in their inline threads and are labelled as auto review.

Pre-v2 reports that use only `## Review — head` / `Reviewed at head` headings without a `Merge verdict`/`Verdict` line are not classified as auto-review rounds; they remain in the human review timeline. Other bots without these markers are also treated as ordinary reviews/comments (a `[bot]` login still gets a "Bot" label).

### Comments and replies

The detail pane shows, oldest first:

- issue comments;
- human review summaries (non-auto-review reviews with a body, plus empty-body `APPROVED` / `CHANGES_REQUESTED` reviews);
- inline review threads grouped by file/line, with root comments and replies in order; replies are indented and marked.

Author labels: `Me` (the PR author), `Human`, `Bot` (`[bot]` login), and `Auto review`. Every comment/thread has a link to its GitHub location; inline threads can expand their diff hunk. The summary's "Discussion N" equals issue comments + human reviews + inline comments (including replies); the section header counts timeline cards.

## Snapshot and instant open

- After every successful list/detail read, the Host writes a sanitized payload snapshot to `~/.cache/dsh-github-prs/snapshot.json` (override with `snapshotFile`; file mode 0600, directory 0700). The snapshot contains PR data only — **never the token**; a corrupt, older-format, or different-account snapshot is ignored and replaced by the next successful fetch.
- On open, the page requests `state?snapshot=1` first and renders the snapshot immediately with a **Snapshot** badge; it then fetches fresh data from GitHub in the background and clears the badge when fresh state arrives. Only the first run or a cleared cache shows the blocking "Loading GitHub pull requests…" state.
- Selecting a PR also reads its local detail snapshot first; PRs you have opened before render immediately, then refresh live. A PR you have never opened still waits for one detail request, while the list remains usable.
- Up to 30 most recently viewed PR details are kept (oldest evicted); there is one list snapshot. Delete the file to reset the cache.
- Manual refresh and background refresh update the snapshot. Failures keep the snapshot/previous data and show a retry notice.

## Installation

Requirements: DSH Web (plugin declares `engines.dsh: ^0.4.0-rc.2`), Node.js >= 22.19, and a GitHub token available on the Host (see below).

### Install through DSH (recommended)

1. Open the **Plugins** page in DSH.
2. Choose **Add plugin → Install third-party plugin**.
3. Enter the repository URL:

   ```text
   https://github.com/lllszzz/dsh-github-prs
   ```

4. Install and enable the plugin, then refresh DSH. **My pull requests** appears in the left sidebar.

Equivalent CLI install:

```bash
dsh plugin --profile web add -w https://github.com/lllszzz/dsh-github-prs
```

### Local development install

```bash
git clone https://github.com/lllszzz/dsh-github-prs.git
cd dsh-github-prs
dsh plugin --profile web add -w file:"$(pwd)"
```

The plugin has no third-party dependencies and no build step.

## Configuration

Override the `github-prs` row's `config` in the profile's `cordis.patch.yml`:

| Key | Default | Meaning |
|---|---|---|
| `login` | `''` (token owner) | GitHub login whose authored PRs are tracked |
| `maxPullRequests` | `100` | Maximum PRs kept (1–200); newest updated first when capped |
| `refreshMs` | `300000` | Auto-refresh interval: **5 minutes** by default (15–600 seconds); paused while the tab is hidden |
| `requestTimeoutMs` | `45000` | Per-request GitHub timeout (2–120 seconds) |
| `cacheTtlMs` | `15000` | Host TTL cache (0–300 seconds); manual refresh bypasses it |
| `snapshotFile` | `''` | Snapshot path; empty uses `$XDG_CACHE_HOME/dsh-github-prs/snapshot.json` or `~/.cache/dsh-github-prs/snapshot.json` |

Unknown keys are rejected; numeric values are clamped. The shipped patch leaves `login` empty so the plugin follows the token owner; set it explicitly to track another account.

## GitHub credentials

No `gh` CLI is required. The Host searches for a token in this order:

1. environment variable `GH_TOKEN`
2. environment variable `GITHUB_TOKEN`
3. `oauth_token` for `github.com` in `~/.config/gh/hosts.yml`
4. the password of the `github.com` entry in `~/.git-credentials`

- The token is only used in Host-side Authorization headers. It is never returned to the browser, included in tool output, written to the snapshot, or embedded in errors/logs.
- Private repositories appear only when the token can access them.
- To change credentials: set `GH_TOKEN`/`GITHUB_TOKEN` and restart DSH, or update `gh` / `git-credentials` and click Refresh. A missing token is shown with guidance and a retry button rather than a generic DSH login error.
- The plugin does not write to GitHub and does not collect analytics.

## Usage

1. Open **My pull requests** in the left sidebar.
2. The header shows the tracked account and last update time, plus a **Snapshot** badge while snapshot data is on screen. Use **Refresh** to force a live read.
3. Search by repo, number, title, or author; filter by all/open/merged/closed/blocking/CI failed (counts follow the search query; blocking and CI-failed count open PRs only).
4. Browse repository folders; click a header to expand/collapse (state is remembered), or use **Expand all / Collapse all**. The folder header sticks while scrolling.
5. Click a row to load the PR: header, summary cards (CI / auto review / discussion), collapsible description, auto-review latest round and history, CI checks, and the discussion timeline.
6. On narrow screens (≤960px) the list and detail are separate panes; the detail header stays sticky with **Back to list**.
7. The list refreshes every five minutes while open; opening the page triggers a background refresh immediately. Hidden tabs skip polling and refresh on return if the interval elapsed.

### Agent tools

- `github_pr_list`: optional `status` (`all`, `open`, `merged`, `closed`, `blocking`, `ci_failed`), `repo` (`owner/name`), and `refresh`; returns grouped data plus summary, with a compact text rendering. `blocking`/`ci_failed` are open-PR-only.
- `github_pr_read`: required `repo` + `number`, optional `refresh`; returns full detail, auto-review rounds, timeline, and counts, with a text rendering that includes comments and human replies.

Example prompt:

> List my open PRs blocked by auto review, then read the most blocked one and tell me what blocking findings remain and what I replied.

## Known limitations

- **Read-only**: no commenting, approving, requesting changes, closing, merging, or draft/ready toggles.
- **Authored PRs only**: search is `is:pr author:<login>` across all repositories; PRs where you are only a requested reviewer are not included.
- **Auto-review detection is heuristic**: DSH v2 markers and the legacy `Merge verdict`/`Verdict` wording are recognised. Earlier `## Review — head` reports without those cues are ordinary reviews; other review bots are not scored as auto review.
- **List auto-review window**: list badges parse the latest 50 reviews per PR. A PR with very many reviews may show incomplete list data (a warning says so); its detail reads up to 500 reviews and all rounds.
- **Caps**: at most 100 PRs by default (configurable to 200); detail collections (issue comments/reviews/review comments/checks) are capped at 500 items each with warnings; list CI contexts are capped at 50 with a warning. Snapshot keeps 30 viewed details.
- **CI is informational**: "CI passed" only reflects the checks on the current head, not branch protection, required checks, or mergeability.
- **Long review bodies** are fully expanded for the latest auto review, description, and human reviews (older auto-review rounds are collapsed). No per-comment collapse is provided in this version.
- **Markdown subset**: headings, paragraphs, emphasis, inline/fenced code, links, lists, blockquotes, tables, and `<details>`. Remote images are not loaded (shown as links); known HTML is stripped; angle-bracket placeholders such as `<pin>`/`<sha>` are preserved; `<script>`/`<style>` content is removed; only `http(s)` links are clickable.
- **No GitHub Enterprise**: fixed to `github.com` / `api.github.com`.
- **Polling, not push**: five-minute polling; manual refresh or reopening the page triggers a live read. When the tracked account changes or credentials are missing, snapshot data is not shown for a different login.
- **Snapshot staleness**: the snapshot is the last successful result; the Snapshot badge and background refresh make that visible. First run without a snapshot still waits for GitHub, which can take several seconds behind a proxy.

## Development and verification

```bash
npm run check      # node --check for Host, client, data layer, and tests
npm test           # offline: data layer + Host routes/tools + mocked client (no network, no credentials)
npm run test:live  # optional read-only live smoke; skips cleanly without a token
```

All tests use fictional repositories/accounts/PRs; no real GitHub data or tokens are committed. Verified:

- `tests/github.test.mjs` (59 checks): status classification, CI aggregation, auto-review marker/legacy/stale/blocking, threads/timeline/diff hunk, grouping/sorting, pagination and truncation warnings, cache, snapshot persistence/offline read/token-free writes, token discovery, error mapping.
- `tests/host-harness.mjs` (58 checks): owner auth, read-only method restrictions, validation, GitHub error mapping, snapshot routes (instant read, miss, refresh precedence, auth/validation), tool filters/rendering, config validation, `apply` wiring.
- `tests/client-static.mjs` (88 checks): theme-token and safety invariants, inline-code/angle-placeholder preservation, repository-folder collapse/expand/all/persistence, list/filter/search/detail/comments/human replies, snapshot-first then live refresh, 403/network/no-token/404 errors, retry and stale-refresh states (lightweight React/DOM shim).
- `tests/live-smoke.mjs`: optional read-only live checks against the authenticated account, using structural invariants only; no account, repository, PR, title, or commit is hardcoded.

**Verification boundary**: no browser control is available in the development environment, so actual visual appearance, real keyboard focus rings, light/dark themes, and 390px layout still require a browser check after installation. The mocked React/DOM tests are not a browser rendering check.

Internal contract and data shapes: [CONTRACT.md](./CONTRACT.md). Plugin detail doc: [docs/DETAIL.md](./docs/DETAIL.md).

## Repository layout

```text
index.js                Host: HTTP routes, agent tools, config validation, error mapping
client.js               Web UI: sidebar entry + My pull requests page + safe Markdown renderer
lib/github.js           Read-only GitHub data layer: GraphQL list, REST detail, auto review, CI, threads, snapshot
cordis.patch.yml        DSH bundle patch (inserts the plugin row on install)
locale/                 Plugin page title/description (zh / en)
docs/DETAIL.md          Plugin detail page (English + Chinese)
icon.svg                Original plugin icon
tests/                  Offline unit/Host/client tests + optional read-only live smoke
CONTRACT.md             Internal data/interface contract
README.zh-CN.md         Chinese README
```

## License

MIT; see [LICENSE](./LICENSE).
