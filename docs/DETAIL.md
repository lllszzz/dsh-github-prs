# My pull requests

Track your authored GitHub pull requests in DSH. Open **My pull requests** from the left sidebar. The plugin is read-only toward GitHub: it never comments, approves, closes, or merges anything.

## Using the page

- **Repository folders**: each target repository is a bordered folder card with a sticky brand-tinted header, folder icon, owner-initials badge, `owner/name`, count pills (`N PRs`, `N open`, `N blocking` when > 0), and a rotating chevron. Click the header to expand/collapse; the state is remembered in the browser. The list header has **Expand all / Collapse all**. Collapsing the selected PR's folder keeps its detail open; expanding a folder with no selection selects its first PR. Folders sort by open count, then latest update, then name; PRs inside sort `ready` → `draft` → `merged` → `closed`, then latest update.
- **Statuses**: `ready` = open and not draft; `draft` = draft; `merged` = merged; `closed` = closed without merging.
- **CI**: badges show `CI passed`, `CI failed`, `CI running`, or `No CI`. Open a PR for each check, its raw result, source app, and details link. "CI passed" only reflects the current head's checks, not branch protection or mergeability.
- **Auto review**: badges show `Blocking`, `Approved`, `Clean`, `Gate failed`, or `Not reviewed`, with a score when available. The detail card shows the latest round in full plus verdict, blocking/nit counts, round, commit, staleness, and older rounds collapsed. v2 `dsh-auto-review` markers and the legacy `Merge verdict`/`Verdict` format are recognised; other bots and older `## Review — head` reports remain ordinary reviews.
- **Search and filters**: search repo, number, title, or author; filter all / open / merged / closed / blocking / CI failed. Blocking and CI-failed only count open PRs, matching the summary counters.
- **Discussion and replies**: issue comments, human review summaries, and inline threads appear oldest first. Inline threads group by file/line and include the auto-review root and human replies. Labels: `Me`, `Human`, `Bot`, `Auto review`. Each thread can expand its diff context; links open the exact GitHub comment/review.
- **Snapshot and refresh**: after each successful read, the list and viewed PR details are saved to a local snapshot (`~/.cache/dsh-github-prs/snapshot.json` by default; no token; recent 30 details). Reopening shows the snapshot instantly with a **Snapshot** badge while GitHub refreshes in the background; the badge clears on success. A failed refresh keeps the snapshot/previous content with a retry notice. **Refresh** forces a live read; the page polls every five minutes while open and pauses in hidden tabs. The first run without a snapshot still loads from GitHub normally.
- **Narrow screens (≤960px)**: the list and detail are separate panes; the detail header stays sticky with **Back to list**. The list shows the first PR of an expanded folder selected; opening a row moves focus to the detail heading and going back returns focus to the row.

## Data and credentials

- A token is read on the Host only: `GH_TOKEN`, `GITHUB_TOKEN`, `~/.config/gh/hosts.yml`, then `~/.git-credentials`. It is never sent to the browser, stored in the snapshot, or included in tool output or errors.
- Private repositories require a token with access. Only PRs authored by the tracked account are included; PRs merely requesting your review are not.
- The list reads up to 100 PRs (configurable to 200), the latest 50 reviews per PR for list badges, and up to 500 items per detail collection. Truncation shows a warning; open the PR for all auto-review rounds.
- No GitHub Enterprise support; data is read from `github.com` / `api.github.com`.

## Agent tools

- `github_pr_list`: filter by `status` (`all`, `open`, `merged`, `closed`, `blocking`, `ci_failed`), `repo` (`owner/name`), and `refresh`; blocking/CI-failed are open-PR-only.
- `github_pr_read`: required `repo` and `number`, optional `refresh`; returns description, CI, auto-review rounds, timeline, and replies.

---

# 我的 PR（中文）

在 DSH 左侧栏打开 **我的 PR**，集中查看你作为作者的 GitHub PR。插件对 GitHub 只读，不会评论、批准、关闭或合并。

- **仓库文件夹**：每个仓库是一张独立卡片，吸顶标题栏带文件夹图标、仓库首字母色块、`owner/name`、`N 个 PR` / `N 开放` / `N 阻塞` 和旋转箭头；点标题栏展开/折叠，状态会记住；列表顶部可全部展开/全部折叠。折叠选中 PR 所在仓库时右侧详情保留；展开无选中项的仓库会选中其第一个 PR。
- **状态**：`ready` = 开放且非草稿；`draft` = 草稿；`merged` = 已合并；`closed` = 关闭未合并。
- **CI**：显示 `CI 通过`、`CI 失败`、`CI 运行中` 或 `无 CI`；点开可看逐项检查、原始结果、来源 App 和详情链接。
- **自动审查**：显示 `审查阻塞`、`审查批准`、`审查通过`、`门禁未过` 或 `未审查` 及分数；详情展示最新一轮全文、blocking/nit 数、轮次、提交、是否旧提交，以及折叠的历史记录。识别 DSH v2 标记和旧版 `Merge verdict`/`Verdict` 格式；其他 bot 和更早的 `## Review — head` 报告按普通评审显示。
- **搜索与筛选**：按仓库、编号、标题、作者搜索；筛选全部/开放/已合并/已关闭/阻塞/CI 失败。阻塞和 CI 失败只统计开放 PR。
- **讨论与回复**：普通评论、人工评审摘要、行内线程按时间排列；行内线程按文件和行号聚合，包含自动审查根评论和真人回复；标签为 `我`、`人工`、`机器人`、`自动审查`；可展开 diff 上下文并跳转 GitHub。
- **快照与刷新**：每次成功读取后，列表和看过的 PR 详情保存到本地快照（默认 `~/.cache/dsh-github-prs/snapshot.json`，不含 token，保留最近 30 个详情）。重新打开时先瞬间显示快照（带「快照」标签），后台再拉最新数据；成功后清除标签。刷新失败保留快照/上次内容并显示重试。右上角「刷新」强制实时读取；页面每 5 分钟自动刷新，后台标签页不轮询。首次没有快照时仍走正常加载。
- **窄屏（≤960px）**：列表和详情分屏显示，详情顶部吸顶「返回列表」；选中行后焦点移到详情标题，返回时焦点回到选中行。
- **凭据**：仅在 Host 端读取 `GH_TOKEN` / `GITHUB_TOKEN` → `~/.config/gh/hosts.yml` → `~/.git-credentials`；不会返回浏览器、写入快照或出现在工具输出/错误里。
- **范围与上限**：只跟踪你作为作者的 PR（不含只请你评审的 PR）；默认最多 100 个 PR（可配 200）；列表徽标读取每个 PR 最近 50 条评审；详情每类集合最多 500 项；超出会警告。不支持 GitHub Enterprise。

Agent 工具：`github_pr_list`（按状态/仓库筛选，`blocking`/`ci_failed` 只看开放 PR）、`github_pr_read`（读取单个 PR 的描述、CI、自动审查轮次、时间线和回复）。
