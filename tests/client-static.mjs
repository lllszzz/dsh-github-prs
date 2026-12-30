// Static invariants and mocked-runtime checks for client.js.
//
// The browser module cannot be imported as ESM (it registers through
// window.__ModuleLoader__ and requires react at factory time), so this file:
//   1. loads it with a capture-only window.__ModuleLoader__;
//   2. applies it against a fake locale/slots context and checks the sidebar
//      and main registrations, locale dictionaries, theme tokens, and safety
//      invariants;
//   3. renders the real page component with a tiny hook-capable React shim and
//      a fake same-origin Host API, driving list -> group -> detail -> filters
//      -> comments/human replies -> errors.
//
// Run: node tests/client-static.mjs

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLIENT_SOURCE = fs.readFileSync(path.join(HERE, '..', 'client.js'), 'utf8');

const NS = 'dsh-github-prs';
const PANEL_ID = 'github-prs';
const ALLOWED_TOKENS = new Set([
  '--dsw-alias-bg-base',
  '--dsw-alias-bg-layer-1',
  '--dsw-alias-bg-layer-2',
  '--dsw-alias-bg-overlay',
  '--dsw-alias-border-l1',
  '--dsw-alias-border-l2',
  '--dsw-alias-brand-primary',
  '--dsw-alias-label-primary',
  '--dsw-alias-label-secondary',
  '--dsw-alias-state-error-primary',
  '--dsw-alias-state-idle-primary',
  '--dsw-alias-state-success-primary',
  '--dsw-alias-state-warn-primary',
  '--dsw-alias-state-idle-primary',
]);

let checks = 0;
function check(label, condition, detail) {
  checks += 1;
  if (!condition) {
    console.error(`FAIL ${label}${detail !== undefined ? `\n  ${typeof detail === 'string' ? detail : JSON.stringify(detail)}` : ''}`);
    process.exitCode = 1;
  } else {
    console.log(`ok   ${label}`);
  }
}

/* --------------------------------------------------------------------------
 * Loader capture and mini React
 * ------------------------------------------------------------------------ */
function captureLoader() {
  const captured = { definition: null };
  const window = {
    __ModuleLoader__: {
      load(definition) {
        captured.definition = definition;
      },
    },
  };
  // eslint-disable-next-line no-new-func
  const run = new Function('window', CLIENT_SOURCE);
  run(window);
  return captured.definition;
}

function makeMiniReact() {
  const Fragment = Symbol('Fragment');
  const instances = new Map();
  let rootType = null;
  let rootProps = null;
  let tree = null;
  let scheduled = false;
  let rendering = false;
  let unmounted = false;
  let currentInstance = null;
  let pendingEffects = [];

  function sameDeps(a, b) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!Object.is(a[i], b[i])) return false;
    }
    return true;
  }

  function createElement(type, props, ...children) {
    const own = props ? Object.assign({}, props) : {};
    if (children.length === 1) own.children = children[0];
    else if (children.length > 1) own.children = children;
    return { type, props: own, key: own.key === undefined ? null : own.key };
  }

  function instanceFor(pathKey, type) {
    let inst = instances.get(pathKey);
    if (inst && inst.type !== type) {
      for (const hook of inst.hooks) {
        if (hook && typeof hook.cleanup === 'function') {
          try { hook.cleanup(); } catch { /* ignore */ }
        }
      }
      inst = null;
    }
    if (!inst) {
      inst = { type, hooks: [], hookIndex: 0 };
      instances.set(pathKey, inst);
    }
    return inst;
  }

  function schedule() {
    if (unmounted || scheduled) return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      if (!unmounted) flush();
    });
  }

  function flush() {
    if (rendering || unmounted) return;
    rendering = true;
    pendingEffects = [];
    try {
      tree = renderNode({ type: rootType, props: rootProps, key: null }, 'root');
    } finally {
      rendering = false;
    }
    const effects = pendingEffects;
    pendingEffects = [];
    for (const effect of effects) runEffect(effect);
  }

  function pushFlat(out, node) {
    if (node === null || node === undefined) return;
    if (Array.isArray(node)) {
      for (const entry of node) pushFlat(out, entry);
      return;
    }
    out.push(node);
  }

  function renderNode(node, nodePath) {
    if (node === null || node === undefined || typeof node === 'boolean') return null;
    if (typeof node === 'string' || typeof node === 'number') {
      return { tag: '#text', text: String(node), props: {}, children: [] };
    }
    if (Array.isArray(node)) {
      const out = [];
      for (let i = 0; i < node.length; i += 1) pushFlat(out, renderNode(node[i], `${nodePath}/${i}`));
      return out;
    }
    if (typeof node !== 'object' || typeof node.type === 'undefined') return null;
    const type = node.type;
    const props = node.props || {};
    if (type === Fragment) return renderNode(props.children, `${nodePath}/frag`);
    if (typeof type === 'function') {
      const name = type.name || 'Component';
      const compPath = `${nodePath}/${name}${node.key != null ? `:${node.key}` : ''}`;
      const inst = instanceFor(compPath, type);
      inst.hookIndex = 0;
      const saved = currentInstance;
      currentInstance = inst;
      let output;
      try {
        output = type(props);
      } finally {
        currentInstance = saved;
      }
      return renderNode(output, `${compPath}/out`);
    }
    const outProps = Object.assign({}, props);
    const children = [];
    const childPath = `${nodePath}/${String(type)}${node.key != null ? `:${node.key}` : ''}`;
    pushFlat(children, renderNode(props.children, `${childPath}/children`));
    delete outProps.children;
    delete outProps.key;
    return { tag: type, props: outProps, children };
  }

  function useState(initial) {
    const inst = currentInstance;
    const idx = inst.hookIndex;
    inst.hookIndex += 1;
    let hook = inst.hooks[idx];
    if (!hook) {
      const value = typeof initial === 'function' ? initial() : initial;
      hook = { kind: 'state', value };
      hook.set = (next) => {
        const value2 = typeof next === 'function' ? next(hook.value) : next;
        if (Object.is(value2, hook.value)) return;
        hook.value = value2;
        schedule();
      };
      inst.hooks[idx] = hook;
    }
    return [hook.value, hook.set];
  }

  function useRef(initial) {
    const inst = currentInstance;
    const idx = inst.hookIndex;
    inst.hookIndex += 1;
    if (!inst.hooks[idx]) inst.hooks[idx] = { kind: 'ref', current: initial };
    return inst.hooks[idx];
  }

  function useEffect(fn, deps) {
    const inst = currentInstance;
    const idx = inst.hookIndex;
    inst.hookIndex += 1;
    let hook = inst.hooks[idx];
    if (!hook) {
      hook = { kind: 'effect', deps: null, cleanup: null };
      inst.hooks[idx] = hook;
    }
    const nextDeps = Array.isArray(deps) ? deps : null;
    const changed = nextDeps === null || !sameDeps(hook.deps, nextDeps);
    if (changed) {
      hook.deps = nextDeps;
      pendingEffects.push({ hook, fn });
    }
  }

  function runEffect(effect) {
    const { hook, fn } = effect;
    if (typeof hook.cleanup === 'function') {
      try { hook.cleanup(); } catch { /* ignore */ }
      hook.cleanup = null;
    }
    const cleanup = fn();
    hook.cleanup = typeof cleanup === 'function' ? cleanup : null;
  }

  function unmount() {
    unmounted = true;
    for (const inst of instances.values()) {
      for (const hook of inst.hooks) {
        if (hook && typeof hook.cleanup === 'function') {
          try { hook.cleanup(); } catch { /* ignore */ }
          hook.cleanup = null;
        }
      }
    }
    instances.clear();
  }

  function mount(component, props) {
    unmounted = false;
    rootType = component;
    rootProps = props || {};
    flush();
    return { tree: () => tree, unmount };
  }

  const React = { createElement, Fragment, useState, useEffect, useRef };
  return Object.assign(React, { mount });
}

/* --------------------------------------------------------------------------
 * Tree queries and event simulation
 * ------------------------------------------------------------------------ */
function* walk(node) {
  if (!node) return;
  yield node;
  if (Array.isArray(node.children)) {
    for (const child of node.children) yield* walk(child);
  }
}

function textOf(node) {
  if (!node) return '';
  if (node.tag === '#text') return node.text;
  if (node.tag === 'style' || node.tag === 'script') return '';
  let out = '';
  if (Array.isArray(node.children)) {
    for (const child of node.children) out += visibleText(child);
  }
  return out;
}

function visibleText(root) {
  if (!root) return '';
  return textOf(root);
}

function allNodes(root, predicate) {
  const out = [];
  for (const node of walk(root)) {
    if (node.tag !== '#text' && predicate(node)) out.push(node);
  }
  return out;
}

function hasClass(node, cls) {
  return Boolean(node && node.props && typeof node.props.className === 'string'
    && node.props.className.split(/\s+/).includes(cls));
}

function byClass(root, cls) {
  return allNodes(root, (node) => hasClass(node, cls));
}

function byTag(root, tag) {
  return allNodes(root, (node) => node.tag === tag);
}

function click(node) {
  assert.ok(node, 'click target exists');
  assert.equal(typeof node.props.onClick, 'function', 'click target has onClick');
  node.props.onClick({ preventDefault() {}, stopPropagation() {}, target: {} });
}

function changeValue(node, value) {
  assert.ok(node, 'change target exists');
  assert.equal(typeof node.props.onChange, 'function', 'change target has onChange');
  node.props.onChange({ target: { value } });
}

async function settle(rounds = 14) {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
    await new Promise((resolve) => setImmediate(resolve));
  }
}

function makeResponse(payload, status = 200, contentType = 'application/json') {
  const raw = typeof payload === 'string' ? payload : JSON.stringify(payload);
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get(name) {
        return String(name).toLowerCase() === 'content-type' ? contentType : null;
      },
    },
    text: async () => raw,
  };
}

/* --------------------------------------------------------------------------
 * Fake Host API fixture
 * ------------------------------------------------------------------------ */
function makeFixture() {
  const now = Date.now();
  const iso = (minutesAgo) => new Date(now - minutesAgo * 60000).toISOString();
  const emptyAuto = {
    present: false, blocking: false, blockingCount: 0, nitCount: 0,
    score: null, verdict: null, gate: false, stale: false, approved: false,
    commit: null, round: null, reviewedAt: null, author: null, url: null,
    source: null, state: null,
  };
  const ciPass = { state: 'pass', total: 4, passed: 3, failed: 0, pending: 0, skipped: 1, neutral: 0, checks: [
    { name: 'build', state: 'pass', raw: 'SUCCESS' },
    { name: 'pre-commit', state: 'pass', raw: 'SUCCESS' },
    { name: 'integration', state: 'pass', raw: 'SUCCESS' },
    { name: 'deploy', state: 'skipped', raw: 'SKIPPED' },
  ] };
  const ciFail = { state: 'fail', total: 2, passed: 1, failed: 1, pending: 0, skipped: 0, neutral: 0, checks: [
    { name: 'build', state: 'pass', raw: 'SUCCESS' },
    { name: 'pre-commit', state: 'fail', raw: 'FAILURE' },
  ] };
  const ciNone = { state: 'none', total: 0, passed: 0, failed: 0, pending: 0, skipped: 0, neutral: 0, checks: [] };

  const pr466 = {
    id: 'acme/widget#466',
    repo: 'acme/widget', repoOwner: 'acme', repoName: 'widget',
    number: 466,
    title: 'widget: queue draft-token staging on main stream',
    url: 'https://github.com/acme/widget/pull/466',
    state: 'open', draft: true, merged: false, status: 'draft',
    author: 'octo-dev', baseRef: 'main', headRef: 'feature/draft-stream',
    headSha: 'abc123def456aaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    createdAt: iso(3000), updatedAt: iso(120), mergedAt: null,
    ci: ciPass,
    autoReview: {
      present: true, blocking: true, blockingCount: 1, nitCount: 0,
      score: 73, verdict: 'blockers', gate: false, stale: false, approved: false,
      commit: 'abc123def456', round: '3/3', reviewedAt: iso(150), author: 'review-bot',
      url: 'https://github.com/acme/widget/pull/466#pullrequestreview-1', source: 'marker', state: 'COMMENTED',
    },
  };
  const pr456 = {
    ...pr466,
    id: 'acme/widget#456', number: 456,
    title: 'build(image): trim runtime image',
    url: 'https://github.com/acme/widget/pull/456',
    state: 'open', draft: false, status: 'ready',
    headRef: 'feature/trim-runtime-image',
    headSha: 'def456abc123bbbbbbbbbbbbbbbbbbbbbbbbbbbb',
    updatedAt: iso(60), createdAt: iso(4000),
    autoReview: {
      present: true, blocking: false, blockingCount: 0, nitCount: 0,
      score: 83, verdict: 'clean', gate: false, stale: false, approved: true,
      commit: 'def456abc123', round: '1/3', reviewedAt: iso(80), author: 'review-bot',
      url: 'https://github.com/acme/widget/pull/456#pullrequestreview-2', source: 'marker', state: 'APPROVED',
    },
  };
  const pr2 = {
    id: 'octo-dev/widget#2', repo: 'octo-dev/widget', repoOwner: 'octo-dev', repoName: 'widget',
    number: 2,
    title: 'fix: Zephyr bring-up',
    url: 'https://github.com/octo-dev/widget/pull/2',
    state: 'open', draft: true, merged: false, status: 'draft',
    author: 'octo-dev', baseRef: 'main', headRef: 'feature/zephyr-bringup',
    headSha: '112233445566cccccccccccccccccccccccccccc',
    createdAt: iso(5000), updatedAt: iso(200), mergedAt: null,
    ci: ciNone,
    autoReview: { ...emptyAuto },
  };
  const pr170 = {
    ...pr2,
    id: 'acme/gadget#170', repo: 'acme/gadget', repoOwner: 'acme', repoName: 'gadget',
    number: 170,
    title: 'fix: preserve packed alignment on legacy targets',
    url: 'https://github.com/acme/gadget/pull/170',
    state: 'closed', draft: false, merged: false, status: 'closed',
    headRef: 'feature/alignment-fix', headSha: 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef',
    updatedAt: iso(300), ci: ciFail,
    autoReview: {
      present: true, blocking: true, blockingCount: 3, nitCount: 0,
      score: null, verdict: 'blockers', gate: false, stale: false, approved: false,
      commit: 'aaaaaaaaaaaa', round: null, reviewedAt: iso(310), author: 'review-bot',
      url: 'https://github.com/acme/gadget/pull/170#pullrequestreview-4', source: 'legacy', state: 'COMMENTED',
    },
  };
  const pr455 = {
    ...pr456,
    id: 'acme/widget#455', number: 455,
    title: 'build(image): trim runtime image (merged port)',
    url: 'https://github.com/acme/widget/pull/455',
    state: 'closed', draft: false, merged: true, status: 'merged',
    mergedAt: iso(240), updatedAt: iso(240),
    autoReview: {
      ...pr456.autoReview,
      url: 'https://github.com/acme/widget/pull/455#pullrequestreview-3',
    },
  };

  const groups = [
    {
      repo: 'acme/widget', count: 3, openCount: 2, updatedAt: iso(60),
      pullRequests: [pr456, pr466, pr455],
    },
    {
      repo: 'octo-dev/widget', count: 1, openCount: 1, updatedAt: iso(200),
      pullRequests: [pr2],
    },
    {
      repo: 'acme/gadget', count: 1, openCount: 0, updatedAt: iso(300),
      pullRequests: [pr170],
    },
  ];
  const pullRequests = groups.flatMap((group) => group.pullRequests);
  const state = {
    ok: true,
    login: 'octo-dev',
    viewer: 'octo-dev',
    generatedAt: new Date().toISOString(),
    refreshMs: 300000,
    summary: {
      total: 5, open: 3, ready: 1, draft: 2, merged: 1, closed: 1,
      blocking: 1, gate: 0, ciFailed: 0, ciPending: 0,
    },
    groups,
    pullRequests,
    warnings: [],
  };

  const markdownBody = [
    '**Merge verdict: 1 blocking finding — not ready to merge.**',
    '',
    'The stream branch is correct at this head, but one test still misses the copy stream.',
    '',
    'Findings: 1 blocking · 0 nit',
    '',
    '**Score: 73/100** — scope 3/3 · correctness 3/3 · validation 2/3 · claims 2/3 · simplicity 3/3.',
    '',
    '<details><summary>What changed · evidence</summary>',
    '',
    '- `enqueue_copy()` copies on the caller stream.',
    '- The new assertion tracks both streams.',
    '',
    '</details>',
  ].join('\n');

  const details = {
    'acme/widget#466': {
      ok: true,
      generatedAt: new Date().toISOString(),
      pullRequest: {
        ...pr466,
        body: '## Summary\n\nFix the draft-token staging order.\n\n- enter `copy_stream`\n- pass `--repo <pin>` and keep ?ref=<sha> intact\n- pin both copy and event\n\n<script>window.__xss = 1</script>\n\n[bad link](javascript:alert(1)) and [good link](https://example.com/evidence).',
        additions: 25, deletions: 4, changedFiles: 2,
        mergeable: true, mergeableState: 'clean',
        labels: [{ name: 'bug', color: 'd73a4a' }],
      },
      ci: {
        ...ciPass,
        checks: [
          { name: 'build', state: 'pass', raw: 'SUCCESS', app: 'github-actions', url: 'https://github.com/acme/widget/runs/1' },
          { name: 'pre-commit', state: 'pass', raw: 'SUCCESS', app: 'github-actions', url: 'https://github.com/acme/widget/runs/2' },
          { name: 'integration', state: 'pass', raw: 'SUCCESS', app: 'github-actions', url: 'https://github.com/acme/widget/runs/3' },
          { name: 'deploy', state: 'skipped', raw: 'SKIPPED', app: 'github-actions', url: 'https://github.com/acme/widget/runs/4' },
        ],
      },
      autoReview: {
        ...pr466.autoReview,
        body: markdownBody,
        rounds: [
          {
            ...pr466.autoReview,
            body: markdownBody,
            reviewedAt: iso(150), round: '3/3', blocking: true, blockingCount: 1, score: 73,
          },
          {
            ...pr466.autoReview,
            body: '**Merge verdict: 1 blocking finding — not ready to merge.**\n\nRound 2 body with `P1` details.',
            reviewedAt: iso(320), round: '2/3', blocking: true, blockingCount: 1, score: 73,
          },
          {
            ...pr466.autoReview,
            body: '**Merge verdict: 2 blocking findings — not ready to merge.**\n\nRound 1 body.',
            reviewedAt: iso(600), round: '1/3', blocking: true, blockingCount: 2, score: 73,
          },
        ],
      },
      timeline: [
        {
          kind: 'thread', id: '9000000001',
          path: 'tests/test_widget_pipeline.py', line: 444, originalLine: 444,
          autoReview: true, createdAt: iso(400),
          url: 'https://github.com/acme/widget/pull/466#discussion_r9000000001',
          diffHunk: '@@ -385,6 +387,8 @@ def test_widget_pipeline_ordering(monkeypatch):\n+    stream = self.copy_stream',
          comments: [
            {
              id: '9000000001', author: 'review-bot', authorType: 'human',
              body: '**P1** — Pin the copy stream, not just the event\n\n`enqueue_copy()` copies on the caller stream.',
              createdAt: iso(400), url: 'https://github.com/acme/widget/pull/466#discussion_r9000000001',
              autoReview: true, isReply: false,
            },
            {
              id: '9000000002', author: 'octo-dev', authorType: 'self',
              body: 'Fixed in abc123def4: `emit_batch()` now enters `runtime.stream(self.copy_stream)`.',
              createdAt: iso(180), url: 'https://github.com/acme/widget/pull/466#discussion_r9000000002',
              autoReview: false, isReply: true,
            },
          ],
        },
        {
          kind: 'issue', id: 'issue-1', author: 'octo-dev', authorType: 'self',
          body: 'Pushed the stream fix and reran locally.',
          createdAt: iso(170), url: 'https://github.com/acme/widget/pull/466#issuecomment-1',
        },
        {
          kind: 'review', id: 'review-human-1', author: 'alice-dev', authorType: 'human',
          state: 'APPROVED', body: '', createdAt: iso(100),
          url: 'https://github.com/acme/widget/pull/466#pullrequestreview-9',
        },
      ],
      counts: {
        issueComments: 1, humanReviews: 1, threads: 1, inlineComments: 2,
        autoReviewRounds: 3, autoReviewBlocking: 1, total: 4,
      },
      warnings: [],
    },
    'acme/widget#456': {
      ok: true,
      generatedAt: new Date().toISOString(),
      pullRequest: {
        ...pr456,
        body: 'Keep the runtime image minimal.',
        additions: 14, deletions: 3, changedFiles: 1,
        mergeable: true, mergeableState: 'clean', labels: [],
      },
      ci: { ...ciPass, checks: ciPass.checks.map((entry) => ({ ...entry, app: 'github-actions' })) },
      autoReview: {
        ...pr456.autoReview,
        body: '**Merge verdict: no blocking findings — ready to merge.**\n\n**Score: 83/100** — clean.',
        rounds: [
          {
            ...pr456.autoReview,
            body: '**Merge verdict: no blocking findings — ready to merge.**\n\n**Score: 83/100** — clean.',
          },
        ],
      },
      timeline: [
        {
          kind: 'issue', id: 'issue-2', author: 'alice-dev', authorType: 'human',
          body: 'LGTM', createdAt: iso(90),
          url: 'https://github.com/acme/widget/pull/456#issuecomment-2',
        },
      ],
      counts: { issueComments: 1, humanReviews: 0, threads: 0, inlineComments: 0, autoReviewRounds: 1, autoReviewBlocking: 0, total: 1 },
      warnings: [],
    },
    'acme/widget#455': {
      ok: true,
      generatedAt: new Date().toISOString(),
      pullRequest: {
        ...pr455,
        body: 'Merged version of the image cleanup.',
        additions: 14, deletions: 3, changedFiles: 1,
        mergeable: null, mergeableState: 'unknown', labels: [],
      },
      ci: { ...ciPass, checks: ciPass.checks.map((entry) => ({ ...entry, app: 'github-actions' })) },
      autoReview: {
        ...pr455.autoReview,
        body: '**Merge verdict: no blocking findings — ready to merge.**\n\n**Score: 83/100** — clean.',
        rounds: [{ ...pr455.autoReview, body: '**Merge verdict: no blocking findings — ready to merge.**\n\n**Score: 83/100** — clean.' }],
      },
      timeline: [
        {
          kind: 'issue', id: 'issue-3', author: 'alice-dev', authorType: 'human',
          body: 'LGTM', createdAt: iso(230),
          url: 'https://github.com/acme/widget/pull/455#issuecomment-3',
        },
      ],
      counts: { issueComments: 1, humanReviews: 0, threads: 0, inlineComments: 0, autoReviewRounds: 1, autoReviewBlocking: 0, total: 1 },
      warnings: [],
    },
    'octo-dev/widget#2': {
      ok: true,
      generatedAt: new Date().toISOString(),
      pullRequest: {
        ...pr2,
        body: 'Fork-only PR without checks or auto review yet.',
        additions: 100, deletions: 20, changedFiles: 7,
        mergeable: true, mergeableState: 'clean', labels: [],
      },
      ci: ciNone,
      autoReview: { ...emptyAuto, body: '', rounds: [] },
      timeline: [],
      counts: { issueComments: 0, humanReviews: 0, threads: 0, inlineComments: 0, autoReviewRounds: 0, autoReviewBlocking: 0, total: 0 },
      warnings: [],
    },
    'acme/gadget#170': {
      ok: true,
      generatedAt: new Date().toISOString(),
      pullRequest: {
        ...pr170,
        body: 'Closed PR with a failed CI check.',
        additions: 9, deletions: 5, changedFiles: 2,
        mergeable: false, mergeableState: 'dirty', labels: [],
      },
      ci: { ...ciFail, checks: ciFail.checks.map((entry) => ({ ...entry, app: 'github-actions' })) },
      autoReview: { ...emptyAuto, body: '', rounds: [] },
      timeline: [],
      counts: { issueComments: 0, humanReviews: 0, threads: 0, inlineComments: 0, autoReviewRounds: 0, autoReviewBlocking: 0, total: 0 },
      warnings: [],
    },
  };

  return { state, details };
}

function createFakeServer(options = {}) {
  const fixture = options.fixture || makeFixture();
  const calls = [];
  let stateMode = options.stateMode || 'ok';
  let detailMode = options.detailMode || 'ok';
  let snapshotState = options.snapshotState || null;
  const snapshotDetails = new Map(Object.entries(options.snapshotDetails || {}));
  const stateGate = options.stateGate || null;
  const snapshotSavedAt = '2026-12-30T09:00:00.000Z';

  async function fetchImpl(url, init = {}) {
    const href = String(url);
    const parsed = new URL(href, 'http://127.0.0.1');
    calls.push({ path: parsed.pathname, search: parsed.search });
    if (parsed.pathname === '/github-prs/api/state') {
      if (parsed.searchParams.get('snapshot') === '1') {
        if (snapshotState) return makeResponse({ ...snapshotState, ok: true, snapshot: true, snapshotSavedAt });
        return makeResponse({ ok: true, snapshot: false });
      }
      if (stateGate) await stateGate;
      if (stateMode === 'error') {
        return makeResponse({ ok: false, error: { code: 'github_no_token', message: 'No GitHub token found' } }, 401);
      }
      if (stateMode === 'forbidden') {
        return makeResponse({ ok: false, error: { code: 'github_forbidden', message: 'GitHub denied access to this repository' } }, 403);
      }
      if (stateMode === 'network') {
        throw new TypeError('fetch failed');
      }
      if (stateMode === 'html') return makeResponse('<!doctype html><html><body>login</body></html>', 200, 'text/html');
      return makeResponse(fixture.state);
    }
    if (parsed.pathname === '/github-prs/api/pr') {
      const repo = parsed.searchParams.get('repo');
      const number = parsed.searchParams.get('number');
      if (parsed.searchParams.get('snapshot') === '1') {
        const snap = snapshotDetails.get(`${repo}#${number}`);
        if (snap) return makeResponse({ ...snap, ok: true, snapshot: true, snapshotSavedAt });
        return makeResponse({ ok: true, snapshot: false });
      }
      if (detailMode === 'error') {
        return makeResponse({ ok: false, error: { code: 'github_not_found', message: 'Pull request not found' } }, 404);
      }
      const detail = fixture.details[`${repo}#${number}`];
      if (!detail) {
        return makeResponse({ ok: false, error: { code: 'github_not_found', message: 'PR not found' } }, 404);
      }
      return makeResponse(detail);
    }
    return makeResponse({ ok: false, error: { code: 'not_found', message: 'Unknown endpoint' } }, 404);
  }

  return {
    fetchImpl,
    calls,
    setStateMode(mode) { stateMode = mode; },
    setDetailMode(mode) { detailMode = mode; },
    setSnapshotState(value) { snapshotState = value; },
    setSnapshotDetail(key, value) { if (value) snapshotDetails.set(key, value); else snapshotDetails.delete(key); },
  };
}

/* --------------------------------------------------------------------------
 * Boot the captured plugin with a fake ctx.
 * ------------------------------------------------------------------------ */
function captureApp(reactArg) {
  const react = reactArg || makeMiniReact();
  const definition = captureLoader();
  assert.equal(definition.id, NS, 'loader id matches package name');
  const registrations = [];
  const localeDicts = [];
  const locale = {
    register(ns, dicts) {
      localeDicts.push({ ns, dicts });
      return () => {};
    },
    bind() { return null; },
    getLocale() { return { active: 'zh' }; },
  };
  const slots = {
    inject(_key, callback) {
      const effect = callback();
      return typeof effect === 'function' ? effect : () => {};
    },
    register(options, component) {
      registrations.push({ options, component });
      return () => {};
    },
  };
  const ctx = {
    locale,
    slots,
    effect(fn) {
      const cleanup = fn();
      return typeof cleanup === 'function' ? cleanup : () => {};
    },
  };
  const plugin = definition.factory((name) => {
    if (name === 'react') return react;
    throw new Error(`unexpected require(${name})`);
  });
  plugin.apply(ctx);
  const sidebar = registrations.find((entry) => entry.options.name === 'sidebar.panellist');
  const main = registrations.find((entry) => entry.options.name === 'main');
  const translate = main.options.inject().translate;
  return { definition, registrations, sidebar, main, translate, localeDicts, react };
}

function boot(server) {
  const react = makeMiniReact();
  const app = captureApp(react);
  const previousFetch = globalThis.fetch;
  globalThis.fetch = server.fetchImpl;
  const mounted = react.mount(app.main.component, { translate: app.translate });
  return {
    app,
    react,
    mounted,
    root: () => mounted.tree(),
    text: () => visibleText(mounted.tree()) || textOf(mounted.tree()),
    unmount() {
      mounted.unmount();
      if (previousFetch === undefined) delete globalThis.fetch;
      else globalThis.fetch = previousFetch;
    },
  };
}

function findButton(root, text) {
  return byTag(root, 'button').find((button) => textOf(button).includes(text));
}

function findChip(root, text) {
  return byClass(root, 'dgp-chip').find((button) => textOf(button).includes(text));
}

function findFolder(root, repo) {
  return byClass(root, 'dgp-group-head').find((button) => textOf(button).includes(repo));
}

async function waitFor(predicate, label, rounds = 20) {
  for (let i = 0; i < rounds; i += 1) {
    if (predicate()) return;
    await settle(2);
  }
  assert.fail(`timed out waiting for ${label}`);
}

/* --------------------------------------------------------------------------
 * Tests
 * ------------------------------------------------------------------------ */
async function main() {
  const app = captureApp();

  // Source invariants.
  check('source: only react is required', !/require\(\s*['"](?!react['"])/.test(CLIENT_SOURCE));
  check('source: no harness client package imports', !CLIENT_SOURCE.includes('@deepseek-ai/dsh-client-ui-primitives') && !CLIENT_SOURCE.includes('from \'@deepseek-ai/'));
  check('source: no dangerouslySetInnerHTML', !CLIENT_SOURCE.includes('dangerouslySetInnerHTML'));
  check('source: no iframe / eval / new Function', !/<iframe\b/i.test(CLIENT_SOURCE) && !/\beval\s*\(/.test(CLIENT_SOURCE) && !/new Function\b/.test(CLIENT_SOURCE));

  const tokens = [...CLIENT_SOURCE.matchAll(/--dsw-alias-[a-z0-9][a-z0-9-]*/g)].map((match) => match[0]);
  const unknownTokens = [...new Set(tokens)].filter((token) => !ALLOWED_TOKENS.has(token));
  check('theme: every --dsw-* token is a known theme token', unknownTokens.length === 0, unknownTokens);
  check('theme: frame clearance variable only from dsh', [...CLIENT_SOURCE.matchAll(/--dsh-[a-z0-9-]+/g)].every((match) => match[0] === '--dsh-frame-top-clearance'));

  const cssMatch = CLIENT_SOURCE.match(/const STYLE_CSS = `([\s\S]*?)`;/);
  check('style: STYLE_CSS is present', Boolean(cssMatch));
  if (cssMatch) {
    const literalColors = cssMatch[1].match(/#[0-9a-fA-F]{3,8}\b|\brgba?\(|\bhsla?\(/g);
    check('theme: no literal colors in STYLE_CSS', !literalColors, literalColors);
    check('theme: class prefix is dgp-', !/\.(dcs|dsh|dsw)-/.test(cssMatch[1]));
    check('theme: skipped/neutral CI text uses a readable neutral token', cssMatch[1].includes('.dgp-check-state[data-tone="idle"]') && cssMatch[1].includes('.dgp-check-dot[data-tone="idle"]'));
    check('a11y: auto-review history rows have a custom disclosure chevron', cssMatch[1].includes('.dgp-round-summary::after') && cssMatch[1].includes('.dgp-round[open] > .dgp-round-summary::after'));
    check('a11y: narrow-screen detail bar is sticky', cssMatch[1].includes('position: sticky;') && cssMatch[1].includes('.dgp-detail-top {'));
  }

  // Registration and locale metadata.
  check('sidebar: registered as github-prs in sidebar.panellist', Boolean(app.sidebar));
  check('sidebar: order 31 and label', app.sidebar.options.id === PANEL_ID && app.sidebar.options.order === 31 && app.sidebar.options.label() === '我的 PR', app.sidebar.options);
  check('main: registered with key github-prs', Boolean(app.main) && app.main.options.key === PANEL_ID);
  const dictEntry = app.localeDicts.find((entry) => entry.ns === NS);
  check('locale: registered zh and en dictionaries', Boolean(dictEntry && dictEntry.dicts.zh && dictEntry.dicts.en));
  const zhKeys = Object.keys(dictEntry.dicts.zh);
  const enKeys = Object.keys(dictEntry.dicts.en);
  check('locale: zh/en key parity', zhKeys.length === enKeys.length && zhKeys.every((key) => Object.prototype.hasOwnProperty.call(dictEntry.dicts.en, key)), {
    missingEn: zhKeys.filter((key) => !(key in dictEntry.dicts.en)),
    missingZh: enKeys.filter((key) => !(key in dictEntry.dicts.zh)),
  });
  check('locale: no empty strings', [...zhKeys, ...enKeys].every((key) => dictEntry.dicts.zh[key] !== '' && dictEntry.dicts.en[key] !== ''));
  check('locale: panel title is localized', dictEntry.dicts.zh.panel === '我的 PR' && dictEntry.dicts.en.panel === 'My pull requests');

  const literalKeys = [...new Set([...CLIENT_SOURCE.matchAll(/\bt\('([^']+)'/g)].map((match) => match[1]))];
  const missingLiteral = literalKeys.filter((key) => !(key in dictEntry.dicts.zh) || !(key in dictEntry.dicts.en));
  check('locale: every literal t(\'key\') exists in both dictionaries', missingLiteral.length === 0, missingLiteral);
  const dynamicKeys = [
    ...['all', 'open', 'merged', 'closed', 'blocking', 'ci_failed'].map((key) => `filter.${key}`),
    ...['ready', 'draft', 'merged', 'closed'].map((key) => `status.${key}`),
    ...['pass', 'fail', 'pending', 'none'].map((key) => `ci.${key}`),
  ];
  check('locale: dynamic filter/status/CI keys exist', dynamicKeys.every((key) => key in dictEntry.dicts.zh && key in dictEntry.dicts.en), dynamicKeys.filter((key) => !(key in dictEntry.dicts.zh)));

  // Main flow: list -> grouped rows -> auto-selected detail -> comments/replies.
  {
    const server = createFakeServer();
    const ui = boot(server);
    await waitFor(() => ui.text().includes('widget: queue draft-token staging on main stream'), 'initial list');
    check('list: live state endpoint called once after the snapshot probe', server.calls.filter((call) => call.path === '/github-prs/api/state' && !call.search.includes('snapshot=1')).length === 1, server.calls);
    const text = ui.text();
    check('list: grouped by repository', text.includes('acme/widget') && text.includes('octo-dev/widget') && text.includes('acme/gadget'));
    const folderTexts = byClass(ui.root(), 'dgp-group-head').map((node) => textOf(node));
    check('list: folder headers show repo, PR/open/blocking counts', folderTexts.length === 3
      && folderTexts.some((value) => value.includes('acme/widget') && value.includes('3 个 PR') && value.includes('2 开放') && value.includes('1 阻塞'))
      && folderTexts.some((value) => value.includes('octo-dev/widget') && value.includes('1 个 PR') && value.includes('1 开放'))
      && folderTexts.some((value) => value.includes('acme/gadget') && value.includes('1 个 PR') && value.includes('0 开放')), folderTexts);
    check('list: status badges ready/draft/merged/closed', text.includes('ready') && text.includes('draft') && text.includes('merged') && text.includes('closed'));
    check('list: CI pass label', text.includes('CI 通过'));
    check('list: auto-review blocking and clean scores', text.includes('审查阻塞 · 73') && text.includes('审查批准 · 83'));
    check('list: legacy auto-review without a score does not render 0', !text.includes('审查阻塞 · 0') && !text.includes('0/100'), text.match(/审查阻塞[^#]{0,20}/g));

    await waitFor(() => ui.text().includes('LGTM'), 'auto-selected detail');
    check('detail: auto-selected first PR is fetched', server.calls.some((call) => call.path === '/github-prs/api/pr' && call.search.includes('number=456')));
    check('detail: clean/approved auto-review card', ui.text().includes('审查批准') && ui.text().includes('83/100') && ui.text().includes('轮次 1/3'));
    check('detail: auto-review clean body and human LGTM comment', ui.text().includes('Merge verdict: no blocking findings') && ui.text().includes('LGTM'));
    check('counts: #456 breakdown includes reviews and tallies', ui.text().includes('评论 1 · 评审 0 · 行内 0 · 自动审查 1 条'), byClass(ui.root(), 'dgp-summary-sub').map((node) => textOf(node)));

    // Repository folders: collapse/expand one, then all.
    check('folders: each repo is a folder button', byClass(ui.root(), 'dgp-group-head').length === 3 && Boolean(findFolder(ui.root(), 'acme/widget')));
    click(findFolder(ui.root(), 'acme/widget'));
    await settle(16);
    check('folders: collapsing a repo hides its rows and marks aria-expanded=false', byClass(ui.root(), 'dgp-row').length === 2
      && findFolder(ui.root(), 'acme/widget').props['aria-expanded'] === 'false'
      && byClass(ui.root(), 'dgp-group').length === 3, byClass(ui.root(), 'dgp-row').map((row) => textOf(row).slice(0, 24)));
    check('folders: collapsing keeps the current detail visible', ui.text().includes('LGTM'));
    click(findFolder(ui.root(), 'acme/widget'));
    await settle(16);
    check('folders: reopening the folder restores its rows', byClass(ui.root(), 'dgp-row').length === 5 && findFolder(ui.root(), 'acme/widget').props['aria-expanded'] === 'true');

    click(findButton(ui.root(), '全部折叠'));
    await settle(16);
    check('folders: collapse all hides every row but keeps folder headers', byClass(ui.root(), 'dgp-row').length === 0 && byClass(ui.root(), 'dgp-group-head').length === 3);
    click(findButton(ui.root(), '全部展开'));
    await settle(16);
    check('folders: expand all restores every row', byClass(ui.root(), 'dgp-row').length === 5);

    // Click the blocking draft PR and inspect its review rounds, inline thread,
    // human reply, issue comment, approval, and CI counts.
    const row466 = byClass(ui.root(), 'dgp-row').find((row) => textOf(row).includes('#466'));
    check('list: row 466 exists', Boolean(row466));
    click(row466);
    await settle(16);
    await waitFor(() => ui.text().includes('Fixed in abc123def4'), 'clicked detail and human reply');
    const detailText = ui.text();
    check('selection: clicking another row fetches its detail', server.calls.some((call) => call.path === '/github-prs/api/pr' && call.search.includes('number=466')));
    const selectedRows = byClass(ui.root(), 'dgp-row')
      .filter((row) => textOf(row).includes('#466'))
      .map((row) => ({ ariaCurrent: row.props['aria-current'], selected: row.props['data-selected'], text: textOf(row).slice(0, 40) }));
    check('selection: row uses aria-current', selectedRows.length === 1 && selectedRows[0].ariaCurrent === 'true', selectedRows);
    check('a11y: row keeps its full content name (no aria-label override)', row466.props['aria-label'] === undefined, row466.props);
    check('detail: auto-review verdict and score card', detailText.includes('审查阻塞') && detailText.includes('73/100') && detailText.includes('轮次 3/3'));
    check('detail: auto-review body rendered', detailText.includes('Merge verdict: 1 blocking finding') && detailText.includes('Score: 73/100'));
    check('detail: <details> rendered as native collapsible', byTag(ui.root(), 'details').some((node) => textOf(node).includes('What changed')));
    check('detail: inline thread exposes the diff hunk context', byClass(ui.root(), 'dgp-diff').length === 1 && detailText.includes('查看代码上下文'));
    check('detail: inline thread path and line', detailText.includes('tests/test_widget_pipeline.py:444'));
    check('detail: auto-review inline comment shown', detailText.includes('Pin the copy stream, not just the event'));
    check('detail: human reply is shown with self badge', byClass(ui.root(), 'dgp-thread-comment').some((node) => textOf(node).includes('Fixed in abc123def4') && textOf(node).includes('我')));
    check('detail: auto-review badge on inline root', byClass(ui.root(), 'dgp-thread-comment').some((node) => textOf(node).includes('Pin the copy') && textOf(node).includes('自动审查')));
    check('detail: issue comment shown', detailText.includes('Pushed the stream fix'));
    check('detail: empty human approval shown', detailText.includes('批准了此 PR') && detailText.includes('@alice-dev'));
    check('detail: CI check rows and counts', detailText.includes('build') && detailText.includes('通过') && detailText.includes('跳过') && detailText.includes('1 跳过'));
    check('detail: auto-review history collapsed entries', byClass(ui.root(), 'dgp-round').length === 2);
    check('counts: #466 breakdown includes human reviews and sums to total', detailText.includes('评论 1 · 评审 1 · 行内 2 · 自动审查 3 条') && detailText.includes('3 项'), byClass(ui.root(), 'dgp-section-count').map((node) => textOf(node)));
    check('markdown: inline code and angle placeholders survive', detailText.includes('--repo <pin>') && detailText.includes('?ref=<sha>'), { pin: detailText.includes('--repo <pin>'), sha: detailText.includes('?ref=<sha>') });

    // Markdown safety: no injected script, javascript: link is not an href.
    const scripts = byTag(ui.root(), 'script');
    check('safety: comment/description HTML is not injected as script', scripts.length === 0);
    const anchors = byTag(ui.root(), 'a');
    check('safety: no javascript: anchors', anchors.every((anchor) => !String(anchor.props.href || '').startsWith('javascript:')));
    const goodLink = anchors.find((anchor) => anchor.props.href === 'https://example.com/evidence');
    check('markdown: safe external link rendered with rel/target', Boolean(goodLink) && goodLink.props.target === '_blank' && goodLink.props.rel === 'noreferrer noopener');
    const badLink = anchors.find((anchor) => textOf(anchor).includes('bad link'));
    check('markdown: unsafe link stays plain text', !badLink);

    // Filter chips: merged.
    const mergedChip = findChip(ui.root(), '已合并');
    check('filters: merged chip exists', Boolean(mergedChip));
    click(mergedChip);
    await settle(16);
    await waitFor(() => !ui.text().includes('#466') && ui.text().includes('#455'), 'merged filter result');
    const filteredText = ui.text();
    check('filters: merged only keeps merged PR', filteredText.includes('#455') && !filteredText.includes('#466') && !filteredText.includes('#456') && filteredText.includes('显示 1 / 5 个 PR'));
    check('filters: selection moves to the first visible PR', await (async () => {
      await waitFor(() => server.calls.some((call) => call.path === '/github-prs/api/pr' && call.search.includes('number=455')), 'detail 455');
      return true;
    })());
    check('filters: aria-pressed set on active chip', findChip(ui.root(), '已合并').props['aria-pressed'] === 'true');

    // Clear filter, then search for the fork PR.
    click(findChip(ui.root(), '全部'));
    await settle(16);
    const search = byTag(ui.root(), 'input').find((input) => String(input.props['aria-label'] || '').includes('搜索'));
    check('search: input exists', Boolean(search));
    changeValue(search, 'Zephyr');
    await settle(16);
    await waitFor(() => ui.text().includes('#2') && !ui.text().includes('#466'), 'Zephyr search result');
    check('search: title match filters list', ui.text().includes('Zephyr bring-up') && ui.text().includes('显示 1 / 5 个 PR'), {
      hasTitle: ui.text().includes('Zephyr bring-up'),
      hasCount: ui.text().includes('显示 1 / 5 个 PR'),
      listCount: byClass(ui.root(), 'dgp-list-count').map((node) => textOf(node)),
      rows: byClass(ui.root(), 'dgp-row').map((node) => textOf(node).slice(0, 40)),
    });
    changeValue(search, '');
    await settle(16);

    // CI-failed chip is open-only: only the closed PR has a failed check, so
    // the count is 0 and the filter reports no matches instead of surfacing a
    // historical closed failure as actionable.
    const ciChip = findChip(ui.root(), 'CI 失败');
    check('filters: CI-failed chip counts open PRs only', Boolean(ciChip) && textOf(ciChip).includes('0'), byClass(ui.root(), 'dgp-chip').map((node) => textOf(node)));
    click(ciChip);
    await settle(16);
    await waitFor(() => ui.text().includes('没有匹配的 PR'), 'empty ci_failed filter');
    check('filters: empty result explains and offers clear', ui.text().includes('调整搜索或筛选条件后再试。') && Boolean(findButton(ui.root(), '清除筛选')));
    click(findButton(ui.root(), '清除筛选'));
    await settle(16);
    await waitFor(() => ui.text().includes('#466') && ui.text().includes('#456'), 'clear filters recovery');
    check('filters: clear filters restores the list', ui.text().includes('#466') && ui.text().includes('#456'));

    // Stale refresh: fail after data loaded keeps old rows + notice.
    server.setStateMode('error');
    click(findButton(ui.root(), '刷新'));
    await settle(16);
    await waitFor(() => ui.text().includes('刷新失败，显示的是上次结果。'), 'stale refresh notice');
    check('refresh: failed refresh keeps previous list', ui.text().includes('#466') && ui.text().includes('#456'));
    check('refresh: stale notice has retry action', Boolean(findButton(ui.root(), '重试')));
    server.setStateMode('ok');
    click(findButton(ui.root(), '重试'));
    await settle(16);
    await waitFor(() => !ui.text().includes('刷新失败，显示的是上次结果。'), 'refresh recovery');
    check('refresh: retry clears stale notice', !ui.text().includes('刷新失败，显示的是上次结果。'));
    ui.unmount();
  }

  // Error state: missing token, then retry succeeds.
  {
    const server = createFakeServer({ stateMode: 'error' });
    const ui = boot(server);
    await settle(16);
    await waitFor(() => ui.text().includes('还没有可用的 GitHub 凭据'), 'missing token error state');
    check('error: no-token guidance shown', ui.text().includes('GH_TOKEN / GITHUB_TOKEN') && ui.text().includes('~/.git-credentials'));
    check('error: retry button shown', Boolean(findButton(ui.root(), '重试')));
    check('error: detail empty state not error', ui.text().includes('选择一个 PR'));
    server.setStateMode('ok');
    click(findButton(ui.root(), '重试'));
    await settle(18);
    await waitFor(() => ui.text().includes('#466'), 'recovery list');
    check('error: retry loads the list', ui.text().includes('widget: queue draft-token staging on main stream'));
    ui.unmount();
  }

  // Login HTML response is reported as an auth problem.
  {
    const server = createFakeServer({ stateMode: 'html' });
    const ui = boot(server);
    await settle(16);
    await waitFor(() => ui.text().includes('DSH 会话鉴权失败'), 'html login detection');
    check('error: HTML login page mapped to unauthorized', ui.text().includes('DSH 会话鉴权失败'));
    ui.unmount();
  }

  // GitHub 403 and DSH-unreachable errors get actionable guidance.
  {
    const server = createFakeServer({ stateMode: 'forbidden' });
    const ui = boot(server);
    await settle(16);
    await waitFor(() => ui.text().includes('GitHub 拒绝访问'), 'forbidden error state');
    check('error: GitHub 403 guidance names permissions/SSO', ui.text().includes('令牌权限') && ui.text().includes('SSO'));
    ui.unmount();
  }
  {
    const server = createFakeServer({ stateMode: 'network' });
    const ui = boot(server);
    await settle(16);
    await waitFor(() => ui.text().includes('无法连接 DSH 后端'), 'network error state');
    check('error: network failure names the DSH backend and keeps details', ui.text().includes('请确认服务正在运行') && ui.text().includes('fetch failed'), ui.text().slice(0, 300));
    ui.unmount();
  }

  // Detail error keeps a clear retry path.
  {
    const server = createFakeServer({ detailMode: 'error' });
    const ui = boot(server);
    await settle(18);
    await waitFor(() => ui.text().includes('找不到这个 PR'), 'detail error state');
    check('detail error: title and retry shown', ui.text().includes('找不到这个 PR') && Boolean(findButton(ui.root(), '重试')));
    server.setDetailMode('ok');
    click(findButton(ui.root(), '重试'));
    await settle(18);
    await waitFor(() => ui.text().includes('Fixed in abc123def4') || ui.text().includes('LGTM'), 'detail retry recovery');
    check('detail error: retry loads detail', ui.text().includes('LGTM') || ui.text().includes('Fixed in abc123def4'));
    ui.unmount();
  }

  // Snapshot fast path: rows and the selected detail render immediately from
  // the local snapshot while the live GitHub list request is still in flight.
  {
    const fixture = makeFixture();
    let releaseState;
    const stateGate = new Promise((resolve) => { releaseState = resolve; });
    const server = createFakeServer({
      fixture,
      snapshotState: fixture.state,
      snapshotDetails: {
        'acme/widget#456': fixture.details['acme/widget#456'],
      },
      stateGate,
    });
    const ui = boot(server);
    await waitFor(() => ui.text().includes('widget: queue draft-token staging on main stream'), 'snapshot list', 40);
    await waitFor(() => ui.text().includes('LGTM'), 'snapshot detail', 40);
    const snapText = ui.text();
    check('snapshot: list renders immediately from local snapshot', byClass(ui.root(), 'dgp-row').length === 5 && snapText.includes('快照'));
    check('snapshot: full-page loading state is not shown', !snapText.includes('正在读取 GitHub PR…'));
    check('snapshot: selected detail renders from the detail snapshot', snapText.includes('LGTM') && snapText.includes('Merge verdict: no blocking findings'));
    check('snapshot: local routes used while live state is still pending', server.calls.some((call) => call.path === '/github-prs/api/state' && call.search.includes('snapshot=1'))
      && server.calls.some((call) => call.path === '/github-prs/api/pr' && call.search.includes('snapshot=1'))
      && server.calls.filter((call) => call.path === '/github-prs/api/state' && !call.search.includes('snapshot=1')).length === 1);
    releaseState();
    await settle(20);
    await waitFor(() => !ui.text().includes('快照'), 'snapshot badge clears after live refresh', 40);
    check('snapshot: fresh state replaces the snapshot and clears the badge', byClass(ui.root(), 'dgp-row').length === 5 && !ui.text().includes('快照') && ui.text().includes('LGTM'));
    ui.unmount();
  }

  // Folder collapse state is remembered across page opens (localStorage).
  {
    const previousStorage = globalThis.localStorage;
    const store = new Map();
    globalThis.localStorage = {
      getItem(key) { return store.has(key) ? store.get(key) : null; },
      setItem(key, value) { store.set(key, String(value)); },
      removeItem(key) { store.delete(key); },
    };
    try {
      const server = createFakeServer();
      const ui = boot(server);
      await waitFor(() => ui.text().includes('widget: queue draft-token staging on main stream'), 'persist initial list', 40);
      click(findFolder(ui.root(), 'acme/widget'));
      await settle(16);
      check('folders: collapse state is persisted to localStorage', String(store.get('dsh-github-prs:collapsed-repos') || '').includes('acme/widget'), store.get('dsh-github-prs:collapsed-repos'));
      ui.unmount();

      const reopened = boot(server);
      await waitFor(() => byClass(reopened.root(), 'dgp-group-head').length === 3 && reopened.text().includes('Zephyr'), 'persisted reopen', 40);
      check('folders: collapsed folder is restored on the next open', byClass(reopened.root(), 'dgp-row').length === 2
        && findFolder(reopened.root(), 'acme/widget').props['aria-expanded'] === 'false');
      reopened.unmount();
    } finally {
      if (previousStorage === undefined) delete globalThis.localStorage;
      else globalThis.localStorage = previousStorage;
    }
  }

  console.log(`\n${checks} checks`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
