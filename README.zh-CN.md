# dsh-github-prs

在 DSH Web 界面里集中查看你作为作者的 GitHub PR：按目标仓库做成可展开/折叠的文件夹卡片，标注 `ready` / `draft` / `merged` / `closed`，同时显示 CI 是否通过、自动审查是否有 blocking、分数和轮次；点开一个 PR 可以看描述、CI 检查项、自动审查全文与历史轮次，以及完整讨论（包括行内评审线程和真人回复）。列表和看过的 PR 详情会保存到本地快照，重新打开页面时先瞬间显示快照、后台再更新 GitHub。

插件对 GitHub **只读**：不会评论、批准、请求修改、关闭、合并或切换 draft/ready。

English README: [README.md](./README.md).

## 功能

| 入口 | 内容 |
|---|---|
| 左侧栏 **我的 PR** | 按目标仓库分组的文件夹卡片（可逐个/全部展开或折叠，记住折叠状态）；仓库标题带文件夹图标、仓库首字母徽标、PR/开放/阻塞数量；状态徽标、CI 徽标、自动审查徽标；状态/阻塞/CI 失败筛选；搜索；详情面板；本地快照先显示 + 后台刷新；手动刷新与 5 分钟自动刷新 |
| PR 详情 | 概览与状态、CI 检查项、自动审查最新一轮与历史记录（verdict、blocking 数、nit 数、分数、提交、是否过期）、描述、按时间排序的讨论时间线 |
| 讨论时间线 | 普通评论、人工评审摘要（含空正文批准）、行内评审线程及回复；自动审查行内评论单独标注；自动审查摘要轮次放在自动审查区域，不重复出现在时间线 |
| 工具 `github_pr_list` | 让 Agent 按状态/仓库筛选并查看同样的 PR 列表与汇总 |
| 工具 `github_pr_read` | 让 Agent 读取单个 PR 的描述、CI、自动审查轮次、完整讨论与回复 |

## 状态与数据口径

### PR 状态

| 标签 | 含义 |
|---|---|
| `ready` | 开放且不是草稿 |
| `draft` | 开放且是草稿 |
| `merged` | 已合并 |
| `closed` | 已关闭但未合并 |

### 仓库文件夹与排序

- 主分组是 PR 的目标仓库（`owner/name`）。每个仓库是一张独立的文件夹卡片：品牌色底纹的吸顶标题栏、文件夹图标、仓库首字母色块、`owner/name`、`N 个 PR` / `N 开放` / `N 阻塞`（仅当有开放阻塞时）和旋转箭头。
- 点标题栏展开或折叠；折叠状态保存在浏览器 `localStorage`（键 `dsh-github-prs:collapsed-repos`）；列表顶部有「全部展开 / 全部折叠」。折叠当前选中 PR 所在的仓库时，右侧详情仍保留；展开一个没有选中的仓库会自动选中其第一个 PR。
- 仓库组顺序：开放 PR 数从多到少；相同则按最近更新时间从新到旧；再按仓库名。
- 组内顺序：`ready` → `draft` → `merged` → `closed`；同状态按更新时间从新到旧，再按编号从大到小。
- 列表默认显示全部状态（包括已合并/已关闭的历史 PR）；顶部筛选可以只看开放、已合并、已关闭、阻塞或 CI 失败。

### CI

- 数据源：最新提交的 Check Runs 与 Commit Statuses。
- 单项状态归一化为 `pass`、`fail`、`pending`、`skipped`、`neutral`。
- 汇总状态：没有任何检查 → `none`；任一失败/取消/超时/需要操作 → `fail`；否则任一排队/运行中 → `pending`；否则 → `pass`（跳过/中性在明细里单独列出）。
- 列表徽标只显示汇总结论；点开 PR 后能看到每个检查项的名称、状态、来源 App（如果 GitHub 提供）和详情链接。

### 自动审查（auto review）

插件识别 DSH auto-review 的评审格式：

1. **v2 标记**（优先）：

   ```html
   <!-- dsh-auto-review v2 · round 3/3 · verdict blockers · commit abc123def456 · findings 1 blocking/0 nit · score 73/100 -->
   ```

   `verdict` 为 `clean`、`blockers` 或 `gate`；分数为 0–100。
2. **旧格式回退**：没有上述标记，但正文包含 `**Merge verdict:` / `Verdict: **not ready to merge**` 等自动审查措辞的评审。缺失的分数/轮次/提交保持为空。

展示口径：

- **阻塞**：`verdict=blockers`，或可见 blocking 数大于 0。blocking 数取标记、`Findings: N blocking`、`Merge verdict: N blocking finding` 中的最大值——有的轮次正文会写「仍有 1 个 blocking」，而标记只统计本轮新增。
- **门禁（gate）**：`verdict=gate` 表示没有语义上的 blocking，但仓库门禁未通过；单独显示，并在开放 PR 的「阻塞」筛选里计入。
- **分数**：显示为 `NN/100`；旧格式没有分数时不会显示成 0。
- **轮次**：`round 3/3` 显示为「轮次 3/3」；更早的摘要折叠在「更早的 N 条审查记录」中。
- **是否过期（stale）**：最新自动审查针对的 commit 不是当前 head 时，标注「旧提交」并显示提示。
- **批准 vs 通过**：最新一轮评审状态为 `APPROVED` 时显示「审查批准」；否则通过显示「审查通过」。
- 自动审查行内评论（`**P0** —` / `**P1** —` / `**P2** —` 根评论）保留在对应行内线程里并标注「自动审查」。

更早的 `## Review — head` / `Reviewed at head` 报告如果既没有 v2 标记也没有 Merge verdict 行，会作为普通评审显示，不计入自动审查轮次。没有这些标记的其他 bot 也按普通评审/评论展示（`[bot]` 登录名仍显示「机器人」标签）。

### 评论与回复

点开 PR 后，右侧按时间从旧到新展示：

- 普通评论；
- 人工评审摘要（非自动审查、有正文的评审；空正文的 `APPROVED` / `CHANGES_REQUESTED` 也会显示）；
- 行内评审线程：按文件/行号聚合，根评论和回复按时间排列，回复缩进并标注「回复」。

作者标签：`我`（PR 作者）、`人工`、`机器人`（`[bot]` 登录名）、`自动审查`。每条评论/线程都有跳转到 GitHub 对应位置的链接；行内线程可展开「查看代码上下文」（diff hunk）。概览里的「讨论 N 条」= 评论 + 人工评审 + 行内评论（含回复）；时间线标题按卡片数计。

## 快照与立即打开

- Host 端每次成功读取列表或详情后，会把脱敏后的 payload 写入本地快照：`~/.cache/dsh-github-prs/snapshot.json`（可用 `snapshotFile` 覆盖；文件权限 0600，目录 0700）。快照只包含 PR 数据，**不包含 token**；损坏、格式过旧或账号不匹配的快照会被忽略，并在下次成功读取后重建。
- 打开页面时先读 `state?snapshot=1`，有快照就**立即显示**列表并在标题旁显示「快照」标签；同时后台向 GitHub 拉取最新数据，成功后替换并清除标签。只有首次运行或清掉缓存时才会看到整页的「正在读取 GitHub PR…」。
- 选中某个 PR 时也先读该 PR 的详情快照，看过的 PR 会立即展开，再用最新详情替换；没看过的 PR 首次点开仍要等一次详情请求，但左侧列表已可操作。
- 快照保留最近查看的 **30 个 PR 详情**（按最近查看淘汰），列表快照始终只保留最新一份。删除该文件即可清空缓存。
- 手动刷新和自动刷新都会更新快照；刷新失败时保留快照/上次数据并显示重试提示。

## 安装

需要 DSH Web（插件声明 `engines.dsh: ^0.4.0-rc.2`）、Node.js 22.19+，以及本机可用的 GitHub 凭据（见下文）。

### 通过 DSH 安装（推荐）

1. 打开 DSH 的 **Plugins** 页面。
2. 选择 **Add plugin → Install third-party plugin**。
3. 填入仓库地址：

   ```text
   https://github.com/lllszzz/dsh-github-prs
   ```

4. 安装并启用后刷新 DSH，左侧栏会出现 **我的 PR**。

等价 CLI：

```bash
dsh plugin --profile web add -w https://github.com/lllszzz/dsh-github-prs
```

### 本地开发安装

```bash
git clone https://github.com/lllszzz/dsh-github-prs.git
cd dsh-github-prs
dsh plugin --profile web add -w file:"$(pwd)"
```

插件没有第三方依赖，不需要构建步骤。

## 配置

在 profile 的 `cordis.patch.yml` 中覆盖 `github-prs` 行的 `config`：

| 键 | 默认 | 说明 |
|---|---|---|
| `login` | `''`（跟随令牌账号） | 要追踪的 GitHub 登录名；仓库默认留空，跟随 token 所属账号 |
| `maxPullRequests` | `100` | 最多保留多少个 PR（1–200）；超过时按最近更新时间保留最新的 |
| `refreshMs` | `300000` | 页面自动刷新间隔，默认 **5 分钟**（15–600 秒）；标签页不可见时暂停 |
| `requestTimeoutMs` | `45000` | 单次 GitHub HTTP 请求超时（2–120 秒） |
| `cacheTtlMs` | `15000` | Host 端列表/详情缓存时间（0–300 秒）；手动刷新会绕过 |
| `snapshotFile` | `''` | 快照文件路径；留空使用 `$XDG_CACHE_HOME/dsh-github-prs/snapshot.json` 或 `~/.cache/dsh-github-prs/snapshot.json` |

未知键会报错；数值会被限制在允许范围内。

## GitHub 凭据

插件不需要 `gh` CLI。Host 端按以下顺序查找 token：

1. 环境变量 `GH_TOKEN`
2. 环境变量 `GITHUB_TOKEN`
3. `~/.config/gh/hosts.yml` 中 `github.com` 的 `oauth_token`
4. `~/.git-credentials` 中 `github.com` 条目的密码

- token 只在 Host 端发起 GitHub API 请求时使用；不会返回给浏览器、写入快照、写入工具结果、写入日志或拼进错误消息。
- 私有仓库只有在 token 有权限时才会出现。
- 修改凭据：设置 `GH_TOKEN`/`GITHUB_TOKEN` 后重启 DSH；或更新 `gh` / `git-credentials` 后点「刷新」。缺失 token 时页面会给出明确提示和重试按钮，不会显示成 DSH 登录失败。
- 插件不向 GitHub 写入任何内容，也不收集分析数据。

## 使用

1. 点击左侧栏 **我的 PR**。
2. 顶部显示追踪账号、最近更新时间和「快照」标签（使用快照时）；点 **刷新** 可强制实时读取。
3. 搜索仓库名、PR 编号、标题或作者；筛选全部/开放/已合并/已关闭/阻塞/CI 失败（计数随搜索词变化；阻塞和 CI 失败只统计开放 PR）。
4. 按仓库文件夹浏览：点标题栏展开/折叠（会记住），或用「全部展开 / 全部折叠」；标题栏在滚动时吸顶。
5. 点一行打开详情：标题与概览、三张汇总卡（CI / 自动审查 / 讨论）、描述、自动审查最新一轮与历史、CI 检查项、讨论时间线。
6. 窄屏（≤960px）下一次只显示列表或详情；详情顶部有吸顶的「返回列表」栏。
7. 页面每 **5 分钟**自动刷新列表，当前详情随列表刷新重新加载；后台标签页不轮询，切回时若距上次更新超过 5 分钟会立即刷新。打开页面时会立即在后台刷新一次。

### 让 Agent 使用

- `github_pr_list`：`status` 支持 `all`（默认）、`open`、`merged`、`closed`、`blocking`、`ci_failed`；`repo` 按 `owner/name` 过滤；`refresh=true` 绕过 Host 缓存。`blocking` / `ci_failed` 与页面筛选一致，只统计开放 PR。
- `github_pr_read`：必填 `repo` + `number`，`refresh` 可选；返回 PR 概览、CI 明细、自动审查各轮全文、时间线与计数。

示例：

> 用 github_pr_list 列出我当前被自动审查阻塞的开放 PR，再用 github_pr_read 读出阻塞最严重的那个，告诉我还剩哪些 blocking，以及我在评论里回复了什么。

## 已知限制

- **只读**：不提供评论、批准、请求修改、关闭、合并、切换 draft/ready。
- **只跟踪你作为作者的 PR**：搜索条件为 `is:pr author:<login>`，包括提给任意仓库的 PR；不包含别人提给你、只请你评审的 PR。
- **自动审查识别是格式启发式**：识别 DSH v2 标记和 `Merge verdict`/`Verdict` 旧格式；更早的 `## Review — head` 报告和其他 bot 不会计入自动审查/分数。
- **列表自动审查窗口**：列表徽标解析每个 PR 最近 50 条评审；极多评审的 PR 可能显示不完整（会有警告），详情会读取最多 500 条评审并解析所有轮次。
- **上限**：默认最多 100 个 PR（可配到 200）；详情里的评论/评审/行内评论/检查项每类最多 500 条并给出警告；列表 CI 上下文最多 50 个并给出警告；快照保留 30 个详情。
- **CI 仅作信息参考**：「CI 通过」只表示当前提交没有失败/等待中的检查，不代表分支保护、必需检查或可合并性都满足。
- **超长正文**：最新自动审查、PR 描述和人工评审正文完整展开（历史自动审查折叠）；本版本没有单条评论折叠。
- **Markdown 子集**：标题、段落、强调、行内/围栏代码、链接、列表、引用、表格和 `<details>`；远程图片不加载（显示为链接）；已知 HTML 标签被剥离；`<pin>`/`<sha>` 等尖括号占位符保留；`<script>`/`<style>` 内容移除；只允许 `http(s)` 链接。
- **不支持 GitHub Enterprise**：固定使用 `github.com` / `api.github.com`。
- **轮询而非推送**：5 分钟轮询；手动刷新或重新打开页面会触发实时读取。切换追踪账号或缺少凭据时，不会展示其他账号的快照。
- **快照可能是旧的**：「快照」标签和后台刷新会提示；首次运行没有快照时仍需等待 GitHub（经代理可能数秒到十几秒）。

## 开发与验证

```bash
npm run check      # node --check：Host、Client、数据层与测试
npm test           # 离线：数据层 + Host 路由/工具 + Client 模拟渲染（不联网、不读取凭据）
npm run test:live  # 可选只读真实 smoke；没有 token 时跳过
```

所有测试使用虚构的仓库/账号/PR；仓库不包含真实 GitHub 数据或 token。已验证：

- `tests/github.test.mjs`（59 项）：状态分类、CI 聚合、自动审查标记/旧格式/stale/blocking、线程/时间线/diff hunk、分组排序、分页与截断警告、缓存、快照持久化/离线读取/token 不落盘、token 发现、错误映射。
- `tests/host-harness.mjs`（58 项）：owner 鉴权、只读方法限制、参数校验、GitHub 错误映射、快照路由（瞬时读取、未命中、refresh 优先、鉴权/校验）、工具过滤/渲染、Config 校验、`apply` 注册。
- `tests/client-static.mjs`（88 项）：主题 token 与安全边界、行内代码/尖括号占位符保留、仓库文件夹折叠/全部展开折叠/持久化、列表/筛选/搜索/详情/评论/真人回复、快照先显示后刷新、403/断网/无 token/404 错误、重试与过期刷新（轻量 React/DOM 模拟环境）。
- `tests/live-smoke.mjs`：可选只读 live 检查；只使用结构性断言，不硬编码账号、仓库、PR、标题或提交。

**验证边界**：开发环境无法操作浏览器，所以实际视觉效果、真实键盘焦点、深色主题和 390px 窄屏仍需安装后用浏览器确认；模拟渲染不等同于真实浏览器渲染。

内部契约与数据形状：[CONTRACT.md](./CONTRACT.md)。插件详情页：[docs/DETAIL.md](./docs/DETAIL.md)。

## 目录结构

```text
index.js                Host：路由、Agent 工具、配置校验、错误映射
client.js               Web UI：侧边栏入口 + 我的 PR 页面 + 安全 Markdown 渲染
lib/github.js           只读 GitHub 数据层：GraphQL 列表、REST 详情、自动审查、CI、线程、快照
cordis.patch.yml        DSH bundle patch（安装时插入插件行）
locale/                 插件页标题/描述（zh / en）
docs/DETAIL.md          插件详情页（英文 + 中文）
icon.svg                原创插件图标
tests/                  离线单测、Host 测试、Client 模拟测试、可选只读 live smoke
CONTRACT.md             内部数据/接口契约
README.md               English README
```

## License

MIT，见 [LICENSE](./LICENSE)。
