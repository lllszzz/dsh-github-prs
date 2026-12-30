// Browser half of dsh-github-prs: the **My pull requests** sidebar entry and
// the read-only review dashboard behind it. Pull requests are grouped by their
// target repository; each row shows ready/draft/merged/closed, CI pass/fail,
// and the auto-review blocking verdict and score. Opening a row reads the PR
// description, auto-review rounds, CI checks, and the full discussion timeline
// (issue comments, human review summaries, and inline threads with replies).
//
// Hand-written in the module format the DSH client module loader publishes,
// so there is no build step and no JSX. Only `react` is required; every other
// primitive (icons, badges, buttons, Markdown) is local and themed through the
// --dsw-alias-* tokens named in CONTRACT.md.
window.__ModuleLoader__.load({
  id: 'dsh-github-prs',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const Fragment = React.Fragment;
    const useState = React.useState;
    const useEffect = React.useEffect;
    const useRef = React.useRef;

    /** Dictionary namespace shared with ctx.locale (panel + main registrations). */
    const NS = 'dsh-github-prs';
    /** Shared by the sidebar entry id and the main keyed slot. */
    const PANEL_ID = 'github-prs';
    /** Host API prefix from CONTRACT.md. */
    const API_BASE = '/github-prs/api';
    const DEFAULT_REFRESH_MS = 300000;
    const COLLAPSED_STORAGE_KEY = 'dsh-github-prs:collapsed-repos';
    const FILTERS = ['all', 'open', 'merged', 'closed', 'blocking', 'ci_failed'];
    const MAX_MARKDOWN_CHARS = 60000;
    const MAX_ITEMS_PER_SECTION = 500;

    /* ----------------------------------------------------------------------
     * Dictionaries. Chinese is primary; English is complete too so the
     * locale fallback chain always lands on real text. Flat keys with
     * {name} placeholders, matching ctx.locale.register.
     * -------------------------------------------------------------------- */
    const DICTS = {
      zh: {
        panel: '我的 PR',

        'header.tracked': '追踪 @{login}',
        'header.viewerMismatch': '令牌账号 @{viewer}',
        'header.updated': '更新于 {time}',
        'header.snapshot': '快照',
        'header.snapshotTitle': '正在显示本地快照；GitHub 数据会在后台更新',
        'header.refresh': '刷新',
        'header.refreshing': '刷新中…',
        'header.refreshTitle': '立即从 GitHub 重新读取',
        'header.search': '搜索 PR',
        'header.searchPlaceholder': '按仓库、编号或标题搜索…',
        'header.clearSearch': '清除搜索',

        'filter.aria': '按状态筛选 PR',
        'filter.all': '全部',
        'filter.open': '开放',
        'filter.merged': '已合并',
        'filter.closed': '已关闭',
        'filter.blocking': '阻塞',
        'filter.ci_failed': 'CI 失败',
        'filter.blockingHint': '开放 PR 中，自动审查有 blocking 或门禁未过',
        'filter.ciFailedHint': '开放 PR 中，最新提交有 CI 检查失败',

        'list.aria': 'PR 列表',
        'list.count': '{n} 个 PR',
        'list.countFiltered': '显示 {n} / {total} 个 PR',
        'list.repoSummary': '{count} 个 PR · {open} 开放',
        'list.expandAll': '全部展开',
        'list.collapseAll': '全部折叠',
        'list.folderActions': '仓库文件夹操作',
        'list.loading': '正在读取 GitHub PR…',
        'list.emptyTitle': '没有匹配的 PR',
        'list.emptyHint': '调整搜索或筛选条件后再试。',
        'list.noPrsTitle': '还没有 PR',
        'list.noPrsHint': '@{login} 还没有创建任何 PR，或当前 GitHub 凭据看不到它们。',
        'list.clearFilters': '清除筛选',
        'list.errorTitle': '无法读取 PR 列表',
        'list.staleNotice': '刷新失败，显示的是上次结果。',
        'list.retry': '重试',
        'list.select': '打开 PR：{title}',
        'list.unknownRepo': '未知仓库',
        'list.untitled': '（无标题）',

        'group.prCount': '{n} 个 PR',
        'group.openCount': '{n} 开放',
        'group.blockingCount': '{n} 阻塞',
        'group.expand': '展开 {repo}',
        'group.collapse': '折叠 {repo}',

        'status.ready': 'ready',
        'status.draft': 'draft',
        'status.merged': 'merged',
        'status.closed': 'closed',
        'status.readyTitle': '开放且非草稿',
        'status.draftTitle': '草稿 PR',
        'status.mergedTitle': '已合并',
        'status.closedTitle': '已关闭但未合并',

        'ci.pass': 'CI 通过',
        'ci.fail': 'CI 失败',
        'ci.pending': 'CI 运行中',
        'ci.none': '无 CI',
        'ci.checkPass': '通过',
        'ci.checkFail': '失败',
        'ci.checkPending': '运行中',
        'ci.checkSkipped': '跳过',
        'ci.checkNeutral': '中性',
        'ci.checksTitle': 'CI 检查（{n}）',
        'ci.noChecks': '这个提交没有 CI 检查。',
        'ci.countPassed': '{n} 通过',
        'ci.countFailed': '{n} 失败',
        'ci.countPending': '{n} 运行中',
        'ci.countSkipped': '{n} 跳过',
        'ci.countNeutral': '{n} 中性',
        'ci.titleWithCounts': '通过 {passed} · 失败 {failed} · 运行中 {pending} · 跳过 {skipped} · 中性 {neutral}',

        'auto.review': '自动审查',
        'auto.blocking': '审查阻塞',
        'auto.gate': '门禁未过',
        'auto.clean': '审查通过',
        'auto.approved': '审查批准',
        'auto.reviewed': '已审查',
        'auto.unreviewed': '未审查',
        'auto.staleShort': '旧提交',
        'auto.latest': '最新一轮',
        'auto.round': '轮次 {round}',
        'auto.commit': '提交 {commit}',
        'auto.staleHint': '最新自动审查针对的提交与当前 head 不同，结果可能已过期。',
        'auto.blockingCount': '{n} blocking',
        'auto.nitCount': '{n} nit',
        'auto.noRounds': '还没有自动审查记录。',
        'auto.older': '更早的 {n} 条审查记录',
        'auto.openReview': '查看这条审查',
        'auto.legacy': '旧格式',
        'auto.scoreValue': '{score}/100',
        'auto.blockingTitle': '自动审查有 {n} 个 blocking，分数 {score}/100',
        'auto.blockingTitleNoScore': '自动审查有 {n} 个 blocking',
        'auto.cleanTitle': '自动审查没有 blocking，分数 {score}/100',
        'auto.cleanTitleNoScore': '自动审查没有 blocking',
        'auto.gateTitle': '自动审查没有语义阻塞，但仓库门禁未通过',
        'auto.unreviewedTitle': '还没有自动审查记录',
        'auto.staleTitle': '自动审查针对旧提交，结果可能已过期',

        'desc.title': '描述',
        'desc.empty': '没有描述。',

        'detail.aria': 'PR 详情',
        'detail.back': '返回列表',
        'detail.openGithub': '在 GitHub 打开',
        'detail.loading': '正在读取 PR 详情…',
        'detail.errorTitle': '无法读取 PR 详情',
        'detail.emptyTitle': '选择一个 PR',
        'detail.emptyHint': '从左侧列表点开一个 PR，查看 CI、自动审查和评论。',
        'detail.staleNotice': '详情刷新失败，显示的是上次内容。',
        'detail.by': '作者 @{author}',
        'detail.branches': '{base} ← {head}',
        'detail.updated': '更新于 {time}',
        'detail.merged': '合并于 {time}',
        'detail.stats': '+{additions} / -{deletions} · {files} 个文件',
        'detail.retry': '重试',

        'summary.ci': 'CI',
        'summary.auto': '自动审查',
        'summary.discussion': '讨论',
        'summary.checks': '{n} 项检查',
        'summary.noChecks': '没有检查项',
        'summary.items': '{n} 条',
        'summary.commentBreakdown': '评论 {comments} · 评审 {reviews} · 行内 {inline} · 自动审查 {rounds} 条',

        'discussion.title': '讨论与评论',
        'discussion.count': '{n} 项',
        'discussion.limited': '仅显示前 {shown} 条，共 {total} 条。',
        'discussion.empty': '还没有评论、评审或行内讨论。',
        'discussion.issue': '评论',
        'discussion.review': '评审',
        'discussion.thread': '行内评论',
        'discussion.threadOn': '行内评论 · {where}',
        'discussion.autoReview': '自动审查',
        'discussion.self': '我',
        'discussion.human': '人工',
        'discussion.bot': '机器人',
        'discussion.approvedEmpty': '批准了此 PR',
        'discussion.noBody': '没有补充说明',
        'discussion.stateApproved': '已批准',
        'discussion.stateChanges': '请求修改',
        'discussion.stateCommented': '已评论',
        'discussion.stateDismissed': '已撤销',
        'discussion.openOnGithub': '在 GitHub 查看',
        'discussion.viewContext': '查看代码上下文',
        'discussion.reply': '回复',
        'discussion.newLine': '新行 {line}',
        'discussion.oldLine': '旧行 {line}',

        'error.network': '无法连接 DSH 后端，请确认服务正在运行。',
        'error.unauthorized': 'DSH 会话鉴权失败，请刷新页面或重新登录。',
        'error.dshAuthTitle': 'DSH 会话鉴权失败',
        'error.dshAuthHint': '请刷新页面或重新登录 DSH。',
        'error.forbiddenTitle': 'GitHub 拒绝访问',
        'error.forbiddenHint': '当前 GitHub 令牌没有权限访问该仓库，或组织要求 SSO 授权；请检查令牌权限后重试。',
        'error.dshUnreachableTitle': '无法连接 DSH 后端',
        'error.notFoundTitle': '找不到这个 PR',
        'error.notFoundHint': '它可能已被删除，或当前 GitHub 凭据无权访问。',
        'error.badRequestTitle': '请求参数无效',
        'error.badRequestHint': '请刷新页面后重试。',
        'error.noTokenTitle': '还没有可用的 GitHub 凭据',
        'error.noTokenHint': 'Host 端会依次查找环境变量 GH_TOKEN / GITHUB_TOKEN、~/.config/gh/hosts.yml 和 ~/.git-credentials，找到后点“刷新”即可。',
        'error.unauthorizedTitle': 'GitHub 凭据无效或已过期',
        'error.unauthorizedHint': '请更新本机 GitHub 凭据后重试。',
        'error.rateLimitedTitle': 'GitHub API 限流',
        'error.rateLimitedHint': '已触发 GitHub 限流，请稍后再试。',
        'error.upstreamTitle': 'GitHub 请求失败',
        'error.upstreamHint': '请检查网络或 GitHub 服务状态后重试。',
        'error.genericTitle': '出错了',
        'error.genericHint': '请稍后重试。',
        'error.details': '详情：{message}',
        'error.retry': '重试',

        'time.justNow': '刚刚',
        'time.minutes': '{n} 分钟前',
        'time.hours': '{n} 小时前',
        'time.days': '{n} 天前',
        'time.unknown': '未知时间',
        'time.updatedTitle': '最后更新：{time}',

        'markdown.truncated': '（内容过长，已截断）',
        'markdown.details': '详情',
        'filter.blockingNote': '阻塞筛选只包含开放 PR；门禁未过也计入。',
      },
      en: {
        panel: 'My pull requests',

        'header.tracked': 'Tracking @{login}',
        'header.viewerMismatch': 'token @{viewer}',
        'header.updated': 'Updated {time}',
        'header.snapshot': 'Snapshot',
        'header.snapshotTitle': 'Showing a local snapshot; GitHub data is updating in the background',
        'header.refresh': 'Refresh',
        'header.refreshing': 'Refreshing…',
        'header.refreshTitle': 'Re-read from GitHub now',
        'header.search': 'Search pull requests',
        'header.searchPlaceholder': 'Search by repo, number, or title…',
        'header.clearSearch': 'Clear search',

        'filter.aria': 'Filter pull requests by status',
        'filter.all': 'All',
        'filter.open': 'Open',
        'filter.merged': 'Merged',
        'filter.closed': 'Closed',
        'filter.blocking': 'Blocking',
        'filter.ci_failed': 'CI failed',
        'filter.blockingHint': 'Open PRs where auto review has blocking findings or the gate failed',
        'filter.ciFailedHint': 'Open PRs with a failed CI check on the current commit',

        'list.aria': 'Pull request list',
        'list.count': '{n} PRs',
        'list.countFiltered': 'Showing {n} of {total} PRs',
        'list.repoSummary': '{count} PRs · {open} open',
        'list.expandAll': 'Expand all',
        'list.collapseAll': 'Collapse all',
        'list.folderActions': 'Repository folder actions',
        'list.loading': 'Loading GitHub pull requests…',
        'list.emptyTitle': 'No matching pull requests',
        'list.emptyHint': 'Try a different search or filter.',
        'list.noPrsTitle': 'No pull requests yet',
        'list.noPrsHint': '@{login} has not authored any pull requests, or the current GitHub token cannot see them.',
        'list.clearFilters': 'Clear filters',
        'list.errorTitle': 'Could not load pull requests',
        'list.staleNotice': 'Refresh failed; showing the previous result.',
        'list.retry': 'Retry',
        'list.select': 'Open pull request: {title}',
        'list.unknownRepo': 'Unknown repository',
        'list.untitled': '(untitled)',

        'group.prCount': '{n} PRs',
        'group.openCount': '{n} open',
        'group.blockingCount': '{n} blocking',
        'group.expand': 'Expand {repo}',
        'group.collapse': 'Collapse {repo}',

        'status.ready': 'ready',
        'status.draft': 'draft',
        'status.merged': 'merged',
        'status.closed': 'closed',
        'status.readyTitle': 'Open and not a draft',
        'status.draftTitle': 'Draft pull request',
        'status.mergedTitle': 'Merged',
        'status.closedTitle': 'Closed without merging',

        'ci.pass': 'CI passed',
        'ci.fail': 'CI failed',
        'ci.pending': 'CI running',
        'ci.none': 'No CI',
        'ci.checkPass': 'passed',
        'ci.checkFail': 'failed',
        'ci.checkPending': 'running',
        'ci.checkSkipped': 'skipped',
        'ci.checkNeutral': 'neutral',
        'ci.checksTitle': 'CI checks ({n})',
        'ci.noChecks': 'No CI checks reported for this commit.',
        'ci.countPassed': '{n} passed',
        'ci.countFailed': '{n} failed',
        'ci.countPending': '{n} running',
        'ci.countSkipped': '{n} skipped',
        'ci.countNeutral': '{n} neutral',
        'ci.titleWithCounts': 'passed {passed} · failed {failed} · running {pending} · skipped {skipped} · neutral {neutral}',

        'auto.review': 'Auto review',
        'auto.blocking': 'Blocking',
        'auto.gate': 'Gate failed',
        'auto.clean': 'Clean',
        'auto.approved': 'Approved',
        'auto.reviewed': 'Reviewed',
        'auto.unreviewed': 'Not reviewed',
        'auto.staleShort': 'stale',
        'auto.latest': 'Latest round',
        'auto.round': 'round {round}',
        'auto.commit': 'commit {commit}',
        'auto.staleHint': 'The newest auto review targets a commit other than the current head; it may be stale.',
        'auto.blockingCount': '{n} blocking',
        'auto.nitCount': '{n} nit',
        'auto.noRounds': 'No auto-review rounds yet.',
        'auto.older': '{n} earlier review records',
        'auto.openReview': 'Open this review',
        'auto.legacy': 'legacy format',
        'auto.scoreValue': '{score}/100',
        'auto.blockingTitle': 'Auto review has {n} blocking finding(s), score {score}/100',
        'auto.blockingTitleNoScore': 'Auto review has {n} blocking finding(s)',
        'auto.cleanTitle': 'Auto review found no blocking issues, score {score}/100',
        'auto.cleanTitleNoScore': 'Auto review found no blocking issues',
        'auto.gateTitle': 'Auto review found nothing semantically blocking, but the repository gate failed',
        'auto.unreviewedTitle': 'No auto-review record yet',
        'auto.staleTitle': 'Auto review targets an older commit and may be stale',

        'desc.title': 'Description',
        'desc.empty': 'No description.',

        'detail.aria': 'Pull request details',
        'detail.back': 'Back to list',
        'detail.openGithub': 'Open on GitHub',
        'detail.loading': 'Loading pull request…',
        'detail.errorTitle': 'Could not load this pull request',
        'detail.emptyTitle': 'Select a pull request',
        'detail.emptyHint': 'Open a pull request from the list to read CI, auto review, and comments.',
        'detail.staleNotice': 'Detail refresh failed; showing the previous content.',
        'detail.by': 'by @{author}',
        'detail.branches': '{base} ← {head}',
        'detail.updated': 'Updated {time}',
        'detail.merged': 'Merged {time}',
        'detail.stats': '+{additions} / -{deletions} · {files} files',
        'detail.retry': 'Retry',

        'summary.ci': 'CI',
        'summary.auto': 'Auto review',
        'summary.discussion': 'Discussion',
        'summary.checks': '{n} checks',
        'summary.noChecks': 'No checks',
        'summary.items': '{n} items',
        'summary.commentBreakdown': 'comments {comments} · reviews {reviews} · inline {inline} · auto-review records {rounds}',

        'discussion.title': 'Discussion & comments',
        'discussion.count': '{n} items',
        'discussion.limited': 'Showing the first {shown} of {total} timeline items.',
        'discussion.empty': 'No comments, reviews, or inline threads yet.',
        'discussion.issue': 'Comment',
        'discussion.review': 'Review',
        'discussion.thread': 'Inline thread',
        'discussion.threadOn': 'Inline thread · {where}',
        'discussion.autoReview': 'Auto review',
        'discussion.self': 'Me',
        'discussion.human': 'Human',
        'discussion.bot': 'Bot',
        'discussion.approvedEmpty': 'Approved this pull request',
        'discussion.noBody': 'No additional comment',
        'discussion.stateApproved': 'Approved',
        'discussion.stateChanges': 'Changes requested',
        'discussion.stateCommented': 'Commented',
        'discussion.stateDismissed': 'Dismissed',
        'discussion.openOnGithub': 'View on GitHub',
        'discussion.viewContext': 'Show code context',
        'discussion.reply': 'Reply',
        'discussion.newLine': 'new line {line}',
        'discussion.oldLine': 'old line {line}',

        'error.network': 'Cannot reach the DSH backend; check that the Host is running.',
        'error.unauthorized': 'DSH session authentication failed; refresh the page or sign in again.',
        'error.dshAuthTitle': 'DSH session authentication failed',
        'error.dshAuthHint': 'Refresh the page or sign in to DSH again.',
        'error.forbiddenTitle': 'GitHub denied access',
        'error.forbiddenHint': 'The GitHub token lacks access to this repository, or organization SSO authorization is required; check token permissions and retry.',
        'error.dshUnreachableTitle': 'Cannot reach the DSH backend',
        'error.notFoundTitle': 'Pull request not found',
        'error.notFoundHint': 'It may have been deleted, or the current GitHub token cannot access it.',
        'error.badRequestTitle': 'Invalid request',
        'error.badRequestHint': 'Refresh the page and try again.',
        'error.noTokenTitle': 'No GitHub token available',
        'error.noTokenHint': 'The Host looks for GH_TOKEN / GITHUB_TOKEN, then ~/.config/gh/hosts.yml, then ~/.git-credentials. Add one and click Refresh.',
        'error.unauthorizedTitle': 'GitHub token is invalid or expired',
        'error.unauthorizedHint': 'Update the GitHub credentials on this machine and retry.',
        'error.rateLimitedTitle': 'GitHub API rate limit reached',
        'error.rateLimitedHint': 'GitHub rate-limited the request; try again later.',
        'error.upstreamTitle': 'GitHub request failed',
        'error.upstreamHint': 'Check network access and GitHub status, then retry.',
        'error.genericTitle': 'Something went wrong',
        'error.genericHint': 'Try again in a moment.',
        'error.details': 'Details: {message}',
        'error.retry': 'Retry',

        'time.justNow': 'just now',
        'time.minutes': '{n}m ago',
        'time.hours': '{n}h ago',
        'time.days': '{n}d ago',
        'time.unknown': 'unknown time',
        'time.updatedTitle': 'Last updated: {time}',

        'markdown.truncated': '[truncated]',
        'markdown.details': 'Details',
        'filter.blockingNote': 'Blocking shows open PRs only; gate failures are included.',
      },
    };

    /* ----------------------------------------------------------------------
     * Locale and small defensive helpers.
     * -------------------------------------------------------------------- */
    function fillTemplate(template, params) {
      if (typeof template !== 'string') return '';
      if (!params || typeof params !== 'object') return template;
      return template.replace(/\{(\w+)\}/g, (match, name) => (
        Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : match
      ));
    }

    function makeTranslate(rawT, activeLocale) {
      return function translate(key, params) {
        const name = typeof key === 'string' ? key : String(key);
        let value;
        if (typeof rawT === 'function') {
          try {
            value = rawT(name, params);
          } catch (error) {
            value = undefined;
          }
        }
        if (typeof value === 'string' && value !== '' && value !== name) return value;
        let active = '';
        try {
          active = typeof activeLocale === 'function' ? String(activeLocale() || '') : '';
        } catch (error) {
          active = '';
        }
        const preferZh = active.toLowerCase().startsWith('zh');
        const order = preferZh ? ['zh', 'en'] : ['en', 'zh'];
        let template = name;
        for (const language of order) {
          const dict = DICTS[language];
          if (dict && typeof dict[name] === 'string') {
            template = dict[name];
            break;
          }
        }
        return fillTemplate(template, params);
      };
    }

    function isObject(value) {
      return value !== null && typeof value === 'object' && !Array.isArray(value);
    }

    function asString(value) {
      if (typeof value === 'string') return value;
      if (typeof value === 'number' && Number.isFinite(value)) return String(value);
      if (typeof value === 'boolean') return value ? 'true' : 'false';
      return '';
    }

    function asNumber(value) {
      if (value === null || value === undefined) return null;
      if (typeof value === 'number') return Number.isFinite(value) ? value : null;
      if (typeof value !== 'string') return null;
      if (value.trim() === '') return null;
      const n = Number(value);
      return Number.isFinite(n) ? n : null;
    }

    function clampText(value, max) {
      const text = asString(value);
      if (text.length <= max) return { text, clipped: false };
      return { text: `${text.slice(0, Math.max(0, max - 1))}…`, clipped: true };
    }

    function safeUrl(value) {
      const raw = asString(value).trim();
      if (raw === '') return '';
      try {
        const url = new URL(raw);
        return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : '';
      } catch (error) {
        return '';
      }
    }

    function pad2(n) {
      return String(n).padStart(2, '0');
    }

    function formatDateTime(value) {
      const raw = asString(value);
      if (raw === '') return '';
      const date = new Date(raw);
      if (Number.isNaN(date.getTime())) return raw;
      return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
    }

    function relativeTime(value, t) {
      const raw = asString(value);
      if (raw === '') return t('time.unknown');
      const date = new Date(raw);
      if (Number.isNaN(date.getTime())) return raw;
      const diff = Math.max(0, Date.now() - date.getTime());
      const minutes = Math.floor(diff / 60000);
      if (minutes < 1) return t('time.justNow');
      if (minutes < 60) return t('time.minutes', { n: minutes });
      const hours = Math.floor(minutes / 60);
      if (hours < 24) return t('time.hours', { n: hours });
      const days = Math.floor(hours / 24);
      if (days < 30) return t('time.days', { n: days });
      return formatDateTime(raw).slice(0, 10);
    }

    function avatarTone(login) {
      const text = asString(login);
      let sum = 0;
      for (let i = 0; i < text.length; i += 1) sum = (sum + text.charCodeAt(i) * (i + 3)) % 997;
      return ['brand', 'success', 'warn', 'idle'][sum % 4];
    }

    function initials(login) {
      const text = asString(login).replace(/\[bot\]$/i, '');
      if (text === '') return '?';
      const parts = text.split(/[-_.\s]+/).filter(Boolean);
      if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase();
      return text.slice(0, 2).toUpperCase();
    }

    function readCollapsedRepos() {
      try {
        if (typeof localStorage === 'undefined') return [];
        const raw = localStorage.getItem(COLLAPSED_STORAGE_KEY);
        if (raw === null || raw === '') return [];
        const parsed = JSON.parse(raw);
        return Array.isArray(parsed) ? parsed.filter((item) => typeof item === 'string') : [];
      } catch (error) {
        return [];
      }
    }

    function persistCollapsedRepos(repos) {
      try {
        if (typeof localStorage === 'undefined') return;
        localStorage.setItem(COLLAPSED_STORAGE_KEY, JSON.stringify(repos));
      } catch (error) {
        // Private mode / storage disabled: folder state simply stays in memory.
      }
    }

    function makeErrorInfo(error) {
      const source = error && typeof error === 'object' ? error : {};
      return {
        code: asString(source.code) || 'generic',
        message: asString(source.message),
        status: asNumber(source.status),
      };
    }

    function errorPresentation(info, t) {
      const code = asString(info?.code);
      let title = t('error.upstreamTitle');
      let hint = t('error.upstreamHint');
      if (code === 'github_no_token') {
        title = t('error.noTokenTitle');
        hint = t('error.noTokenHint');
      } else if (code === 'github_unauthorized') {
        title = t('error.unauthorizedTitle');
        hint = t('error.unauthorizedHint');
      } else if (code === 'dsh_unauthorized' || code === 'unauthorized') {
        title = t('error.dshAuthTitle');
        hint = t('error.dshAuthHint');
      } else if (code === 'github_rate_limited') {
        title = t('error.rateLimitedTitle');
        hint = t('error.rateLimitedHint');
      } else if (code === 'github_not_found' || code === 'not_found') {
        title = t('error.notFoundTitle');
        hint = t('error.notFoundHint');
      } else if (code === 'github_forbidden' || code === 'forbidden') {
        title = t('error.forbiddenTitle');
        hint = t('error.forbiddenHint');
      } else if (code === 'bad_request') {
        title = t('error.badRequestTitle');
        hint = t('error.badRequestHint');
      } else if (code === 'network_error') {
        title = t('error.dshUnreachableTitle');
        hint = t('error.network');
      } else if (code === 'generic' || code === 'internal') {
        title = t('error.genericTitle');
        hint = t('error.genericHint');
      }
      return { title, hint, detail: asString(info?.message) };
    }

    /* ----------------------------------------------------------------------
     * Safe Markdown rendering. Every output node is a React element; comment
     * HTML is never injected. Supports headings, paragraphs, emphasis, inline
     * code, links, fenced code, lists, blockquotes, tables, and <details>.
     * -------------------------------------------------------------------- */
    function stripHtmlComments(text) {
      return String(text ?? '').replace(/<!--[\s\S]*?-->/g, '');
    }

    // Only known HTML produced by GitHub Markdown is stripped. Unknown
    // angle-bracket placeholders such as `<pin>` or `<sha>` must survive, and
    // backtick code spans are protected before this cleaning runs.
    const INLINE_HTML_TAGS = /<\/?(?:a|abbr|b|blockquote|br|code|dd|del|details|div|dl|dt|em|h[1-6]|hr|i|img|input|kbd|li|ol|p|pre|s|span|strong|sub|summary|sup|table|tbody|td|tfoot|th|thead|tr|u|ul)(?:\s[^>]*)?\/?>/gi;

    function cleanPlainText(text) {
      let value = String(text ?? '');
      value = value.replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, '');
      value = value.replace(/<br\s*\/?>/gi, '\n');
      value = value.replace(/<https?:\/\/[^>\s]+>/gi, (match) => match.slice(1, -1));
      value = value.replace(INLINE_HTML_TAGS, '');
      return value;
    }

    function cleanInlineText(text) {
      const raw = String(text ?? '');
      // Keep `code spans` verbatim; only clean the text around them.
      const parts = raw.split(/(`[^`\n]+`)/g);
      return parts.map((part, index) => (index % 2 === 1 ? part : cleanPlainText(part))).join('');
    }

    function trimBareUrl(url) {
      let value = String(url || '');
      while (/[.,;:!?]$/.test(value)) value = value.slice(0, -1);
      if (value.endsWith(')')) {
        const opens = (value.match(/\(/g) || []).length;
        const closes = (value.match(/\)/g) || []).length;
        if (closes > opens) value = value.slice(0, -1);
      }
      return value;
    }

    const INLINE_RE = /!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)|`([^`\n]+)`|\[([^\]]+)\]\(([^)\s]+)(?:\s+"[^"]*")?\)|\*\*([^*]+)\*\*|~~([^~]+)~~|\*([^*\n]+)\*|(https?:\/\/[^\s<>()]+)/g;

    function renderInline(raw, keyPrefix) {
      const text = cleanInlineText(raw);
      if (text === '') return [];
      const nodes = [];
      const pushText = (value, key) => {
        if (value === '') return;
        const lines = value.split('\n');
        lines.forEach((line, index) => {
          if (index > 0) nodes.push(h('br', { key: `${key}-br${index}` }));
          if (line !== '') nodes.push(line);
        });
      };
      let last = 0;
      let match;
      // Each recursive call needs its own cursor: a shared global regex would
      // have its lastIndex reset by nested bold/italic/link rendering.
      const re = new RegExp(INLINE_RE.source, 'g');
      let index = 0;
      while ((match = re.exec(text)) !== null) {
        if (match.index > last) pushText(text.slice(last, match.index), `${keyPrefix}-t${index}`);
        index += 1;
        const key = `${keyPrefix}-i${index}`;
        if (match[1] !== undefined || match[2] !== undefined) {
          // Image: show its alt text as a link, never load remote content.
          const label = match[1] || 'image';
          const href = safeUrl(match[2]);
          if (href) nodes.push(h('a', { key, href, target: '_blank', rel: 'noreferrer noopener' }, `[${label}]`));
          else nodes.push(`[${label}]`);
        } else if (match[3] !== undefined) {
          nodes.push(h('code', { key, className: 'dgp-md-inline-code' }, match[3]));
        } else if (match[4] !== undefined) {
          const href = safeUrl(match[5]);
          const children = renderInline(match[4], `${key}-l`);
          if (href) {
            nodes.push(h('a', { key, href, target: '_blank', rel: 'noreferrer noopener' }, children));
          } else {
            nodes.push(h(Fragment, { key }, children));
          }
        } else if (match[6] !== undefined) {
          nodes.push(h('strong', { key }, renderInline(match[6], `${key}-b`)));
        } else if (match[7] !== undefined) {
          nodes.push(h('del', { key }, renderInline(match[7], `${key}-d`)));
        } else if (match[8] !== undefined) {
          nodes.push(h('em', { key }, renderInline(match[8], `${key}-e`)));
        } else if (match[9] !== undefined) {
          const href = trimBareUrl(match[9]);
          const trailing = match[9].slice(href.length);
          const safe = safeUrl(href);
          if (safe) nodes.push(h('a', { key, href: safe, target: '_blank', rel: 'noreferrer noopener' }, href));
          else nodes.push(href);
          if (trailing) nodes.push(trailing);
        }
        last = match.index + match[0].length;
      }
      if (last < text.length) pushText(text.slice(last), `${keyPrefix}-tail`);
      return nodes;
    }

    function splitTableRow(line) {
      let row = String(line || '').trim();
      if (row.startsWith('|')) row = row.slice(1);
      if (row.endsWith('|')) row = row.slice(0, -1);
      const cells = [];
      let current = '';
      let inCode = false;
      for (let i = 0; i < row.length; i += 1) {
        const ch = row[i];
        if (ch === '`') inCode = !inCode;
        if (ch === '|' && !inCode && row[i - 1] !== '\\') {
          cells.push(current.trim());
          current = '';
        } else {
          current += ch;
        }
      }
      cells.push(current.trim());
      return cells;
    }

    function isTableSeparator(line) {
      const row = String(line || '').trim();
      if (!row.includes('-') || !row.includes('|')) return false;
      return /^\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)+\|?$/.test(row);
    }

    function isBlockStart(line) {
      const text = String(line || '');
      if (/^\s*$/.test(text)) return true;
      if (/^\s*```/.test(text)) return true;
      if (/^\s*#{1,6}\s+/.test(text)) return true;
      if (/^\s*(?:---+|\*\*\*+|___+)\s*$/.test(text)) return true;
      if (/^\s*>/.test(text)) return true;
      if (/^\s*<details\b/i.test(text)) return true;
      if (/^\s*[-*+]\s+/.test(text)) return true;
      if (/^\s*\d+[.)]\s+/.test(text)) return true;
      return false;
    }

    function renderMarkdownBlocks(source, keyPrefix, t) {
      const raw = stripHtmlComments(source).replace(/\r\n?/g, '\n');
      const lines = raw.split('\n');
      const blocks = [];
      let i = 0;
      let blockIndex = 0;
      const nextKey = (kind) => `${keyPrefix}-${kind}${blockIndex++}`;
      while (i < lines.length) {
        const line = lines[i];
        if (/^\s*$/.test(line)) {
          i += 1;
          continue;
        }
        // Fenced code block.
        const fence = line.match(/^\s*(```+|~~~+)\s*([\w+-]*)\s*$/);
        if (fence) {
          const marker = fence[1];
          const lang = fence[2] || '';
          const codeLines = [];
          i += 1;
          while (i < lines.length && !new RegExp(`^\\s*${marker[0]}{${marker.length},}\\s*$`).test(lines[i])) {
            codeLines.push(lines[i]);
            i += 1;
          }
          if (i < lines.length) i += 1;
          blocks.push(h('pre', { key: nextKey('code'), className: 'dgp-md-code', 'data-lang': lang || undefined },
            lang ? h('span', { className: 'dgp-md-lang' }, lang) : null,
            h('code', null, codeLines.join('\n'))));
          continue;
        }
        // <details> ... </details> with an optional <summary>.
        if (/^\s*<details\b/i.test(line)) {
          const start = i;
          let depth = 0;
          let end = -1;
          for (let j = i; j < lines.length; j += 1) {
            const opens = (lines[j].match(/<details\b/gi) || []).length;
            const closes = (lines[j].match(/<\/details>/gi) || []).length;
            depth += opens - closes;
            if (depth <= 0 && (opens > 0 || j > start)) {
              end = j;
              break;
            }
          }
          if (end !== -1) {
            const inner = lines.slice(start, end + 1).join('\n');
            const summaryMatch = inner.match(/<summary[^>]*>([\s\S]*?)<\/summary>/i);
            const summary = summaryMatch ? summaryMatch[1].trim() : (t ? t('markdown.details') : 'Details');
            const body = summaryMatch ? inner.replace(summaryMatch[0], '') : inner;
            const bodyLines = body
              .replace(/^\s*<details[^>]*>/i, '')
              .replace(/<\/details>\s*$/i, '')
              .split('\n');
            blocks.push(h('details', { key: nextKey('details'), className: 'dgp-md-details' },
              h('summary', null, renderInline(summary, `${keyPrefix}-sum${blockIndex}`)),
              bodyLines.length > 0
                ? h('div', { className: 'dgp-md-details-body' }, renderMarkdownBlocks(bodyLines.join('\n'), `${keyPrefix}-det${blockIndex}`, t))
                : null));
            i = end + 1;
            continue;
          }
        }
        // Heading.
        const heading = line.match(/^\s*(#{1,6})\s+(.*)$/);
        if (heading) {
          // Keep body headings below the detail title (h2) and section h3s.
          const level = Math.min(5, heading[1].length + 2);
          blocks.push(h(`h${level}`, { key: nextKey('h'), className: 'dgp-md-heading' }, renderInline(heading[2], `${keyPrefix}-h${blockIndex}`)));
          i += 1;
          continue;
        }
        // Horizontal rule.
        if (/^\s*(?:---+|\*\*\*+|___+)\s*$/.test(line)) {
          blocks.push(h('hr', { key: nextKey('hr'), className: 'dgp-md-hr' }));
          i += 1;
          continue;
        }
        // Table.
        if (line.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
          const header = splitTableRow(line);
          i += 2;
          const rows = [];
          while (i < lines.length && lines[i].includes('|') && !/^\s*$/.test(lines[i])) {
            rows.push(splitTableRow(lines[i]));
            i += 1;
          }
          const tableKey = nextKey('table');
          blocks.push(h('div', { key: tableKey, className: 'dgp-md-table-wrap' },
            h('table', { className: 'dgp-md-table' },
              h('thead', null, h('tr', null, header.map((cell, c) => h('th', { key: `th${c}` }, renderInline(cell, `${tableKey}-th${c}`))))),
              rows.length > 0
                ? h('tbody', null, rows.map((row, r) => h('tr', { key: `tr${r}` }, row.map((cell, c) => h('td', { key: `td${c}` }, renderInline(cell, `${tableKey}-td${r}-${c}`))))))
                : null)));
          continue;
        }
        // Blockquote.
        if (/^\s*>/.test(line)) {
          const quoteLines = [];
          while (i < lines.length && /^\s*>/.test(lines[i])) {
            quoteLines.push(lines[i].replace(/^\s*>\s?/, ''));
            i += 1;
          }
          blocks.push(h('blockquote', { key: nextKey('quote'), className: 'dgp-md-quote' },
            renderMarkdownBlocks(quoteLines.join('\n'), `${keyPrefix}-q${blockIndex}`, t)));
          continue;
        }
        // Lists (flat; continuation lines stay with their item).
        const listMatch = line.match(/^(\s*)([-*+]|\d+[.)])\s+(.*)$/);
        if (listMatch) {
          const ordered = /\d/.test(listMatch[2]);
          const baseIndent = listMatch[1].length;
          const items = [];
          while (i < lines.length) {
            const current = lines[i];
            const itemMatch = current.match(/^(\s*)([-*+]|\d+[.)])\s+(.*)$/);
            if (!itemMatch || itemMatch[1].length !== baseIndent || /\d/.test(itemMatch[2]) !== ordered) break;
            const parts = [itemMatch[3]];
            i += 1;
            while (i < lines.length) {
              const next = lines[i];
              if (/^\s*$/.test(next)) break;
              if (/^(\s*)([-*+]|\d+[.)])\s+/.test(next) && next.match(/^(\s*)/)[1].length <= baseIndent) break;
              if (/^\s*(#{1,6}\s+|```|>|<details\b)/i.test(next) && next.match(/^\s*/)[0].length <= baseIndent) break;
              parts.push(next.trim());
              i += 1;
            }
            items.push(parts.join('\n'));
          }
          const listKey = nextKey('list');
          blocks.push(h(ordered ? 'ol' : 'ul', { key: listKey, className: 'dgp-md-list' },
            items.map((item, idx) => h('li', { key: `li${idx}` }, renderInline(item, `${listKey}-li${idx}`)))));
          continue;
        }
        // Paragraph.
        const paragraph = [line];
        i += 1;
        while (i < lines.length && !isBlockStart(lines[i])) {
          if (lines[i].includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1])) break;
          paragraph.push(lines[i]);
          i += 1;
        }
        blocks.push(h('p', { key: nextKey('p'), className: 'dgp-md-p' }, renderInline(paragraph.join('\n'), `${keyPrefix}-p${blockIndex}`)));
      }
      return blocks;
    }

    function Markdown(props) {
      const text = asString(props && props.text);
      if (text.trim() === '') return null;
      const t = props && typeof props.t === 'function' ? props.t : null;
      const source = text.length > MAX_MARKDOWN_CHARS
        ? `${text.slice(0, MAX_MARKDOWN_CHARS)}\n\n${t ? t('markdown.truncated') : '[truncated]'}`
        : text;
      return h('div', { className: 'dgp-md' }, renderMarkdownBlocks(source, `md${String(props && props.prefix) || 'x'}`, t));
    }

    /* ----------------------------------------------------------------------
     * Self-contained SVG icons (currentColor only; no image assets).
     * -------------------------------------------------------------------- */
    function svgProps(size, extra) {
      const edge = typeof size === 'number' && size > 0 ? size : 16;
      return Object.assign({
        width: edge,
        height: edge,
        viewBox: '0 0 24 24',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.6,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': true,
        focusable: 'false',
      }, extra || {});
    }

    /** Sidebar panel glyph: a pull-request branch merging into a checked node. */
    function PullRequestsIcon(props) {
      const source = props || {};
      const size = typeof source.size === 'number' && source.size > 0 ? source.size : 20;
      return h('svg', svgProps(size, { strokeWidth: source.active ? 1.9 : 1.6 }),
        h('path', { d: 'M7 7v10' }),
        h('circle', { cx: 7, cy: 5, r: 2 }),
        h('circle', { cx: 7, cy: 19, r: 2 }),
        h('circle', { cx: 17, cy: 5, r: 2 }),
        h('path', { d: 'M17 7v3.4c0 2.3-1.7 3.6-3.9 3.6H10.6' }),
        h('path', { d: 'M13.4 16.2l2 2 3.6-4.2' }));
    }

    function IconSearch(props) {
      const size = props && props.size;
      return h('svg', svgProps(size, null),
        h('circle', { cx: 11, cy: 11, r: 6.4 }),
        h('path', { d: 'M16.2 16.2L20.4 20.4' }));
    }

    function IconRefresh(props) {
      const size = props && props.size;
      return h('svg', svgProps(size, null),
        h('path', { d: 'M20 11a8 8 0 0 0-14.3-4.9L4 8' }),
        h('path', { d: 'M4 4v4h4' }),
        h('path', { d: 'M4 13a8 8 0 0 0 14.3 4.9L20 16' }),
        h('path', { d: 'M20 20v-4h-4' }));
    }

    function IconClose(props) {
      const size = props && props.size;
      return h('svg', svgProps(size, null),
        h('path', { d: 'M6 6l12 12' }),
        h('path', { d: 'M18 6L6 18' }));
    }

    function IconExternal(props) {
      const size = props && props.size;
      return h('svg', svgProps(size, null),
        h('path', { d: 'M13.5 5H19v5.5' }),
        h('path', { d: 'M19 5l-8 8' }),
        h('path', { d: 'M9.5 6.5H7a2 2 0 0 0-2 2V17a2 2 0 0 0 2 2h8.5a2 2 0 0 0 2-2v-2.5' }));
    }

    function IconBack(props) {
      const size = props && props.size;
      return h('svg', svgProps(size, null),
        h('path', { d: 'M14.5 6l-6 6 6 6' }));
    }

    function IconWarning(props) {
      const size = props && props.size;
      return h('svg', svgProps(size, null),
        h('path', { d: 'M12 4.2l8.6 15H3.4z' }),
        h('path', { d: 'M12 9.6v4.4' }),
        h('path', { d: 'M12 16.9h.01' }));
    }

    function IconBranch(props) {
      const size = props && props.size;
      return h('svg', svgProps(size, null),
        h('circle', { cx: 6.5, cy: 5, r: 2 }),
        h('circle', { cx: 6.5, cy: 19, r: 2 }),
        h('circle', { cx: 17.5, cy: 7, r: 2 }),
        h('path', { d: 'M6.5 7v10' }),
        h('path', { d: 'M17.5 9v2.2c0 2.1-1.4 3.3-3.5 3.3H9.5' }));
    }

    function IconChat(props) {
      const size = props && props.size;
      return h('svg', svgProps(size, null),
        h('path', { d: 'M5 5.5h14a2 2 0 0 1 2 2v8.2a2 2 0 0 1-2 2H11l-4.6 3v-3H5a2 2 0 0 1-2-2V7.5a2 2 0 0 1 2-2z' }));
    }

    function IconCheck(props) {
      const size = props && props.size;
      return h('svg', svgProps(size, null), h('path', { d: 'M5 12.6l4.4 4.4L19 7.4' }));
    }

    function IconFolder(props) {
      const size = props && props.size;
      return h('svg', svgProps(size, null),
        h('path', { d: 'M3.8 7.8a2 2 0 0 1 2-2h3.1l1.8 2h6.5a2 2 0 0 1 2 2v7.2a2 2 0 0 1-2 2H5.8a2 2 0 0 1-2-2z' }),
        h('path', { d: 'M3.8 10.1h16.4' }));
    }

    function IconChevron(props) {
      const size = props && props.size;
      return h('svg', svgProps(size, null), h('path', { d: 'M7.5 9.5l4.5 4.5 4.5-4.5' }));
    }

    /* ----------------------------------------------------------------------
     * Badges, labels, and pure presentation helpers.
     * -------------------------------------------------------------------- */
    function badge(key, tone, label, title, extraClass) {
      const className = extraClass ? `dgp-badge ${extraClass}` : 'dgp-badge';
      return h('span', {
        key,
        className,
        'data-tone': tone || 'idle',
        title: title || undefined,
      }, label);
    }

    const STATUS_LABEL_KEYS = {
      ready: 'status.ready',
      draft: 'status.draft',
      merged: 'status.merged',
      closed: 'status.closed',
    };
    const STATUS_TITLE_KEYS = {
      ready: 'status.readyTitle',
      draft: 'status.draftTitle',
      merged: 'status.mergedTitle',
      closed: 'status.closedTitle',
    };
    const STATUS_TONES = { ready: 'success', draft: 'warn', merged: 'brand', closed: 'idle' };

    function statusLabel(status, t) {
      const raw = asString(status);
      const key = STATUS_LABEL_KEYS[raw];
      return key ? t(key) : raw || '?';
    }

    function statusBadge(status, t, key) {
      const raw = asString(status);
      const titleKey = STATUS_TITLE_KEYS[raw];
      return badge(key, STATUS_TONES[raw] || 'idle', statusLabel(raw, t), titleKey ? t(titleKey) : undefined, 'dgp-badge-status');
    }

    const CI_LABEL_KEYS = {
      pass: 'ci.pass',
      fail: 'ci.fail',
      pending: 'ci.pending',
      none: 'ci.none',
    };
    const CI_TONES = { pass: 'success', fail: 'error', pending: 'warn', none: 'idle' };
    const CI_CHECK_KEYS = {
      pass: 'ci.checkPass',
      fail: 'ci.checkFail',
      pending: 'ci.checkPending',
      skipped: 'ci.checkSkipped',
      neutral: 'ci.checkNeutral',
    };

    function ciState(ci) {
      const state = asString(ci && ci.state);
      return CI_LABEL_KEYS[state] ? state : 'none';
    }

    function ciTone(state) {
      return CI_TONES[state] || 'idle';
    }

    function ciLabel(state, t) {
      return t(CI_LABEL_KEYS[ciState({ state })] || CI_LABEL_KEYS.none);
    }

    function ciCheckLabel(state, t) {
      const key = CI_CHECK_KEYS[asString(state)];
      return t(key || CI_CHECK_KEYS.neutral);
    }

    function ciCountParts(ci, t) {
      const parts = [];
      const add = (key, n) => {
        const value = asNumber(n);
        if (value != null && value > 0) parts.push(t(key, { n: value }));
      };
      add('ci.countPassed', ci && ci.passed);
      add('ci.countFailed', ci && ci.failed);
      add('ci.countPending', ci && ci.pending);
      add('ci.countSkipped', ci && ci.skipped);
      add('ci.countNeutral', ci && ci.neutral);
      return parts;
    }

    function ciTitle(ci, t) {
      const state = ciState(ci);
      const total = asNumber(ci && ci.total);
      if (state === 'none' || total === 0) return t('ci.noChecks');
      return t('ci.titleWithCounts', {
        passed: asNumber(ci && ci.passed) || 0,
        failed: asNumber(ci && ci.failed) || 0,
        pending: asNumber(ci && ci.pending) || 0,
        skipped: asNumber(ci && ci.skipped) || 0,
        neutral: asNumber(ci && ci.neutral) || 0,
      });
    }

    function ciBadge(ci, t, key) {
      const state = ciState(ci);
      return badge(key, ciTone(state), ciLabel(state, t), ciTitle(ci, t), 'dgp-badge-ci');
    }

    const AUTO_TONES = { error: 'error', warn: 'warn', success: 'success', idle: 'idle' };

    /**
     * Normalize the many auto-review states into one label/tone/title tuple.
     * "gate" is not a semantic blocking finding, so it is shown in the warning
     * tone and its label says the repository gate failed.
     */
    function autoBaseInfo(autoReview, t) {
      const ar = isObject(autoReview) ? autoReview : {};
      const score = asNumber(ar.score);
      const blockingCount = Math.max(0, asNumber(ar.blockingCount) || 0);
      const nitCount = Math.max(0, asNumber(ar.nitCount) || 0);
      if (ar.present !== true) {
        return {
          present: false,
          tone: 'idle',
          base: t('auto.unreviewed'),
          title: t('auto.unreviewedTitle'),
          score: null,
          blockingCount: 0,
          nitCount: 0,
        };
      }
      let tone = 'success';
      let base = t('auto.clean');
      let title = score != null
        ? t('auto.cleanTitle', { n: blockingCount, score })
        : t('auto.cleanTitleNoScore', { n: blockingCount });
      if (ar.gate === true) {
        tone = 'warn';
        base = t('auto.gate');
        title = t('auto.gateTitle');
      } else if (ar.blocking === true || blockingCount > 0) {
        tone = 'error';
        base = t('auto.blocking');
        title = score != null
          ? t('auto.blockingTitle', { n: Math.max(1, blockingCount), score })
          : t('auto.blockingTitleNoScore', { n: Math.max(1, blockingCount) });
      } else if (ar.approved === true) {
        base = t('auto.approved');
      } else if (!ar.verdict) {
        base = t('auto.reviewed');
      }
      if (ar.stale === true) title = `${title} · ${t('auto.staleHint')}`;
      return { present: true, tone, base, title, score, blockingCount, nitCount };
    }

    function autoPill(autoReview, t, key) {
      const info = autoBaseInfo(autoReview, t);
      let label = info.base;
      if (info.present && info.score != null) label += ` · ${info.score}`;
      if (info.present && autoReview && autoReview.stale === true) label += ` · ${t('auto.staleShort')}`;
      return badge(key, info.tone, label, info.title, 'dgp-badge-auto');
    }

    function autoScoreText(autoReview, t) {
      const score = asNumber(autoReview && autoReview.score);
      return score != null ? t('auto.scoreValue', { score }) : '';
    }

    function autoSubParts(autoReview, t) {
      if (!autoReview || autoReview.present !== true) return [];
      const parts = [];
      const scoreText = autoScoreText(autoReview, t);
      if (scoreText) parts.push(scoreText);
      const blocking = asNumber(autoReview.blockingCount) || 0;
      if (blocking > 0) parts.push(t('auto.blockingCount', { n: blocking }));
      const nit = asNumber(autoReview.nitCount) || 0;
      if (nit > 0) parts.push(t('auto.nitCount', { n: nit }));
      if (asString(autoReview.round) !== '') parts.push(t('auto.round', { round: autoReview.round }));
      if (autoReview.stale === true) parts.push(t('auto.staleShort'));
      return parts;
    }

    function authorBadge(item, t, key) {
      if (item && item.autoReview === true) {
        return badge(key, 'brand', t('discussion.autoReview'), t('discussion.autoReview'), 'dgp-badge-author');
      }
      const type = asString(item && item.authorType);
      if (type === 'self') return badge(key, 'success', t('discussion.self'), t('discussion.self'), 'dgp-badge-author');
      if (type === 'bot') return badge(key, 'idle', t('discussion.bot'), t('discussion.bot'), 'dgp-badge-author');
      return badge(key, 'idle', t('discussion.human'), t('discussion.human'), 'dgp-badge-author');
    }

    function reviewStateInfo(state, t) {
      const raw = asString(state).toUpperCase();
      if (raw === 'APPROVED') return { tone: 'success', label: t('discussion.stateApproved') };
      if (raw === 'CHANGES_REQUESTED') return { tone: 'error', label: t('discussion.stateChanges') };
      if (raw === 'DISMISSED') return { tone: 'idle', label: t('discussion.stateDismissed') };
      return { tone: 'idle', label: t('discussion.stateCommented') };
    }

    /* ----------------------------------------------------------------------
     * Filtering and grouping (mirrors CONTRACT.md).
     * -------------------------------------------------------------------- */
    function matchesQuery(pr, query) {
      const q = asString(query).trim().toLowerCase();
      if (q === '') return true;
      const repo = asString(pr && pr.repo).toLowerCase();
      const number = asString(pr && pr.number);
      const haystack = [
        repo,
        number,
        `#${number}`,
        asString(pr && pr.title).toLowerCase(),
        asString(pr && pr.author).toLowerCase(),
      ].join(' ');
      return q.split(/\s+/).filter(Boolean).every((term) => haystack.includes(term));
    }

    function matchesFilter(pr, filter) {
      if (filter === 'open') return pr && pr.state === 'open';
      if (filter === 'merged') return pr && pr.status === 'merged';
      if (filter === 'closed') return pr && pr.status === 'closed';
      if (filter === 'blocking') {
        const ar = pr && pr.autoReview;
        return Boolean(pr && pr.state === 'open' && ar && ar.present === true && (ar.blocking === true || ar.gate === true));
      }
      if (filter === 'ci_failed') return Boolean(pr && pr.state === 'open' && pr.ci && pr.ci.state === 'fail');
      return true;
    }

    function filterGroups(payload, query, filter) {
      const sourceGroups = Array.isArray(payload && payload.groups) ? payload.groups : [];
      const groups = [];
      let total = 0;
      for (const source of sourceGroups) {
        const items = (Array.isArray(source.pullRequests) ? source.pullRequests : [])
          .filter((pr) => matchesQuery(pr, query) && matchesFilter(pr, filter));
        if (items.length === 0) continue;
        const repo = asString(source.repo) || asString(items[0] && items[0].repo);
        groups.push({
          repo,
          count: items.length,
          openCount: items.filter((pr) => pr && pr.state === 'open').length,
          pullRequests: items,
        });
        total += items.length;
      }
      return { groups, total };
    }

    function computeChipCounts(payload, query) {
      const counts = { all: 0, open: 0, merged: 0, closed: 0, blocking: 0, ci_failed: 0 };
      const groups = Array.isArray(payload && payload.groups) ? payload.groups : [];
      for (const group of groups) {
        for (const pr of Array.isArray(group.pullRequests) ? group.pullRequests : []) {
          if (!matchesQuery(pr, query)) continue;
          counts.all += 1;
          for (const key of FILTERS) {
            if (key !== 'all' && matchesFilter(pr, key)) counts[key] += 1;
          }
        }
      }
      return counts;
    }

    function visibleIds(groups) {
      const ids = [];
      for (const group of groups || []) {
        for (const pr of group.pullRequests || []) {
          if (pr && typeof pr.id === 'string') ids.push(pr.id);
        }
      }
      return ids;
    }

    function formatPrWhere(pr) {
      return `${asString(pr && pr.repo) || '?'}#${asString(pr && pr.number) || '?'}`;
    }

    /* ----------------------------------------------------------------------
     * PR list rows.
     * -------------------------------------------------------------------- */
    function renderPrRow(pr, options) {
      const t = options.t;
      const selected = options.selected === true;
      const titleText = asString(pr && pr.title) || t('list.untitled');
      const updated = asString(pr && pr.updatedAt);
      const updatedTitle = updated ? t('time.updatedTitle', { time: formatDateTime(updated) }) : undefined;
      return h('li', { key: pr.id, className: 'dgp-row-item' },
        h('button', {
          type: 'button',
          className: 'dgp-row',
          'data-selected': selected ? 'true' : 'false',
          'aria-current': selected ? 'true' : undefined,
          onClick: () => options.onSelect(pr.id),
        },
          h('span', { className: 'dgp-row-head' },
            h('span', { className: 'dgp-row-num' }, `#${asString(pr.number)}`),
            h('span', { className: 'dgp-row-title', title: titleText }, titleText)),
          h('span', { className: 'dgp-row-meta' },
            statusBadge(pr.status, t, 'status'),
            ciBadge(pr.ci, t, 'ci'),
            autoPill(pr.autoReview, t, 'auto'),
            h('span', { key: 'time', className: 'dgp-row-time', title: updatedTitle }, relativeTime(updated, t)))));
    }

    function repoParts(repo) {
      const full = asString(repo) || '?';
      const slash = full.indexOf('/');
      if (slash < 0) return { owner: '', name: full };
      return { owner: full.slice(0, slash), name: full.slice(slash + 1) };
    }

    function repoInitials(repo) {
      const parts = repoParts(repo);
      return initials(parts.owner || parts.name || '?');
    }

    /**
     * One repository folder. The whole header is a toggle button; when open,
     * its PR rows are grouped under a sticky folder bar so the repository a
     * row belongs to stays obvious while scrolling a long list.
     */
    function renderGroup(group, options) {
      const t = options.t;
      const repo = asString(group.repo) || t('list.unknownRepo');
      const items = Array.isArray(group.pullRequests) ? group.pullRequests : [];
      const collapsed = options.collapsed === true;
      const openCount = asNumber(group.openCount) != null
        ? asNumber(group.openCount)
        : items.filter((pr) => pr && pr.state === 'open').length;
      const count = asNumber(group.count) != null ? asNumber(group.count) : items.length;
      const blockingCount = items.filter((pr) => pr && pr.state === 'open'
        && pr.autoReview && pr.autoReview.present === true
        && (pr.autoReview.blocking === true || pr.autoReview.gate === true)).length;
      const parts = repoParts(repo);
      const ownerText = parts.owner !== '' ? `${parts.owner}/` : '';
      const toggleLabel = collapsed ? t('group.expand', { repo }) : t('group.collapse', { repo });
      const pills = [
        badge('count', 'idle', t('group.prCount', { n: count }), undefined, 'dgp-group-pill'),
        badge('open', openCount > 0 ? 'success' : 'idle', t('group.openCount', { n: openCount }), undefined, 'dgp-group-pill'),
      ];
      if (blockingCount > 0) {
        pills.push(badge('blocking', 'error', t('group.blockingCount', { n: blockingCount }), t('filter.blockingHint'), 'dgp-group-pill'));
      }
      return h('section', {
        key: `group:${repo}`,
        className: 'dgp-group',
        'data-collapsed': collapsed ? 'true' : 'false',
        'aria-label': repo,
      },
        h('button', {
          type: 'button',
          className: 'dgp-group-head',
          'aria-expanded': collapsed ? 'false' : 'true',
          title: toggleLabel,
          onClick: () => options.onToggleRepo(repo),
        },
          h('span', { className: 'dgp-folder-icon', 'aria-hidden': true }, h(IconFolder, { size: 17 })),
          h('span', { className: 'dgp-repo-avatar', 'data-tone': avatarTone(repo), 'aria-hidden': true }, repoInitials(repo)),
          h('span', { className: 'dgp-group-identity' },
            ownerText !== '' ? h('span', { className: 'dgp-group-owner' }, ownerText) : null,
            h('span', { className: 'dgp-group-name' }, parts.name)),
          h('span', { className: 'dgp-group-pills' }, pills),
          h('span', { className: 'dgp-group-chevron', 'aria-hidden': true }, h(IconChevron, { size: 14 }))),
        collapsed
          ? null
          : h('ul', { className: 'dgp-rows' }, items.map((pr) => renderPrRow(pr, Object.assign({}, options, {
            selected: pr.id === options.selectedId,
          })))));
    }

    /* ----------------------------------------------------------------------
     * States and notices.
     * -------------------------------------------------------------------- */
    function renderNotice(tone, text, key, action) {
      return h('div', { key, className: 'dgp-notice', 'data-tone': tone || 'info', role: tone === 'error' ? 'alert' : 'status' },
        h('span', { className: 'dgp-notice-icon' }, tone === 'error' || tone === 'warn' ? h(IconWarning, { size: 15 }) : h(IconChat, { size: 15 })),
        h('span', { className: 'dgp-notice-text' }, text),
        action || null);
    }

    function renderLoading(text, t) {
      return h('div', { className: 'dgp-state', role: 'status' },
        h('span', { className: 'dgp-spinner', 'aria-hidden': true }),
        h('p', { className: 'dgp-state-hint' }, text || t('list.loading')));
    }

    function renderErrorState(info, t, onRetry) {
      const shown = errorPresentation(info, t);
      const detail = clampText(shown.detail, 500);
      return h('div', { className: 'dgp-state dgp-error-state', role: 'alert' },
        h('span', { className: 'dgp-state-glyph', 'aria-hidden': true }, h(IconWarning, { size: 24 })),
        h('h2', { className: 'dgp-state-title' }, shown.title),
        h('p', { className: 'dgp-state-hint' }, shown.hint),
        detail.text !== '' && detail.text !== shown.title
          ? h('p', { className: 'dgp-state-detail' }, t('error.details', { message: detail.text }))
          : null,
        h('button', { type: 'button', className: 'dgp-btn', 'data-variant': 'primary', onClick: onRetry }, t('error.retry')));
    }

    function renderEmptyState(glyph, title, hint, action) {
      return h('div', { className: 'dgp-state' },
        h('span', { className: 'dgp-state-glyph', 'aria-hidden': true }, glyph || h(IconBranch, { size: 24 })),
        h('h2', { className: 'dgp-state-title' }, title),
        h('p', { className: 'dgp-state-hint' }, hint),
        action || null);
    }

    /* ----------------------------------------------------------------------
     * Detail header and summary cards.
     * -------------------------------------------------------------------- */
    function renderDetailHeader(pr, t, onBack, refs) {
      const focusRefs = refs || {};
      const url = safeUrl(pr && pr.url);
      const author = asString(pr && pr.author) || '?';
      const status = pr && pr.status;
      const meta = [];
      meta.push(h('span', { key: 'by', className: 'dgp-meta-item' }, t('detail.by', { author })));
      if (asString(pr && pr.baseRef) || asString(pr && pr.headRef)) {
        meta.push(h('span', { key: 'branches', className: 'dgp-meta-item dgp-meta-branches', title: `${asString(pr.baseRef)} ← ${asString(pr.headRef)}` },
          h(IconBranch, { size: 13 }),
          h('span', { className: 'dgp-meta-code' }, t('detail.branches', { base: asString(pr.baseRef) || '?', head: asString(pr.headRef) || '?' }))));
      }
      if (asString(pr && pr.updatedAt)) {
        const exact = formatDateTime(pr.updatedAt);
        meta.push(h('span', { key: 'updated', className: 'dgp-meta-item', title: t('time.updatedTitle', { time: exact }) }, t('detail.updated', { time: relativeTime(pr.updatedAt, t) })));
      }
      if (asString(pr && pr.mergedAt)) {
        const exact = formatDateTime(pr.mergedAt);
        meta.push(h('span', { key: 'merged', className: 'dgp-meta-item', title: exact }, t('detail.merged', { time: relativeTime(pr.mergedAt, t) })));
      }
      const additions = asNumber(pr && pr.additions);
      const deletions = asNumber(pr && pr.deletions);
      const files = asNumber(pr && pr.changedFiles);
      if (additions != null || deletions != null || files != null) {
        meta.push(h('span', { key: 'stats', className: 'dgp-meta-item dgp-meta-stats' },
          t('detail.stats', { additions: additions ?? 0, deletions: deletions ?? 0, files: files ?? 0 })));
      }
      return h('div', { className: 'dgp-detail-head' },
        h('div', { className: 'dgp-detail-top' },
          h('button', { ref: focusRefs.backButtonRef, type: 'button', className: 'dgp-back', onClick: onBack },
            h(IconBack, { size: 15 }), t('detail.back')),
          h('span', { className: 'dgp-detail-where', title: formatPrWhere(pr) }, formatPrWhere(pr)),
          url
            ? h('a', { className: 'dgp-link', href: url, target: '_blank', rel: 'noreferrer noopener' },
              h(IconExternal, { size: 13 }), t('detail.openGithub'))
            : null),
        h('div', { className: 'dgp-detail-title-row' },
          h('h2', { ref: focusRefs.detailHeadingRef, tabIndex: -1, className: 'dgp-detail-title' }, asString(pr && pr.title) || t('list.untitled')),
          statusBadge(status, t, 'status')),
        h('div', { className: 'dgp-detail-meta' }, meta));
    }

    function renderSummaryCards(detail, t) {
      const ci = isObject(detail && detail.ci) ? detail.ci : {};
      const autoReview = isObject(detail && detail.autoReview) ? detail.autoReview : {};
      const counts = isObject(detail && detail.counts) ? detail.counts : {};
      const ciParts = ciCountParts(ci, t);
      const ciSub = ciParts.length > 0 ? ciParts.join(' · ') : t('summary.noChecks');
      const autoInfo = autoBaseInfo(autoReview, t);
      const autoParts = autoSubParts(autoReview, t);
      const autoSub = autoParts.length > 0 ? autoParts.join(' · ') : t('auto.noRounds');
      const totalComments = asNumber(counts.total) ?? 0;
      const breakdown = t('summary.commentBreakdown', {
        comments: asNumber(counts.issueComments) ?? 0,
        reviews: asNumber(counts.humanReviews) ?? 0,
        inline: asNumber(counts.inlineComments) ?? 0,
        rounds: asNumber(counts.autoReviewRounds) ?? 0,
      });
      return h('div', { className: 'dgp-summary' },
        h('div', { key: 'ci', className: 'dgp-summary-card', 'data-tone': ciTone(ciState(ci)), title: ciTitle(ci, t) },
          h('div', { className: 'dgp-summary-label' }, t('summary.ci')),
          h('div', { className: 'dgp-summary-value' }, ciLabel(ciState(ci), t)),
          h('div', { className: 'dgp-summary-sub' }, ciSub)),
        h('div', { key: 'auto', className: 'dgp-summary-card', 'data-tone': autoInfo.tone, title: autoInfo.title },
          h('div', { className: 'dgp-summary-label' }, t('summary.auto')),
          h('div', { className: 'dgp-summary-value' }, autoInfo.base),
          h('div', { className: 'dgp-summary-sub' }, autoSub)),
        h('div', { key: 'discussion', className: 'dgp-summary-card', 'data-tone': 'idle' },
          h('div', { className: 'dgp-summary-label' }, t('summary.discussion')),
          h('div', { className: 'dgp-summary-value' }, t('summary.items', { n: totalComments })),
          h('div', { className: 'dgp-summary-sub' }, breakdown)));
    }

    /* ----------------------------------------------------------------------
     * Description, auto review, CI, and discussion sections.
     * -------------------------------------------------------------------- */
    function renderDescriptionSection(pr, t) {
      const body = asString(pr && pr.body);
      if (body.trim() === '') return null;
      return h('details', { className: 'dgp-desc' },
        h('summary', { className: 'dgp-desc-summary' }, t('desc.title')),
        h('div', { className: 'dgp-desc-body' }, h(Markdown, { text: body, prefix: 'desc', t })));
    }

    function renderAutoRoundMeta(round, t, latest) {
      const info = autoBaseInfo(Object.assign({ present: true }, round || {}), t);
      const parts = [];
      const scoreText = autoScoreText(round, t);
      // The latest round already shows the score as its headline pill.
      if (latest !== true && scoreText) parts.push(scoreText);
      const blocking = asNumber(round && round.blockingCount);
      if (blocking != null && blocking > 0) parts.push(t('auto.blockingCount', { n: blocking }));
      const nit = asNumber(round && round.nitCount);
      if (nit != null && nit > 0) parts.push(t('auto.nitCount', { n: nit }));
      if (asString(round && round.round) !== '') parts.push(t('auto.round', { round: round.round }));
      if (asString(round && round.commit) !== '') parts.push(t('auto.commit', { commit: String(round.commit).slice(0, 12) }));
      if (round && round.stale === true) parts.push(t('auto.staleShort'));
      if (asString(round && round.source) === 'legacy') parts.push(t('auto.legacy'));
      return { info, parts };
    }

    function renderAutoRoundBody(round, t, prefix) {
      const body = asString(round && round.body);
      if (body.trim() !== '') return h(Markdown, { text: body, prefix, t });
      const state = asString(round && round.state).toUpperCase();
      return h('p', { className: 'dgp-empty-line' }, state === 'APPROVED' ? t('discussion.approvedEmpty') : t('discussion.noBody'));
    }

    function renderAutoReviewSection(autoReview, t) {
      const ar = isObject(autoReview) ? autoReview : {};
      let rounds = Array.isArray(ar.rounds) ? ar.rounds.slice() : [];
      if (rounds.length === 0 && ar.present === true) rounds = [ar];
      const latest = rounds[0] || null;
      const older = rounds.slice(1);
      return h('section', { className: 'dgp-section', 'aria-label': t('auto.review') },
        h('div', { className: 'dgp-section-head' },
          h('h3', { className: 'dgp-section-title' }, t('auto.review')),
          latest ? h('span', { className: 'dgp-section-count' }, t('auto.latest')) : null),
        !latest
          ? h('p', { className: 'dgp-empty-line' }, t('auto.noRounds'))
          : [
            (() => {
              const meta = renderAutoRoundMeta(latest, t, true);
              const url = safeUrl(latest.url || ar.url);
              return h('div', { key: 'latest', className: 'dgp-auto-card', 'data-tone': meta.info.tone },
                h('div', { className: 'dgp-auto-head' },
                  h('div', { className: 'dgp-auto-title' },
                    h('span', { className: 'dgp-auto-verdict' }, meta.info.base),
                    meta.info.score != null
                      ? h('span', { className: 'dgp-auto-score' }, t('auto.scoreValue', { score: meta.info.score }))
                      : null),
                  url
                    ? h('a', { className: 'dgp-link', href: url, target: '_blank', rel: 'noreferrer noopener' },
                      h(IconExternal, { size: 13 }), t('auto.openReview'))
                    : null),
                h('div', { className: 'dgp-auto-meta' },
                  asString(latest.reviewedAt) ? h('span', { key: 'date', className: 'dgp-meta-item' }, formatDateTime(latest.reviewedAt)) : null,
                  asString(latest.author) ? h('span', { key: 'author', className: 'dgp-meta-item' }, `@${latest.author}`) : null,
                  meta.parts.map((part, index) => h('span', { key: `p${index}`, className: 'dgp-meta-item' }, part)),
                  h('span', { key: 'state', className: 'dgp-meta-item' }, authorBadge({ autoReview: true }, t, 'auto-author'))),
                latest.stale === true
                  ? renderNotice('warn', t('auto.staleHint'), 'stale-auto')
                  : null,
                h('div', { className: 'dgp-auto-body' }, renderAutoRoundBody(latest, t, 'auto-latest')));
            })(),
            older.length > 0
              ? h('div', { key: 'older', className: 'dgp-older' },
                h('div', { className: 'dgp-older-title' }, t('auto.older', { n: older.length })),
                older.map((round, index) => {
                  const meta = renderAutoRoundMeta(round, t, false);
                  const url = safeUrl(round && round.url);
                  return h('details', { key: `round-${index}`, className: 'dgp-round', 'data-tone': meta.info.tone },
                    h('summary', { className: 'dgp-round-summary' },
                      h('span', { className: 'dgp-round-date' }, formatDateTime(round && round.reviewedAt) || `#${rounds.length - index - 1}`),
                      badge(`round-badge-${index}`, meta.info.tone, meta.info.base),
                      h('span', { className: 'dgp-round-meta' }, meta.parts.join(' · '))),
                    h('div', { className: 'dgp-round-body' },
                      url
                        ? h('div', { className: 'dgp-round-links' },
                          h('a', { className: 'dgp-link', href: url, target: '_blank', rel: 'noreferrer noopener' },
                            h(IconExternal, { size: 13 }), t('auto.openReview')))
                        : null,
                      h('div', { className: 'dgp-round-meta' },
                        asString(round && round.author) ? `@${round.author}` : '',
                        round && round.stale === true ? ` · ${t('auto.staleHint')}` : ''),
                      renderAutoRoundBody(round, t, `auto-old-${index}`)));
                }))
              : null,
          ]);
    }

    function renderCiSection(ci, t) {
      const data = isObject(ci) ? ci : { state: 'none', checks: [] };
      const checks = Array.isArray(data.checks) ? data.checks : [];
      return h('section', { className: 'dgp-section', 'aria-label': t('ci.checksTitle', { n: checks.length }) },
        h('div', { className: 'dgp-section-head' },
          h('h3', { className: 'dgp-section-title' }, t('ci.checksTitle', { n: checks.length })),
          h('span', { className: 'dgp-section-count' }, ciLabel(ciState(data), t))),
        checks.length === 0
          ? h('p', { className: 'dgp-empty-line' }, t('ci.noChecks'))
          : h('ul', { className: 'dgp-checks' }, checks.map((check, index) => {
            const state = asString(check && check.state) || 'neutral';
            const name = asString(check && check.name) || 'check';
            const url = safeUrl(check && check.url);
            const raw = asString(check && check.raw);
            const stateTitle = raw ? `${ciCheckLabel(state, t)} · ${raw}` : ciCheckLabel(state, t);
            return h('li', { key: `${name}-${index}`, className: 'dgp-check' },
              h('span', { className: 'dgp-check-dot', 'data-tone': ciTone(state), 'aria-hidden': true }),
              h('span', { className: 'dgp-check-name', title: name }, name),
              h('span', { className: 'dgp-check-state', 'data-tone': ciTone(state), title: stateTitle }, ciCheckLabel(state, t)),
              asString(check && check.app) ? h('span', { className: 'dgp-check-app' }, check.app) : null,
              url
                ? h('a', { className: 'dgp-icon-link', href: url, target: '_blank', rel: 'noreferrer noopener', title: t('discussion.openOnGithub'), 'aria-label': t('discussion.openOnGithub') },
                  h(IconExternal, { size: 13 }))
                : null);
          })));
    }

    function renderAvatar(login) {
      return h('span', { className: 'dgp-avatar', 'data-tone': avatarTone(login), 'aria-hidden': true }, initials(login));
    }

    function renderCommentTop(author, badges, time, url, t) {
      const safe = safeUrl(url);
      const timeText = formatDateTime(time);
      return h('div', { className: 'dgp-comment-head' },
        renderAvatar(author),
        h('div', { className: 'dgp-comment-who' },
          h('span', { className: 'dgp-comment-author' }, `@${asString(author) || '?'}`),
          h('span', { className: 'dgp-badges' }, badges)),
        h('span', { className: 'dgp-comment-time', title: timeText || undefined }, timeText || relativeTime(time, t)),
        safe
          ? h('a', { className: 'dgp-icon-link', href: safe, target: '_blank', rel: 'noreferrer noopener', title: t('discussion.openOnGithub'), 'aria-label': t('discussion.openOnGithub') },
            h(IconExternal, { size: 13 }))
          : null);
    }

    function renderTimelineItem(item, index, t) {
      if (!isObject(item)) return null;
      const kind = asString(item.kind);
      if (kind === 'issue') {
        return h('article', { key: `issue-${asString(item.id) || index}`, className: 'dgp-comment' },
          renderCommentTop(item.author, [
            authorBadge(item, t, 'author'),
            badge('kind', 'idle', t('discussion.issue')),
          ], item.createdAt, item.url, t),
          h('div', { className: 'dgp-comment-body' }, h(Markdown, { text: asString(item.body), prefix: `issue-${index}`, t })));
      }
      if (kind === 'review') {
        const stateInfo = reviewStateInfo(item.state, t);
        const body = asString(item.body);
        const rawState = asString(item.state).toUpperCase();
        let emptyText = t('discussion.noBody');
        if (rawState === 'APPROVED') emptyText = t('discussion.approvedEmpty');
        return h('article', { key: `review-${asString(item.id) || index}`, className: 'dgp-comment dgp-review' },
          renderCommentTop(item.author, [
            authorBadge(item, t, 'author'),
            badge('review-state', stateInfo.tone, stateInfo.label),
          ], item.createdAt, item.url, t),
          body.trim() !== ''
            ? h('div', { className: 'dgp-comment-body' }, h(Markdown, { text: body, prefix: `review-${index}`, t }))
            : h('p', { className: 'dgp-empty-line' }, emptyText));
      }
      if (kind === 'thread') {
        const path = asString(item.path) || '?';
        const line = asNumber(item.line);
        const oldLine = asNumber(item.originalLine);
        let lineText = '';
        if (line != null) lineText = `:${line}`;
        else if (oldLine != null) lineText = ` (${t('discussion.oldLine', { line: oldLine })})`;
        const safe = safeUrl(item.url);
        const comments = Array.isArray(item.comments) ? item.comments : [];
        return h('article', { key: `thread-${asString(item.id) || index}`, className: 'dgp-thread' },
          h('div', { className: 'dgp-thread-head' },
            h('span', { className: 'dgp-thread-where', title: `${path}${lineText}` },
              h(IconBranch, { size: 13 }),
              h('span', { className: 'dgp-thread-path' }, path),
              lineText ? h('span', { className: 'dgp-thread-line' }, lineText) : null),
            safe
              ? h('a', { className: 'dgp-icon-link', href: safe, target: '_blank', rel: 'noreferrer noopener', title: t('discussion.openOnGithub'), 'aria-label': t('discussion.openOnGithub') },
                h(IconExternal, { size: 13 }))
              : null),
          asString(item.diffHunk) !== ''
            ? h('details', { className: 'dgp-diff' },
              h('summary', null, t('discussion.viewContext')),
              h('pre', { className: 'dgp-diff-pre' }, asString(item.diffHunk)))
            : null,
          h('div', { className: 'dgp-thread-comments' }, comments.map((comment, commentIndex) => {
            const badges = [authorBadge(comment, t, 'author')];
            if (comment && comment.isReply === true) badges.push(badge('reply', 'idle', t('discussion.reply')));
            return h('div', {
              key: `c-${asString(comment && comment.id) || commentIndex}`,
              className: 'dgp-thread-comment',
              'data-reply': comment && comment.isReply === true ? 'true' : 'false',
            },
              renderCommentTop(comment && comment.author, badges, comment && comment.createdAt, comment && comment.url, t),
              h('div', { className: 'dgp-comment-body' }, h(Markdown, { text: asString(comment && comment.body), prefix: `thread-${index}-${commentIndex}`, t })));
          })));
      }
      return null;
    }

    function renderDiscussionSection(detail, t) {
      const timeline = Array.isArray(detail && detail.timeline) ? detail.timeline : [];
      const counts = isObject(detail && detail.counts) ? detail.counts : {};
      const limited = timeline.slice(0, MAX_ITEMS_PER_SECTION);
      return h('section', { className: 'dgp-section', 'aria-label': t('discussion.title') },
        h('div', { className: 'dgp-section-head' },
          h('h3', { className: 'dgp-section-title' }, t('discussion.title')),
          h('span', { className: 'dgp-section-count' }, t('discussion.count', { n: timeline.length }))),
        timeline.length === 0
          ? h('p', { className: 'dgp-empty-line' }, t('discussion.empty'))
          : h('div', { className: 'dgp-timeline' },
            limited.map((item, index) => renderTimelineItem(item, index, t)),
            timeline.length > limited.length
              ? renderNotice('info', t('discussion.limited', { shown: limited.length, total: timeline.length }), 'timeline-limited')
              : null));
    }

    function renderDetailContent(detail, t, onBack, refs) {
      const pr = isObject(detail && detail.pullRequest) ? detail.pullRequest : {};
      const warnings = Array.isArray(detail && detail.warnings) ? detail.warnings : [];
      return h('div', { className: 'dgp-detail-scroll' },
        renderDetailHeader(pr, t, onBack, refs),
        warnings.length > 0
          ? h('div', { className: 'dgp-detail-warnings' }, warnings.map((warning, index) => renderNotice('warn', asString(warning), `w${index}`)))
          : null,
        renderSummaryCards(detail, t),
        renderDescriptionSection(pr, t),
        renderAutoReviewSection(detail && detail.autoReview, t),
        renderCiSection(detail && detail.ci, t),
        renderDiscussionSection(detail, t));
    }

    /* ----------------------------------------------------------------------
     * Host API client and the main page.
     * -------------------------------------------------------------------- */
    function isAbortError(error) {
      return Boolean(error && (error.name === 'AbortError' || error.code === 'ABORT_ERR'));
    }

    async function requestJson(path, options) {
      const opts = options || {};
      if (typeof fetch !== 'function') {
        throw Object.assign(new Error('fetch is unavailable'), { code: 'network_error' });
      }
      const init = {
        method: opts.method || 'GET',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: {},
      };
      if (opts.signal) init.signal = opts.signal;
      if (opts.body !== undefined) {
        init.headers['content-type'] = 'application/json';
        init.body = JSON.stringify(opts.body);
      }
      let res;
      try {
        res = await fetch(API_BASE + path, init);
      } catch (error) {
        if (isAbortError(error)) throw error;
        const out = new Error(asString(error && error.message) || 'Network request failed');
        out.code = 'network_error';
        throw out;
      }
      let raw = '';
      try {
        raw = res && typeof res.text === 'function' ? await res.text() : '';
      } catch (error) {
        raw = '';
      }
      let data = null;
      if (typeof raw === 'string' && raw !== '') {
        try {
          data = JSON.parse(raw);
        } catch (error) {
          data = null;
        }
      }
      const status = res && typeof res.status === 'number' ? res.status : 0;
      const httpOk = Boolean(res) && res.ok !== false && !(status >= 400);
      const contentType = res && res.headers && typeof res.headers.get === 'function'
        ? String(res.headers.get('content-type') || '')
        : '';
      if (data === null && /text\/html/i.test(contentType) && httpOk) {
        throw Object.assign(new Error('DSH login page returned'), { code: 'dsh_unauthorized', status });
      }
      if (!httpOk || (isObject(data) && data.ok === false)) {
        const source = isObject(data) && isObject(data.error) ? data.error : {};
        const out = new Error(asString(source.message) || `Request failed (HTTP ${status})`);
        out.code = asString(source.code) || (status === 401 ? 'unauthorized' : status === 404 ? 'not_found' : 'http_error');
        out.status = status;
        throw out;
      }
      if (!isObject(data)) {
        throw Object.assign(new Error('Unexpected response from DSH backend'), { code: 'bad_response', status });
      }
      return data;
    }

    function PullRequestsPage(props) {
      const source = props || {};
      const t = typeof source.translate === 'function' ? source.translate : makeTranslate(null, () => 'zh');

      const [stateData, setStateData] = useState(null);
      const [listLoading, setListLoading] = useState(true);
      const [listRefreshing, setListRefreshing] = useState(false);
      const [listError, setListError] = useState(null);
      const [lastLoadedAt, setLastLoadedAt] = useState(0);
      const [listVersion, setListVersion] = useState(0);
      const [query, setQuery] = useState('');
      const [filter, setFilter] = useState('all');
      const [selectedId, setSelectedId] = useState(null);
      const [collapsedRepos, setCollapsedRepos] = useState(() => readCollapsedRepos());
      const [mobilePane, setMobilePane] = useState('list');
      const [detail, setDetail] = useState(null);
      const [detailLoading, setDetailLoading] = useState(false);
      const [detailError, setDetailError] = useState(null);
      const [detailRequestKey, setDetailRequestKey] = useState(0);

      const listInFlightRef = useRef(false);
      const pendingForceRef = useRef(false);
      const detailForceRef = useRef(false);
      const lastLoadRef = useRef(0);
      const refreshRef = useRef(null);
      const focusIntentRef = useRef(null);
      const detailHeadingRef = useRef(null);
      const backButtonRef = useRef(null);
      const searchInputRef = useRef(null);
      const listScrollRef = useRef(null);

      function applyListPayload(payload, options) {
        const snapshot = Boolean(options && options.snapshot);
        const clean = isObject(payload) ? Object.assign({}, payload) : {};
        if (!snapshot) {
          delete clean.snapshot;
          delete clean.snapshotSavedAt;
        }
        setStateData(clean);
        setListError(null);
        const parsed = Date.parse(asString(clean.snapshotSavedAt || clean.generatedAt));
        const stamp = snapshot && Number.isFinite(parsed) ? parsed : Date.now();
        lastLoadRef.current = stamp;
        setLastLoadedAt(stamp);
        setListVersion((value) => value + 1);
      }

      async function loadList(options) {
        const opts = options || {};
        if (listInFlightRef.current) return;
        listInFlightRef.current = true;
        if (opts.background !== true && (opts.initial === true || !stateData)) setListLoading(true);
        if (opts.silent !== true) setListRefreshing(true);
        try {
          const data = await requestJson(`/state${opts.force === true ? '?refresh=1' : ''}`, {});
          applyListPayload(data, { snapshot: false });
        } catch (error) {
          if (!isAbortError(error)) {
            setListError(makeErrorInfo(error));
            if (opts.force === true) detailForceRef.current = false;
          }
        } finally {
          listInFlightRef.current = false;
          setListLoading(false);
          setListRefreshing(false);
          if (pendingForceRef.current) {
            pendingForceRef.current = false;
            detailForceRef.current = true;
            Promise.resolve().then(() => loadList({ force: true })).catch(() => {});
          }
        }
      }

      // Open from the local snapshot immediately when one exists, then refresh
      // from GitHub in the background. Without a snapshot, fall back to the
      // normal blocking load. The auto-refresh timer (paused while hidden)
      // keeps the page fresh every refreshMs after that.
      useEffect(() => {
        let cancelled = false;
        (async () => {
          let hasSnapshot = false;
          try {
            const snapshot = await requestJson('/state?snapshot=1');
            if (cancelled) return;
            if (isObject(snapshot) && snapshot.snapshot === true && Array.isArray(snapshot.groups)) {
              hasSnapshot = true;
              applyListPayload(snapshot, { snapshot: true });
              setListLoading(false);
            }
          } catch (error) {
            // A missing/broken snapshot is not an error; try the live read.
          }
          if (cancelled) return;
          await loadList({ initial: !hasSnapshot, background: hasSnapshot });
        })();
        return () => { cancelled = true; };
      }, []);

      refreshRef.current = () => {
        if (!listInFlightRef.current) loadList({ silent: true });
      };

      useEffect(() => {
        if (typeof document === 'undefined' || typeof setInterval !== 'function') return undefined;
        const ms = Math.max(15000, asNumber(stateData && stateData.refreshMs) || DEFAULT_REFRESH_MS);
        const timer = setInterval(() => {
          if (!document.hidden) refreshRef.current && refreshRef.current();
        }, ms);
        const onVisibility = () => {
          if (!document.hidden && lastLoadRef.current > 0 && Date.now() - lastLoadRef.current >= ms) {
            refreshRef.current && refreshRef.current();
          }
        };
        document.addEventListener('visibilitychange', onVisibility);
        return () => {
          clearInterval(timer);
          document.removeEventListener('visibilitychange', onVisibility);
        };
      }, [stateData && stateData.refreshMs]);

      // Keep a visible selection: if search/filter hides it, pick the first
      // remaining PR in an expanded folder; on an empty result go back to the
      // list on narrow screens. A manual collapse keeps the current detail even
      // though its row is hidden; expanding a folder with no selection picks it.
      useEffect(() => {
        if (!stateData) return;
        const filtered = filterGroups(stateData, query, filter);
        const allIds = visibleIds(filtered.groups);
        if (selectedId && allIds.indexOf(selectedId) >= 0) return;
        const expanded = filtered.groups.filter((group) => collapsedRepos.indexOf(group.repo) < 0);
        const ids = visibleIds(expanded);
        const next = ids.length > 0 ? ids[0] : null;
        setSelectedId(next);
        if (next === null && mobilePane !== 'list') setMobilePane('list');
      }, [stateData, listVersion, query, filter, selectedId, mobilePane, collapsedRepos]);

      // Load the selected PR. If a local snapshot exists it is shown first,
      // then the live detail replaces it; a manual refresh/retry skips the
      // snapshot and bypasses the Host cache too.
      useEffect(() => {
        if (!selectedId) {
          setDetail(null);
          setDetailError(null);
          setDetailLoading(false);
          return undefined;
        }
        const hash = selectedId.lastIndexOf('#');
        const repo = hash >= 0 ? selectedId.slice(0, hash) : '';
        const number = hash >= 0 ? selectedId.slice(hash + 1) : '';
        if (repo === '' || number === '') {
          setDetailError({ code: 'bad_request', status: 400 });
          setDetailLoading(false);
          return undefined;
        }
        const force = detailForceRef.current === true;
        detailForceRef.current = false;
        const controller = typeof AbortController === 'function' ? new AbortController() : null;
        let cancelled = false;
        setDetailLoading(true);
        setDetailError(null);
        const signal = controller ? controller.signal : undefined;
        const base = `repo=${encodeURIComponent(repo)}&number=${encodeURIComponent(number)}`;
        (async () => {
          if (!force) {
            try {
              const snapshot = await requestJson(`/pr?${base}&snapshot=1`, { signal });
              if (cancelled) return;
              if (isObject(snapshot) && snapshot.snapshot === true
                  && isObject(snapshot.pullRequest) && snapshot.pullRequest.id === selectedId) {
                setDetail(snapshot);
                setDetailError(null);
                // Keep detailLoading true while the live request is in flight;
                // the matching snapshot makes the content visible immediately.
              }
            } catch (error) {
              if (cancelled) return;
              // Snapshot misses/failures are silent; the live request decides.
            }
            if (cancelled) return;
          }
          try {
            const data = await requestJson(`/pr?${base}${force ? '&refresh=1' : ''}`, { signal });
            if (cancelled) return;
            const fresh = isObject(data) ? Object.assign({}, data) : null;
            if (fresh) {
              delete fresh.snapshot;
              delete fresh.snapshotSavedAt;
            }
            setDetail(fresh);
            setDetailLoading(false);
          } catch (error) {
            if (cancelled || isAbortError(error)) return;
            setDetailError(makeErrorInfo(error));
            setDetailLoading(false);
          }
        })();
        return () => {
          cancelled = true;
          if (controller) controller.abort();
        };
      }, [selectedId, listVersion, detailRequestKey]);

      function handleRefresh() {
        if (listInFlightRef.current) {
          // A silent poll is in flight; queue one forced refresh after it.
          pendingForceRef.current = true;
          detailForceRef.current = false;
          return;
        }
        detailForceRef.current = true;
        loadList({ force: true });
      }

      function handleRetryDetail() {
        detailForceRef.current = true;
        setDetailRequestKey((value) => value + 1);
      }

      function handleSelect(id) {
        focusIntentRef.current = 'detail';
        setSelectedId(id);
        setMobilePane('detail');
      }

      function handleBackToList() {
        focusIntentRef.current = 'row';
        setMobilePane('list');
      }

      function handleClearFilters() {
        setQuery('');
        setFilter('all');
        const input = searchInputRef.current;
        if (input && typeof input.focus === 'function') {
          try { input.focus(); } catch (error) { /* focus is best effort */ }
        }
      }

      function handleClearSearch() {
        setQuery('');
        const input = searchInputRef.current;
        if (input && typeof input.focus === 'function') {
          try { input.focus(); } catch (error) { /* focus is best effort */ }
        }
      }

      function handleToggleRepo(repo) {
        const next = collapsedRepos.indexOf(repo) >= 0
          ? collapsedRepos.filter((name) => name !== repo)
          : collapsedRepos.concat(repo);
        setCollapsedRepos(next);
        persistCollapsedRepos(next);
      }

      function handleExpandAllRepos() {
        setCollapsedRepos([]);
        persistCollapsedRepos([]);
      }

      function handleCollapseAllRepos() {
        const repos = [];
        const source = stateData && Array.isArray(stateData.groups) ? stateData.groups : [];
        for (const group of source) {
          const repo = asString(group && group.repo);
          if (repo !== '' && repos.indexOf(repo) < 0) repos.push(repo);
        }
        setCollapsedRepos(repos);
        persistCollapsedRepos(repos);
      }

      const filtered = filterGroups(stateData, query, filter);
      const groups = filtered.groups;
      const chipCounts = computeChipCounts(stateData, query);
      const totalPrs = asNumber(stateData && stateData.summary && stateData.summary.total)
        ?? (Array.isArray(stateData && stateData.pullRequests) ? stateData.pullRequests.length : 0);
      const activeFilters = query.trim() !== '' || filter !== 'all';
      const login = asString(stateData && stateData.login) || asString(stateData && stateData.viewer) || '';
      const viewer = asString(stateData && stateData.viewer);
      const mismatch = viewer !== '' && asString(stateData && stateData.login) !== '' && viewer.toLowerCase() !== asString(stateData.login).toLowerCase();
      const lastLoadedText = lastLoadedAt > 0 ? formatDateTime(new Date(lastLoadedAt).toISOString()) : '';
      const warnings = Array.isArray(stateData && stateData.warnings) ? stateData.warnings : [];
      const detailMatches = Boolean(selectedId && detail && detail.pullRequest && detail.pullRequest.id === selectedId);
      const detailRefs = { detailHeadingRef, backButtonRef };
      const snapshotActive = Boolean(stateData && stateData.snapshot === true);
      const anyCollapsed = groups.some((group) => collapsedRepos.indexOf(group.repo) >= 0);
      const allCollapsed = groups.length > 0 && groups.every((group) => collapsedRepos.indexOf(group.repo) >= 0);
      const listErrorPresentation = listError ? errorPresentation(listError, t) : null;
      const staleListText = listErrorPresentation
        ? `${t('list.staleNotice')} ${listErrorPresentation.title}`
        : t('list.staleNotice');

      // Reset the list scroll when the visible result set changes so an
      // auto-moved selection is never off-screen.
      useEffect(() => {
        const container = listScrollRef.current;
        if (container && typeof container === 'object' && 'scrollTop' in container) container.scrollTop = 0;
      }, [query, filter]);

      // Move keyboard focus with the pane change: to the detail heading after
      // selecting a PR, and back to the selected row after "Back to list".
      // The intent waits until the target is mounted (e.g. while detail loads).
      useEffect(() => {
        const intent = focusIntentRef.current;
        if (!intent) return;
        if (intent === 'detail') {
          const target = detailHeadingRef.current || backButtonRef.current;
          if (!target || typeof target.focus !== 'function') return;
          focusIntentRef.current = null;
          try { target.focus({ preventScroll: true }); } catch (error) { try { target.focus(); } catch (ignored) { /* best effort */ } }
        } else if (intent === 'row') {
          const container = listScrollRef.current;
          const target = container && typeof container.querySelector === 'function'
            ? container.querySelector('.dgp-row[aria-current="true"]')
            : null;
          if (!target || typeof target.focus !== 'function') return;
          focusIntentRef.current = null;
          try { target.focus({ preventScroll: true }); } catch (error) { try { target.focus(); } catch (ignored) { /* best effort */ } }
          if (typeof target.scrollIntoView === 'function') {
            try { target.scrollIntoView({ block: 'nearest' }); } catch (error) { /* best effort */ }
          }
        }
      }, [selectedId, mobilePane, detailMatches, listVersion]);

      let listContent;
      if (!stateData && listLoading) {
        listContent = renderLoading(t('list.loading'), t);
      } else if (!stateData && listError) {
        listContent = renderErrorState(listError, t, () => loadList({ force: true, initial: true }));
      } else if (stateData && totalPrs === 0) {
        listContent = renderEmptyState(
          h(IconBranch, { size: 24 }),
          t('list.noPrsTitle'),
          t('list.noPrsHint', { login: stateData.login || '?' }),
        );
      } else if (stateData && groups.length === 0) {
        listContent = renderEmptyState(
          h(IconSearch, { size: 24 }),
          t('list.emptyTitle'),
          t('list.emptyHint'),
          h('button', { type: 'button', className: 'dgp-btn', onClick: handleClearFilters }, t('list.clearFilters')),
        );
      } else {
        listContent = h('div', { className: 'dgp-groups', ref: listScrollRef }, groups.map((group) => renderGroup(group, {
          t,
          selectedId,
          onSelect: handleSelect,
          collapsed: collapsedRepos.indexOf(group.repo) >= 0,
          onToggleRepo: handleToggleRepo,
        })));
      }

      let rightContent;
      if (!selectedId) {
        if (!stateData && listLoading) {
          rightContent = renderLoading(t('list.loading'), t);
        } else if (stateData && totalPrs === 0) {
          rightContent = renderEmptyState(
            h(IconBranch, { size: 24 }),
            t('list.noPrsTitle'),
            t('list.noPrsHint', { login: login || '?' }),
          );
        } else if (stateData && groups.length === 0) {
          rightContent = renderEmptyState(h(IconSearch, { size: 24 }), t('list.emptyTitle'), t('list.emptyHint'));
        } else {
          rightContent = renderEmptyState(h(IconChat, { size: 24 }), t('detail.emptyTitle'), t('detail.emptyHint'));
        }
      } else if (detailMatches) {
        rightContent = h(Fragment, null,
          detailError
            ? h('div', { className: 'dgp-pane-notice' },
              renderNotice('error', t('detail.staleNotice'), 'detail-stale',
                h('button', { type: 'button', className: 'dgp-linkbtn', onClick: handleRetryDetail }, t('detail.retry'))))
            : null,
          renderDetailContent(detail, t, handleBackToList, detailRefs));
      } else if (detailError && !detailLoading) {
        rightContent = renderErrorState(detailError, t, handleRetryDetail);
      } else {
        rightContent = renderLoading(t('detail.loading'), t);
      }

      const listCountText = !stateData
        ? ''
        : activeFilters
          ? t('list.countFiltered', { n: filtered.total, total: totalPrs })
          : t('list.count', { n: totalPrs });

      return h('div', { className: 'dgp-root' },
        h('style', { key: 'dgp-style' }, STYLE_CSS),
        h('header', { className: 'dgp-header' },
          h('div', { className: 'dgp-header-inner' },
            h('div', { className: 'dgp-header-main' },
              h('div', { className: 'dgp-heading' },
                h('h1', { className: 'dgp-title' }, t('panel')),
                login !== ''
                  ? h('span', { className: 'dgp-account' }, t('header.tracked', { login }))
                  : null,
                mismatch
                  ? h('span', { className: 'dgp-account dgp-account-muted' }, t('header.viewerMismatch', { viewer }))
                  : null,
                lastLoadedText !== ''
                  ? h('span', { className: 'dgp-updated' }, t('header.updated', { time: lastLoadedText }))
                  : null,
                snapshotActive
                  ? h('span', { className: 'dgp-snapshot-tag', title: t('header.snapshotTitle') }, t('header.snapshot'))
                  : null),
              h('div', { className: 'dgp-header-actions' },
                h('button', {
                  type: 'button',
                  className: 'dgp-btn',
                  'data-variant': 'primary',
                  'data-size': 'sm',
                  disabled: listRefreshing || (listLoading && !stateData),
                  onClick: handleRefresh,
                  title: t('header.refreshTitle'),
                },
                  h('span', { className: listRefreshing ? 'dgp-icon dgp-icon-spin' : 'dgp-icon' },
                    listRefreshing ? h('span', { className: 'dgp-spinner' }) : h(IconRefresh, { size: 14 })),
                  listRefreshing ? t('header.refreshing') : t('header.refresh')))),
            h('div', { className: 'dgp-toolbar' },
              h('div', { className: 'dgp-search' },
                h(IconSearch, { size: 15 }),
                h('input', {
                  ref: searchInputRef,
                  type: 'text',
                  value: query,
                  placeholder: t('header.searchPlaceholder'),
                  'aria-label': t('header.search'),
                  enterKeyHint: 'search',
                  autoComplete: 'off',
                  spellCheck: false,
                  onChange: (event) => setQuery(event.target.value),
                  onKeyDown: (event) => {
                    if (event.key === 'Escape' && query !== '') {
                      event.preventDefault();
                      handleClearSearch();
                    }
                  },
                }),
                query !== ''
                  ? h('button', {
                    type: 'button',
                    className: 'dgp-search-clear',
                    'aria-label': t('header.clearSearch'),
                    title: t('header.clearSearch'),
                    onClick: handleClearSearch,
                  }, h(IconClose, { size: 13 }))
                  : null),
              h('div', { className: 'dgp-filters', role: 'group', 'aria-label': t('filter.aria') },
                FILTERS.map((key) => {
                  const label = t(`filter.${key}`);
                  const count = asNumber(chipCounts[key]) ?? 0;
                  let hint;
                  if (key === 'blocking') hint = t('filter.blockingHint');
                  else if (key === 'ci_failed') hint = t('filter.ciFailedHint');
                  return h('button', {
                    key,
                    type: 'button',
                    className: 'dgp-chip',
                    'data-active': filter === key ? 'true' : 'false',
                    'aria-pressed': filter === key ? 'true' : 'false',
                    title: hint,
                    onClick: () => setFilter(key),
                  },
                    h('span', { className: 'dgp-chip-label' }, label),
                    h('span', { className: 'dgp-chip-count' }, String(count)));
                }))),
            filter === 'blocking'
              ? h('div', { className: 'dgp-filter-note' }, t('filter.blockingNote'))
              : null,
            (warnings.length > 0 || (stateData && listError))
              ? h('div', { className: 'dgp-notices' },
                stateData && listError
                  ? renderNotice('error', staleListText, 'list-stale',
                    h('button', { type: 'button', className: 'dgp-linkbtn', onClick: handleRefresh }, t('list.retry')))
                  : null,
                warnings.map((warning, index) => renderNotice('warn', asString(warning), `warn-${index}`)))
              : null)),
        h('div', { className: 'dgp-body', 'data-pane': mobilePane },
          h('section', { className: 'dgp-pane dgp-listpane', 'aria-label': t('list.aria') },
            h('div', { className: 'dgp-list-head' },
              h('span', { className: 'dgp-list-count' }, listCountText),
              h('div', { className: 'dgp-list-actions', role: 'group', 'aria-label': t('list.folderActions') },
                listRefreshing && stateData
                  ? h('span', { className: 'dgp-spinner dgp-spinner-sm', 'aria-hidden': true })
                  : null,
                stateData && groups.length > 0
                  ? h('button', {
                    type: 'button',
                    className: 'dgp-linkbtn',
                    disabled: !anyCollapsed,
                    onClick: handleExpandAllRepos,
                  }, t('list.expandAll'))
                  : null,
                stateData && groups.length > 0
                  ? h('button', {
                    type: 'button',
                    className: 'dgp-linkbtn',
                    disabled: allCollapsed,
                    onClick: handleCollapseAllRepos,
                  }, t('list.collapseAll'))
                  : null)),
            h('div', { className: 'dgp-list-body' }, listContent)),
          h('section', { className: 'dgp-pane dgp-rightpane', 'aria-label': t('detail.aria') }, rightContent)));
    }

    /* ----------------------------------------------------------------------
     * Theme CSS. Rendered as a <style> child of the page root so the module
     * writes no DOM outside its component. Only --dsw-alias-* tokens (plus the
     * frame clearance variable and transparent/currentColor) carry color;
     * tints are color-mix() of those tokens. Every class is prefixed dgp-.
     * -------------------------------------------------------------------- */
    const STYLE_CSS = `
.dgp-root {
  --dgp-radius-lg: 12px;
  --dgp-radius-md: 10px;
  --dgp-radius-sm: 8px;
  --dgp-mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", "Courier New", monospace;
  display: flex;
  flex-direction: column;
  width: 100%;
  height: 100%;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
  background: var(--dsw-alias-bg-base);
  color: var(--dsw-alias-label-primary);
  font-size: 14px;
  line-height: 1.6;
}
.dgp-root *,
.dgp-root *::before,
.dgp-root *::after { box-sizing: border-box; }
.dgp-root button,
.dgp-root input { font: inherit; color: inherit; }
.dgp-root button { cursor: pointer; }
.dgp-root button:disabled { cursor: default; }
.dgp-root code,
.dgp-root pre { font-family: var(--dgp-mono); }
.dgp-root :focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 2px; }
.dgp-root [data-tone="success"] { --dgp-tone: var(--dsw-alias-state-success-primary); }
.dgp-root [data-tone="warn"] { --dgp-tone: var(--dsw-alias-state-warn-primary); }
.dgp-root [data-tone="error"] { --dgp-tone: var(--dsw-alias-state-error-primary); }
.dgp-root [data-tone="brand"] { --dgp-tone: var(--dsw-alias-brand-primary); }
.dgp-root [data-tone="idle"] { --dgp-tone: var(--dsw-alias-state-idle-primary); }
.dgp-root [data-tone="info"] { --dgp-tone: var(--dsw-alias-label-secondary); }

.dgp-icon { display: inline-flex; align-items: center; justify-content: center; flex: none; }
.dgp-icon-spin { display: inline-flex; align-items: center; justify-content: center; animation: dgp-spin 0.9s linear infinite; }
.dgp-spinner {
  display: inline-block;
  width: 15px;
  height: 15px;
  flex: none;
  border-radius: 999px;
  border: 1.5px solid color-mix(in srgb, var(--dsw-alias-label-secondary) 30%, transparent);
  border-top-color: var(--dsw-alias-label-secondary);
  animation: dgp-spin 0.8s linear infinite;
}
.dgp-spinner-sm { width: 12px; height: 12px; border-width: 1.2px; }
@keyframes dgp-spin { to { transform: rotate(360deg); } }
@media (prefers-reduced-motion: reduce) {
  .dgp-spinner, .dgp-icon-spin { animation: none; }
}

/* Buttons, links, chips */
.dgp-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  height: 32px;
  padding: 0 12px;
  border: 0.5px solid var(--dsw-alias-border-l2);
  border-radius: var(--dgp-radius-sm);
  background: transparent;
  color: var(--dsw-alias-label-primary);
  font-size: 13px;
  line-height: 20px;
  font-weight: 500;
  white-space: nowrap;
  transition: background-color 0.15s, border-color 0.15s, color 0.15s, opacity 0.15s;
}
.dgp-btn[data-variant="primary"] {
  background: var(--dsw-alias-brand-primary);
  color: var(--dsw-alias-bg-base);
  border-color: transparent;
}
.dgp-btn[data-size="sm"] { height: 28px; padding: 0 10px; font-size: 12px; line-height: 18px; }
.dgp-btn:disabled { opacity: 0.5; }
@media (hover: hover) {
  .dgp-btn:hover:not(:disabled) { background: color-mix(in srgb, var(--dsw-alias-label-primary) 6%, transparent); }
  .dgp-btn[data-variant="primary"]:hover:not(:disabled) {
    background: color-mix(in srgb, var(--dsw-alias-brand-primary) 88%, var(--dsw-alias-bg-base));
  }
}
.dgp-link {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  color: var(--dsw-alias-label-secondary);
  font-size: 12px;
  line-height: 18px;
  text-decoration: none;
  white-space: nowrap;
  flex: none;
}
.dgp-icon-link {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  flex: none;
  border-radius: 6px;
  color: var(--dsw-alias-label-secondary);
  text-decoration: none;
}
.dgp-linkbtn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 24px;
  padding: 0 7px;
  flex: none;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font-size: 12px;
  line-height: 18px;
}
.dgp-linkbtn:disabled { opacity: 0.4; cursor: default; }
@media (hover: hover) {
  .dgp-link:hover, .dgp-icon-link:hover, .dgp-linkbtn:hover { color: var(--dsw-alias-brand-primary); }
  .dgp-linkbtn:hover, .dgp-icon-link:hover { background: color-mix(in srgb, var(--dsw-alias-label-primary) 8%, transparent); }
}

/* Header */
.dgp-header {
  flex: none;
  padding: 28px clamp(16px, 3vw, 32px) 14px;
  border-bottom: 0.5px solid var(--dsw-alias-border-l1);
  background: var(--dsw-alias-bg-base);
}
[data-platform="darwin"] .dgp-header { padding-top: calc(28px + var(--dsh-frame-top-clearance, 0px)); }
.dgp-header-inner { display: flex; flex-direction: column; gap: 12px; width: 100%; max-width: 1480px; margin: 0 auto; }
.dgp-header-main { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px 16px; }
.dgp-heading { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 10px; min-width: 0; }
.dgp-title { margin: 0; font-size: 20px; line-height: 28px; font-weight: 500; }
.dgp-account { font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); white-space: nowrap; }
.dgp-account-muted { color: var(--dsw-alias-label-secondary); opacity: 0.85; }
.dgp-updated { font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); white-space: nowrap; }
.dgp-snapshot-tag {
  display: inline-flex;
  align-items: center;
  height: 20px;
  padding: 0 7px;
  border: 0.5px solid color-mix(in srgb, var(--dsw-alias-brand-primary) 40%, transparent);
  border-radius: 999px;
  background: color-mix(in srgb, var(--dsw-alias-brand-primary) 10%, transparent);
  color: var(--dsw-alias-brand-primary);
  font-size: 11px;
  line-height: 16px;
  white-space: nowrap;
}
.dgp-header-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.dgp-toolbar { display: flex; flex-wrap: wrap; align-items: center; gap: 10px 14px; min-width: 0; }
.dgp-search {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: 1 1 240px;
  max-width: 420px;
  height: 36px;
  padding: 0 8px 0 10px;
  border: 0.5px solid var(--dsw-alias-border-l2);
  border-radius: var(--dgp-radius-md);
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  transition: border-color 0.15s;
}
.dgp-search:focus-within { border-color: var(--dsw-alias-brand-primary); }
.dgp-search input {
  flex: 1;
  min-width: 0;
  height: 100%;
  padding: 0;
  border: 0;
  background: transparent;
  color: var(--dsw-alias-label-primary);
  font-size: 13px;
  outline: none;
}
.dgp-search input::placeholder { color: var(--dsw-alias-label-secondary); opacity: 0.8; }
.dgp-search-clear {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  flex: none;
  padding: 0;
  border: 0;
  border-radius: 999px;
  background: transparent;
  color: var(--dsw-alias-label-secondary);
}
@media (hover: hover) {
  .dgp-search-clear:hover { background: color-mix(in srgb, var(--dsw-alias-label-primary) 8%, transparent); color: var(--dsw-alias-label-primary); }
}
.dgp-filters { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; min-width: 0; }
.dgp-filter-note { font-size: 11px; line-height: 16px; color: var(--dsw-alias-label-secondary); }
.dgp-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 28px;
  padding: 0 9px;
  border: 0.5px solid var(--dsw-alias-border-l2);
  border-radius: 999px;
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font-size: 12px;
  line-height: 18px;
  white-space: nowrap;
  transition: background-color 0.15s, border-color 0.15s, color 0.15s;
}
.dgp-chip[data-active="true"] {
  color: var(--dsw-alias-label-primary);
  border-color: color-mix(in srgb, var(--dsw-alias-brand-primary) 45%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-brand-primary) 11%, transparent);
}
.dgp-chip-count {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 18px;
  height: 18px;
  padding: 0 4px;
  border-radius: 999px;
  background: color-mix(in srgb, var(--dsw-alias-label-primary) 7%, transparent);
  color: var(--dsw-alias-label-secondary);
  font-size: 10.5px;
  line-height: 16px;
  font-variant-numeric: tabular-nums;
}
.dgp-chip[data-active="true"] .dgp-chip-count {
  background: color-mix(in srgb, var(--dsw-alias-brand-primary) 18%, transparent);
  color: var(--dsw-alias-label-primary);
}
@media (hover: hover) {
  .dgp-chip:hover:not([data-active="true"]) { color: var(--dsw-alias-label-primary); border-color: var(--dsw-alias-border-l1); background: color-mix(in srgb, var(--dsw-alias-label-primary) 4%, transparent); }
}

/* Notices */
.dgp-notices { display: flex; flex-direction: column; gap: 6px; }
.dgp-pane-notice { flex: none; padding: 8px 10px 0; }
.dgp-notice {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 8px 10px;
  border: 0.5px solid var(--dsw-alias-border-l2);
  border-radius: var(--dgp-radius-md);
  background: color-mix(in srgb, var(--dsw-alias-label-primary) 4%, transparent);
  color: var(--dsw-alias-label-primary);
  font-size: 12px;
  line-height: 18px;
  min-width: 0;
}
.dgp-notice[data-tone="error"] {
  border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 36%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 8%, transparent);
}
.dgp-notice[data-tone="warn"] {
  border-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 36%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 10%, transparent);
}
.dgp-notice-icon { display: inline-flex; flex: none; margin-top: 2px; color: var(--dsw-alias-label-secondary); }
.dgp-notice[data-tone="error"] .dgp-notice-icon { color: var(--dsw-alias-state-error-primary); }
.dgp-notice[data-tone="warn"] .dgp-notice-icon { color: var(--dsw-alias-state-warn-primary); }
.dgp-notice-text { flex: 1; min-width: 0; overflow-wrap: anywhere; }

/* Body and panes */
.dgp-body {
  flex: 1;
  min-height: 0;
  display: grid;
  grid-template-columns: clamp(280px, 28vw, 380px) minmax(0, 1fr);
  gap: 16px;
  width: 100%;
  max-width: 1480px;
  margin: 0 auto;
  padding: 16px clamp(16px, 3vw, 32px) 20px;
}
.dgp-pane {
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
  border: 0.5px solid var(--dsw-alias-border-l2);
  border-radius: var(--dgp-radius-lg);
  background: var(--dsw-alias-bg-layer-1);
}
.dgp-list-head {
  flex: none;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 12px;
  border-bottom: 0.5px solid var(--dsw-alias-border-l1);
}
.dgp-list-count { font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.dgp-list-actions { display: flex; align-items: center; gap: 2px; flex: none; }
.dgp-list-body { flex: 1; min-height: 0; display: flex; flex-direction: column; overflow: hidden; }
.dgp-groups {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  overflow-x: hidden;
  overscroll-behavior: contain;
  padding: 10px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

/* Repository folders: each repo is a bordered card with a sticky folder bar. */
.dgp-group {
  flex: none;
  border: 1px solid color-mix(in srgb, var(--dsw-alias-border-l2) 92%, transparent);
  border-radius: var(--dgp-radius-lg);
  background: var(--dsw-alias-bg-layer-1);
}
.dgp-group-head {
  position: sticky;
  top: 0;
  z-index: 3;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 8px;
  width: 100%;
  padding: 9px 10px;
  border: 0;
  border-bottom: 0.5px solid var(--dsw-alias-border-l1);
  border-radius: 11px 11px 0 0;
  background: color-mix(in srgb, var(--dsw-alias-brand-primary) 8%, var(--dsw-alias-bg-layer-2));
  color: var(--dsw-alias-label-primary);
  text-align: left;
  cursor: pointer;
}
.dgp-group[data-collapsed="true"] .dgp-group-head { border-bottom: 0; border-radius: 11px; }
@media (hover: hover) {
  .dgp-group-head:hover { background: color-mix(in srgb, var(--dsw-alias-brand-primary) 13%, var(--dsw-alias-bg-layer-2)); }
}
.dgp-folder-icon { display: inline-flex; align-items: center; flex: none; color: var(--dsw-alias-brand-primary); }
.dgp-repo-avatar {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  flex: none;
  border: 0.5px solid color-mix(in srgb, var(--dgp-tone, var(--dsw-alias-label-secondary)) 30%, transparent);
  border-radius: 7px;
  background: color-mix(in srgb, var(--dgp-tone, var(--dsw-alias-label-secondary)) 15%, transparent);
  color: var(--dgp-tone, var(--dsw-alias-label-secondary));
  font-size: 9.5px;
  line-height: 1;
  font-weight: 600;
  letter-spacing: 0.02em;
}
.dgp-repo-avatar[data-tone="idle"] { --dgp-tone: var(--dsw-alias-label-secondary); }
.dgp-group-identity { display: flex; flex: 1 1 120px; flex-wrap: wrap; align-items: baseline; gap: 0 1px; min-width: 0; }
.dgp-group-owner { font-size: 11.5px; line-height: 18px; color: var(--dsw-alias-label-secondary); white-space: nowrap; }
.dgp-group-name { font-size: 13px; line-height: 18px; font-weight: 600; color: var(--dsw-alias-label-primary); overflow-wrap: anywhere; min-width: 0; }
.dgp-group-pills { display: flex; flex-wrap: wrap; align-items: center; gap: 4px; flex: none; }
.dgp-group-pill { height: 20px; padding: 0 6px; font-size: 10.5px; }
.dgp-group-chevron {
  display: inline-flex;
  align-items: center;
  flex: none;
  margin-left: auto;
  color: var(--dsw-alias-label-secondary);
  transform: rotate(0deg);
  transition: transform 0.15s;
}
.dgp-group[data-collapsed="true"] .dgp-group-chevron { transform: rotate(-90deg); }
.dgp-rows { list-style: none; margin: 0; padding: 0; }
.dgp-row-item { margin: 0; padding: 0; }
.dgp-row {
  position: relative;
  display: flex;
  flex-direction: column;
  gap: 6px;
  width: 100%;
  padding: 10px 12px 10px 14px;
  border: 0;
  border-bottom: 0.5px solid var(--dsw-alias-border-l1);
  border-radius: 0;
  background: transparent;
  color: inherit;
  text-align: left;
  cursor: pointer;
  min-width: 0;
}
.dgp-row-item:last-child .dgp-row { border-bottom: 0; border-radius: 0 0 11px 11px; }
.dgp-row[data-selected="true"] { background: color-mix(in srgb, var(--dsw-alias-brand-primary) 7%, transparent); }
.dgp-row[data-selected="true"]::before {
  content: "";
  position: absolute;
  left: 0;
  top: 8px;
  bottom: 8px;
  width: 2px;
  border-radius: 2px;
  background: var(--dsw-alias-brand-primary);
}
@media (hover: hover) {
  .dgp-row:hover { background: color-mix(in srgb, var(--dsw-alias-label-primary) 4%, transparent); }
  .dgp-row[data-selected="true"]:hover { background: color-mix(in srgb, var(--dsw-alias-brand-primary) 9%, transparent); }
}
.dgp-row-head { display: flex; align-items: flex-start; gap: 7px; min-width: 0; }
.dgp-row-num { flex: none; padding-top: 1px; font-family: var(--dgp-mono); font-size: 11.5px; line-height: 20px; color: var(--dsw-alias-label-secondary); }
.dgp-row-title {
  flex: 1;
  min-width: 0;
  font-size: 14px;
  line-height: 20px;
  font-weight: 500;
  color: var(--dsw-alias-label-primary);
  overflow-wrap: anywhere;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
.dgp-row-meta { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 6px; min-width: 0; }
.dgp-row-time { margin-left: auto; flex: none; font-size: 11px; line-height: 16px; color: var(--dsw-alias-label-secondary); white-space: nowrap; }

/* Badges */
.dgp-badge {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 20px;
  padding: 0 7px;
  border: 0.5px solid color-mix(in srgb, var(--dgp-tone, var(--dsw-alias-border-l2)) 32%, transparent);
  border-radius: 999px;
  background: color-mix(in srgb, var(--dgp-tone, var(--dsw-alias-label-secondary)) 10%, transparent);
  color: var(--dgp-tone, var(--dsw-alias-label-secondary));
  font-size: 11px;
  line-height: 16px;
  font-weight: 500;
  white-space: nowrap;
  max-width: 100%;
}
.dgp-badge[data-tone="idle"] {
  border-color: var(--dsw-alias-border-l2);
  background: color-mix(in srgb, var(--dsw-alias-label-secondary) 7%, transparent);
  color: var(--dsw-alias-label-secondary);
}
.dgp-badge[data-tone="brand"] { color: var(--dsw-alias-brand-primary); }
.dgp-badge-auto { font-variant-numeric: tabular-nums; }
.dgp-badges { display: inline-flex; flex-wrap: wrap; align-items: center; gap: 4px; min-width: 0; }

/* Loading / empty / error states */
.dgp-state {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 10px;
  padding: 28px 20px;
  text-align: center;
}
.dgp-state-glyph { display: inline-flex; align-items: center; justify-content: center; color: var(--dsw-alias-label-secondary); }
.dgp-error-state .dgp-state-glyph { color: var(--dsw-alias-state-error-primary); }
.dgp-state-title { margin: 0; font-size: 15px; line-height: 22px; font-weight: 500; color: var(--dsw-alias-label-primary); }
.dgp-state-hint { margin: 0; max-width: 420px; font-size: 12.5px; line-height: 1.65; color: var(--dsw-alias-label-secondary); overflow-wrap: anywhere; }
.dgp-state-detail { margin: 0; max-width: 520px; font-size: 11.5px; line-height: 1.55; color: var(--dsw-alias-label-secondary); opacity: 0.85; overflow-wrap: anywhere; word-break: break-word; }
.dgp-empty-line { margin: 0; font-size: 12.5px; line-height: 1.6; color: var(--dsw-alias-label-secondary); }

/* Detail */
.dgp-rightpane { position: relative; }
.dgp-detail-scroll { flex: 1; min-height: 0; overflow-y: auto; overflow-x: hidden; overscroll-behavior: contain; padding: 16px 18px 24px; }
.dgp-detail-warnings { flex: none; display: flex; flex-direction: column; gap: 6px; padding: 10px 12px 0; }
.dgp-detail-head { display: flex; flex-direction: column; gap: 8px; min-width: 0; }
.dgp-detail-top { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; min-width: 0; }
.dgp-back {
  display: none;
  align-items: center;
  gap: 4px;
  height: 28px;
  padding: 0 8px 0 4px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font-size: 12px;
  line-height: 18px;
}
.dgp-detail-where { flex: 1; min-width: 0; font-family: var(--dgp-mono); font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dgp-detail-title-row { display: flex; flex-wrap: wrap; align-items: flex-start; gap: 8px 10px; min-width: 0; }
.dgp-detail-title { flex: 1 1 260px; min-width: 0; margin: 0; font-size: 19px; line-height: 27px; font-weight: 500; overflow-wrap: anywhere; }
.dgp-detail-meta { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 12px; min-width: 0; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); }
.dgp-meta-item { display: inline-flex; align-items: center; gap: 4px; min-width: 0; white-space: nowrap; }
.dgp-meta-branches { max-width: 100%; overflow: hidden; }
.dgp-meta-code { font-family: var(--dgp-mono); font-size: 11px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dgp-meta-stats { font-variant-numeric: tabular-nums; }

/* Summary cards */
.dgp-summary { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 8px; margin-top: 14px; }
.dgp-summary-card {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
  padding: 10px 12px;
  border: 0.5px solid var(--dsw-alias-border-l2);
  border-radius: var(--dgp-radius-md);
  background: color-mix(in srgb, var(--dsw-alias-bg-layer-2) 50%, var(--dsw-alias-bg-layer-1));
}
.dgp-summary-card[data-tone="idle"] { --dgp-tone: var(--dsw-alias-label-secondary); }
.dgp-summary-label { display: flex; align-items: center; gap: 5px; font-size: 11px; line-height: 16px; color: var(--dsw-alias-label-secondary); }
.dgp-summary-label::before { content: ""; width: 6px; height: 6px; flex: none; border-radius: 999px; background: var(--dgp-tone, var(--dsw-alias-label-secondary)); }
.dgp-summary-value { font-size: 14px; line-height: 20px; font-weight: 500; color: var(--dsw-alias-label-primary); overflow-wrap: anywhere; }
.dgp-summary-sub { font-size: 11px; line-height: 16px; color: var(--dsw-alias-label-secondary); overflow-wrap: anywhere; }

/* Sections */
.dgp-section { display: flex; flex-direction: column; gap: 10px; margin-top: 18px; padding-top: 16px; border-top: 0.5px solid var(--dsw-alias-border-l1); min-width: 0; }
.dgp-section-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; min-width: 0; }
.dgp-section-title { margin: 0; font-size: 14px; line-height: 20px; font-weight: 600; color: var(--dsw-alias-label-primary); }
.dgp-section-count { font-size: 11px; line-height: 16px; color: var(--dsw-alias-label-secondary); white-space: nowrap; flex: none; }

/* Description */
.dgp-desc {
  margin-top: 14px;
  border: 0.5px solid var(--dsw-alias-border-l2);
  border-radius: var(--dgp-radius-md);
  background: color-mix(in srgb, var(--dsw-alias-bg-layer-2) 45%, transparent);
}
.dgp-desc-summary { cursor: pointer; padding: 8px 12px; font-size: 12px; line-height: 18px; font-weight: 500; color: var(--dsw-alias-label-primary); }
.dgp-desc-body { padding: 0 12px 12px; min-width: 0; }

/* Auto review */
.dgp-auto-card {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 12px 14px;
  border: 0.5px solid color-mix(in srgb, var(--dgp-tone, var(--dsw-alias-border-l2)) 38%, transparent);
  border-radius: var(--dgp-radius-md);
  background: color-mix(in srgb, var(--dgp-tone, var(--dsw-alias-label-secondary)) 5%, var(--dsw-alias-bg-layer-1));
  min-width: 0;
}
.dgp-auto-card[data-tone="success"] { --dgp-tone: var(--dsw-alias-state-success-primary); }
.dgp-auto-head { display: flex; flex-wrap: wrap; align-items: flex-start; justify-content: space-between; gap: 6px 10px; }
.dgp-auto-title { display: flex; flex-wrap: wrap; align-items: baseline; gap: 8px; min-width: 0; }
.dgp-auto-verdict { font-size: 15px; line-height: 22px; font-weight: 600; color: var(--dgp-tone, var(--dsw-alias-label-primary)); }
.dgp-auto-score {
  padding: 1px 7px;
  border: 0.5px solid color-mix(in srgb, var(--dgp-tone, var(--dsw-alias-brand-primary)) 34%, transparent);
  border-radius: 999px;
  background: color-mix(in srgb, var(--dgp-tone, var(--dsw-alias-brand-primary)) 12%, transparent);
  color: var(--dsw-alias-label-primary);
  font-size: 12px;
  line-height: 18px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}
.dgp-auto-meta { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 10px; min-width: 0; font-size: 11.5px; line-height: 16px; color: var(--dsw-alias-label-secondary); }
.dgp-auto-body { min-width: 0; }
.dgp-older { display: flex; flex-direction: column; gap: 6px; }
.dgp-older-title { font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); }
.dgp-round { border: 0.5px solid var(--dsw-alias-border-l1); border-radius: var(--dgp-radius-sm); background: transparent; }
.dgp-round-summary { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 8px; padding: 7px 10px; cursor: pointer; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-primary); list-style: none; }
.dgp-round-summary::-webkit-details-marker { display: none; }
.dgp-round-summary::after {
  content: "";
  width: 7px;
  height: 7px;
  margin-left: auto;
  flex: none;
  border-right: 1.5px solid var(--dsw-alias-label-secondary);
  border-bottom: 1.5px solid var(--dsw-alias-label-secondary);
  transform: rotate(-45deg);
  transition: transform 0.15s;
}
.dgp-round[open] > .dgp-round-summary::after { transform: rotate(45deg); }
.dgp-round-date { color: var(--dsw-alias-label-secondary); font-variant-numeric: tabular-nums; white-space: nowrap; }
.dgp-round-meta { color: var(--dsw-alias-label-secondary); font-size: 11px; line-height: 16px; overflow-wrap: anywhere; }
.dgp-round-body { display: flex; flex-direction: column; gap: 6px; padding: 0 10px 10px; min-width: 0; }
.dgp-round-links { display: flex; justify-content: flex-end; }

/* CI checks */
.dgp-checks {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  border: 0.5px solid var(--dsw-alias-border-l2);
  border-radius: var(--dgp-radius-md);
  overflow: hidden;
  background: color-mix(in srgb, var(--dsw-alias-bg-layer-2) 40%, transparent);
}
.dgp-check { display: flex; align-items: center; gap: 8px; padding: 7px 10px; border-bottom: 0.5px solid var(--dsw-alias-border-l1); min-width: 0; font-size: 12.5px; line-height: 18px; }
.dgp-check:last-child { border-bottom: 0; }
.dgp-check-dot { width: 8px; height: 8px; flex: none; border-radius: 999px; background: var(--dgp-tone, var(--dsw-alias-state-idle-primary)); }
.dgp-check-dot[data-tone="idle"] { background: var(--dsw-alias-label-secondary); }
.dgp-check-name { flex: 1; min-width: 0; font-weight: 500; color: var(--dsw-alias-label-primary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dgp-check-state { flex: none; font-size: 11.5px; line-height: 16px; color: var(--dgp-tone, var(--dsw-alias-label-secondary)); white-space: nowrap; }
.dgp-check-state[data-tone="idle"] { color: var(--dsw-alias-label-secondary); }
.dgp-check-app { flex: none; max-width: 130px; font-size: 11px; line-height: 16px; color: var(--dsw-alias-label-secondary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dgp-check .dgp-icon-link { width: 22px; height: 22px; }

/* Discussion timeline */
.dgp-timeline { display: flex; flex-direction: column; gap: 10px; min-width: 0; }
.dgp-comment, .dgp-thread {
  min-width: 0;
  border: 0.5px solid var(--dsw-alias-border-l2);
  border-radius: var(--dgp-radius-md);
  background: color-mix(in srgb, var(--dsw-alias-bg-layer-2) 40%, transparent);
  overflow: hidden;
}
.dgp-comment { display: flex; flex-direction: column; gap: 8px; padding: 10px 12px; }
.dgp-comment-head { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; min-width: 0; }
.dgp-avatar {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 26px;
  flex: none;
  border-radius: 999px;
  border: 0.5px solid color-mix(in srgb, var(--dgp-tone, var(--dsw-alias-label-secondary)) 30%, transparent);
  background: color-mix(in srgb, var(--dgp-tone, var(--dsw-alias-label-secondary)) 15%, transparent);
  color: var(--dgp-tone, var(--dsw-alias-label-secondary));
  font-size: 10px;
  line-height: 1;
  font-weight: 600;
  letter-spacing: 0.02em;
}
.dgp-avatar[data-tone="idle"] { --dgp-tone: var(--dsw-alias-label-secondary); }
.dgp-comment-who { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 8px; flex: 1; min-width: 0; }
.dgp-comment-author { font-size: 13px; line-height: 18px; font-weight: 600; color: var(--dsw-alias-label-primary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 100%; }
.dgp-comment-time { flex: none; font-size: 11px; line-height: 16px; color: var(--dsw-alias-label-secondary); white-space: nowrap; font-variant-numeric: tabular-nums; }
.dgp-comment-body { min-width: 0; }
.dgp-thread-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 12px;
  border-bottom: 0.5px solid var(--dsw-alias-border-l1);
  background: color-mix(in srgb, var(--dsw-alias-label-primary) 3%, transparent);
}
.dgp-thread-where { display: inline-flex; align-items: center; gap: 5px; min-width: 0; color: var(--dsw-alias-label-secondary); font-size: 11.5px; line-height: 16px; }
.dgp-thread-path { min-width: 0; font-family: var(--dgp-mono); font-size: 11px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dgp-thread-line { flex: none; font-family: var(--dgp-mono); font-size: 11px; color: var(--dsw-alias-label-secondary); }
.dgp-thread-comments { display: flex; flex-direction: column; min-width: 0; }
.dgp-thread-comment { position: relative; display: flex; flex-direction: column; gap: 8px; padding: 10px 12px 10px 14px; border-bottom: 0.5px solid var(--dsw-alias-border-l1); min-width: 0; }
.dgp-thread-comment:last-child { border-bottom: 0; }
.dgp-thread-comment[data-reply="true"] {
  margin-left: 14px;
  padding-left: 12px;
  border-left: 2px solid color-mix(in srgb, var(--dsw-alias-brand-primary) 30%, transparent);
}
.dgp-diff { padding: 6px 12px; border-bottom: 0.5px solid var(--dsw-alias-border-l1); }
.dgp-diff summary { cursor: pointer; font-size: 11.5px; line-height: 16px; color: var(--dsw-alias-label-secondary); }
.dgp-diff-pre {
  margin: 8px 0 4px;
  padding: 8px 10px;
  border: 0.5px solid var(--dsw-alias-border-l1);
  border-radius: var(--dgp-radius-sm);
  background: color-mix(in srgb, var(--dsw-alias-bg-base) 65%, transparent);
  font-size: 11px;
  line-height: 1.55;
  overflow-x: auto;
  white-space: pre;
}

/* Markdown */
.dgp-md { min-width: 0; color: var(--dsw-alias-label-primary); font-size: 13px; line-height: 1.65; overflow-wrap: anywhere; }
.dgp-md > :first-child { margin-top: 0; }
.dgp-md > :last-child { margin-bottom: 0; }
.dgp-md-p { margin: 0 0 8px; }
.dgp-md-heading { margin: 12px 0 6px; font-weight: 600; line-height: 1.35; color: var(--dsw-alias-label-primary); }
.dgp-md h2.dgp-md-heading { font-size: 15px; }
.dgp-md h3.dgp-md-heading { font-size: 14px; }
.dgp-md h4.dgp-md-heading { font-size: 13px; }
.dgp-md h5.dgp-md-heading { font-size: 12.5px; }
.dgp-md-inline-code { padding: 1px 4px; border-radius: 4px; background: color-mix(in srgb, var(--dsw-alias-label-primary) 7%, transparent); font-size: 12px; }
.dgp-md-code {
  position: relative;
  margin: 0 0 10px;
  padding: 10px 12px;
  border: 0.5px solid var(--dsw-alias-border-l2);
  border-radius: var(--dgp-radius-sm);
  background: color-mix(in srgb, var(--dsw-alias-bg-base) 70%, transparent);
  font-size: 11.5px;
  line-height: 1.55;
  overflow-x: auto;
  white-space: pre;
}
.dgp-md-code code { white-space: pre; }
.dgp-md-lang { display: block; margin-bottom: 4px; font-family: var(--dgp-mono); font-size: 10px; line-height: 14px; color: var(--dsw-alias-label-secondary); text-transform: uppercase; letter-spacing: 0.04em; }
.dgp-md-list { margin: 0 0 8px; padding-left: 20px; }
.dgp-md-list li { margin: 2px 0; }
.dgp-md-quote { margin: 0 0 8px; padding: 2px 0 2px 10px; border-left: 2px solid var(--dsw-alias-border-l2); color: var(--dsw-alias-label-secondary); }
.dgp-md-hr { margin: 10px 0; border: 0; border-top: 0.5px solid var(--dsw-alias-border-l2); }
.dgp-md a { color: var(--dsw-alias-brand-primary); text-decoration: underline; text-underline-offset: 2px; word-break: break-word; }
.dgp-md-table-wrap { margin: 0 0 10px; border: 0.5px solid var(--dsw-alias-border-l2); border-radius: var(--dgp-radius-sm); overflow-x: auto; }
.dgp-md-table { width: 100%; border-collapse: collapse; font-size: 11.5px; line-height: 1.5; }
.dgp-md-table th, .dgp-md-table td { padding: 6px 8px; border-bottom: 0.5px solid var(--dsw-alias-border-l1); border-right: 0.5px solid var(--dsw-alias-border-l1); text-align: left; vertical-align: top; overflow-wrap: anywhere; }
.dgp-md-table th:last-child, .dgp-md-table td:last-child { border-right: 0; }
.dgp-md-table tr:last-child td { border-bottom: 0; }
.dgp-md-table th { background: color-mix(in srgb, var(--dsw-alias-label-primary) 4%, transparent); font-weight: 600; white-space: nowrap; }
.dgp-md-details { margin: 0 0 10px; padding: 6px 10px; border: 0.5px solid var(--dsw-alias-border-l2); border-radius: var(--dgp-radius-sm); background: color-mix(in srgb, var(--dsw-alias-label-primary) 3%, transparent); }
.dgp-md-details > summary { cursor: pointer; font-size: 12px; line-height: 18px; font-weight: 500; color: var(--dsw-alias-label-primary); }
.dgp-md-details-body { margin-top: 8px; }

/* Narrow screens: one pane at a time. */
@media (max-width: 960px) {
  .dgp-header { padding: 20px 14px 12px; }
  [data-platform="darwin"] .dgp-header { padding-top: calc(20px + var(--dsh-frame-top-clearance, 0px)); }
  .dgp-toolbar { flex-direction: column; align-items: stretch; gap: 8px; }
  .dgp-search { flex: none; width: 100%; max-width: none; }
  .dgp-filters { flex-wrap: nowrap; overflow-x: auto; padding-bottom: 2px; }
  .dgp-chip { flex: none; }
  .dgp-body { grid-template-columns: minmax(0, 1fr); gap: 12px; padding: 12px 12px 16px; }
  .dgp-body[data-pane="list"] .dgp-rightpane { display: none; }
  .dgp-body[data-pane="detail"] .dgp-listpane { display: none; }
  .dgp-back { display: inline-flex; }
  .dgp-detail-top {
    position: sticky;
    top: 0;
    z-index: 4;
    margin: -12px -12px 0;
    padding: 9px 12px;
    background: var(--dsw-alias-bg-layer-1);
    border-bottom: 0.5px solid var(--dsw-alias-border-l1);
  }
  .dgp-summary { grid-template-columns: minmax(0, 1fr); }
  .dgp-detail-scroll { padding: 12px 12px 20px; }
  .dgp-row-title { -webkit-line-clamp: 3; }
}
@media (max-width: 520px) {
  .dgp-header { padding-left: 12px; padding-right: 12px; }
  .dgp-body { padding: 10px 10px 12px; }
  .dgp-title { font-size: 18px; }
  .dgp-detail-title { font-size: 17px; line-height: 24px; }
  .dgp-notice { flex-wrap: wrap; }
}
@media (pointer: coarse) {
  .dgp-search input { font-size: 16px; }
  .dgp-icon-link { width: 32px; height: 32px; }
  .dgp-linkbtn { height: 30px; }
  .dgp-chip { height: 32px; }
  .dgp-row { padding-top: 12px; padding-bottom: 12px; }
}
`;

    /* ----------------------------------------------------------------------
     * Client plugin body: locale dictionaries + sidebar entry + main panel.
     * -------------------------------------------------------------------- */
    function apply(ctx) {
      const readActive = () => {
        try {
          const snapshot = ctx.locale && typeof ctx.locale.getLocale === 'function' ? ctx.locale.getLocale() : null;
          return snapshot && typeof snapshot.active === 'string' ? snapshot.active : 'zh';
        } catch (error) {
          return 'zh';
        }
      };
      let rawT = null;
      try {
        rawT = ctx.locale && typeof ctx.locale.bind === 'function' ? ctx.locale.bind(NS) : null;
      } catch (error) {
        rawT = null;
      }
      const translate = makeTranslate(rawT, readActive);
      ctx.effect(() => ctx.locale.register(NS, { zh: DICTS.zh, en: DICTS.en }), 'github-prs: dictionaries');
      ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
        name: 'sidebar.panellist',
        id: PANEL_ID,
        order: 31,
        label: () => translate('panel'),
        locale: NS,
      }, PullRequestsIcon));
      ctx.slots.inject('main', () => ctx.slots.register({
        name: 'main',
        key: PANEL_ID,
        locale: NS,
        inject: () => ({ translate }),
      }, PullRequestsPage));
    }

    return {
      inject: ['locale', 'slots'],
      apply,
    };
  },
});
