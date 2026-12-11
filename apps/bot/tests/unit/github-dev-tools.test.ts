import assert from 'node:assert/strict';
import test from 'node:test';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ActionStore } from '../../src/action-gate.js';
import { githubInstructions, systemPrompt } from '../../src/agent.js';
import { STEP_INPUT_CAP, estimateTokens, promptTokens } from '../../src/chat-budget.js';
import { githubTools } from '../../src/codegenius-github.js';
import { OWNER_REPO, optionalRepo, resetRepoMemory, resolveRepo } from '../../src/github-fields.js';
import { bundlesFor, confirmPending, githubChatPattern, githubDevTools, githubStillActive, performStaged, planGithubRoute, READ_TOOLS, rememberGithubTurn, toolsForBundles } from '../../src/github-dev-tools.js';
import type { GitHubOps } from '../../src/github-ops.js';
import { prReviewTools, type WatchStore } from '../../src/pr-review.js';

const number = '919876543210';

function mockOps(overrides: Partial<GitHubOps> = {}) {
  const calls: { method: string; args: unknown }[] = [];
  const ops = {} as GitHubOps;
  const defaults: Record<string, (args?: never) => unknown> = {
    getDefaultBranch: () => ({ branch: 'main' }),
    readFiles: () => ({ files: [] }),
    prMerge: () => ({ merged: true, branch_deleted: true, sha: 'abc' }),
  };
  for (const method of [
    'commitFiles', 'createBranch', 'deleteBranch', 'getDefaultBranch', 'listRepos', 'listCommits', 'listPrs', 'compare', 'getTree', 'readFiles',
    'prOpen', 'prGet', 'prEdit', 'prReview', 'prReplyComment', 'prThreads', 'prResolveThread', 'prMerge', 'prClose', 'prReopen',
    'issueCreate', 'issueGet', 'issueComment', 'issueLabels', 'issueAssign', 'issueClose', 'issueReopen', 'checks', 'releasesList',
    'releaseCreate', 'releaseDelete', 'tagDelete',
  ]) {
    const impl = (overrides[method as keyof GitHubOps] as ((args?: never) => unknown) | undefined) ?? defaults[method] ?? (() => ({ ok: true }));
    (ops as unknown as Record<string, (args?: unknown) => Promise<unknown>>)[method] = async (args?: unknown) => {
      calls.push({ method, args });
      return impl(args as never);
    };
  }
  return { ops, calls };
}

async function openTools(overrides: Partial<GitHubOps> = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'p1-dev-tools-'));
  const store = new ActionStore(join(dir, 'accounts.db'), randomBytes(32).toString('base64'));
  await store.init();
  const mocked = mockOps(overrides);
  const tools = githubDevTools(number, mocked.ops, store);
  return {
    ...mocked, tools, store,
    async close() { await store.close(); await rm(dir, { recursive: true, force: true }); },
  };
}

async function call(tool: { execute?: (input: any, context: any) => Promise<unknown> }, input: unknown) {
  if (!tool.execute) throw new Error('tool has no execute');
  return tool.execute(input, {});
}

test('plain-language GitHub requests match the chat gate', () => {
  for (const text of ['merge PR 3', 'resolve all threads on PR 1', 'create an issue for the login bug', "what's CI status on my branch", 'make a release v1.0', 'see my GitHub and suggest optimisations']) {
    assert.equal(githubChatPattern.test(text), true, text);
  }
  assert.equal(githubChatPattern.test('what is the weather today'), false);
  assert.match(githubInstructions, /github_list_repos/);
  assert.match(githubInstructions, /github_get_tree/);
  assert.match(githubInstructions, /github_read_files/);
  assert.match(githubInstructions, /github_list_prs/);
  assert.match(githubInstructions, /suggest optimisations/);
  assert.match(githubInstructions, /ask which repository/);
  assert.match(githubInstructions, /\/apply/);
  assert.match(githubInstructions, /does not apply a pending code fix/);
  assert.match(githubInstructions, /Never say you cannot access GitHub/);
  assert.match(githubInstructions, /kadamsahil2511\/p1/);
  assert.match(githubInstructions, /\/fix stages a preview/);
  assert.match(githubInstructions, /do not add a tech news update/);
});

test('a pull request status question uses GitHub tools and not news', () => {
  const catalog = {
    github_list_prs: { id: 'github_list_prs' },
    github_list_repos: { id: 'github_list_repos' },
    review_code: { id: 'review_code' },
    search_news: { id: 'search_news' },
    latest_news: { id: 'latest_news' },
  };
  for (const text of ['give me update on the issue fix PR', 'what is the status of my fix']) {
    const plan = planGithubRoute(text, { linked: true });
    assert.equal(plan.github, true, text);
    assert.deepEqual(plan.bundles, ['read'], text);
    const picked = toolsForBundles(plan.bundles, catalog);
    assert.equal('github_list_prs' in picked, true, text);
    assert.equal('search_news' in picked, false, text);
    assert.equal('latest_news' in picked, false, text);
    assert.equal(plan.reply, undefined, text);
  }
  assert.equal(planGithubRoute('any update?', { linked: true }).github, false);
  const history = rememberGithubTurn([], true);
  assert.equal(githubStillActive(history), true);
  const follow = planGithubRoute('any update?', { linked: true, recentGithub: true });
  assert.equal(follow.github, true);
  assert.deepEqual(follow.bundles, ['read']);
  const picked = toolsForBundles(follow.bundles, catalog);
  assert.equal('github_list_prs' in picked, true);
  assert.equal('search_news' in picked, false);
  const unlinked = planGithubRoute('give me update on the issue fix PR', { linked: false });
  assert.equal(unlinked.github, true);
  assert.equal(unlinked.linked, false);
  assert.match(unlinked.reply ?? '', /Link GitHub with \/github/);
});

test('read tools accept a missing repo and remember the last one', () => {
  resetRepoMemory();
  assert.equal(resolveRepo(undefined), OWNER_REPO);
  assert.equal(resolveRepo('octo/demo'), 'octo/demo');
  assert.equal(resolveRepo(''), 'octo/demo');
  resetRepoMemory();
  assert.equal(optionalRepo.safeParse(undefined).success, true);
});

function everyTool(devTools: ReturnType<typeof githubDevTools>) {
  const watches: WatchStore = {
    addWatch: async () => {},
    getWatch: async () => null,
    listWatches: async () => [],
    removeWatch: async () => false,
  };
  const fixes = { saveFix: async () => {}, takeFix: async () => null, cancelFix: async () => false };
  const keys = { primaryKey: 'primary', backupKey: '' };
  return {
    ...githubTools(number, 'token', keys, fixes),
    ...prReviewTools(number, 'token', keys, watches, async () => 'queued'),
    ...devTools,
  };
}

test('GitHub tools load by intent and the worst case stays under 6000 tokens', async () => {
  const session = await openTools();
  try {
    const all = everyTool(session.tools);
    const names = (tools: object) => Object.keys(tools).sort();
    const read = toolsForBundles(bundlesFor('see my GitHub and suggest optimisations'), all);
    assert.deepEqual(names(read), [...READ_TOOLS].sort());
    assert.equal('github_pr_merge' in read, false);
    assert.equal('github_issue_create' in read, false);
    assert.equal('github_release_create' in read, false);

    const merge = toolsForBundles(bundlesFor('merge PR 3 on octo/demo'), all);
    assert.equal('github_pr_merge' in merge, true);
    assert.equal('github_commit_files' in merge, true);
    assert.equal('github_issue_create' in merge, false);

    const issue = toolsForBundles(bundlesFor('create an issue for the login bug'), all);
    assert.equal('github_issue_create' in issue, true);
    assert.equal('github_pr_merge' in issue, false);
    assert.equal('github_tag_delete' in issue, false);

    const release = toolsForBundles(bundlesFor('make a release v1.0'), all);
    assert.equal('github_release_create' in release, true);
    assert.equal('github_tag_delete' in release, true);
    assert.equal('github_issue_close' in release, false);

    const mixed = toolsForBundles(bundlesFor('close issue 4 and delete tag v1'), all);
    assert.equal('github_pr_close' in mixed, true);
    assert.equal('github_issue_close' in mixed, true);
    assert.equal('github_tag_delete' in mixed, true);
    assert.deepEqual(names(mixed), names(all));

    for (const text of ['yes', 'y', 'confirm', '/confirm-action abc123']) {
      assert.equal(githubChatPattern.test(text), false, text);
      assert.deepEqual(bundlesFor(text), ['read']);
    }

    const prompt = systemPrompt(true);
    const statusTools = toolsForBundles(bundlesFor('give me update on the issue fix PR'), all);
    assert.deepEqual(bundlesFor('give me update on the issue fix PR'), ['read']);
    const statusEstimate = promptTokens(prompt, statusTools, 800) + estimateTokens('give me update on the issue fix PR');
    assert.ok(statusEstimate <= STEP_INPUT_CAP, `status estimate ${statusEstimate}`);
    const normal = promptTokens(prompt, read, 800);
    assert.ok(normal <= statusEstimate, `default ${normal} status ${statusEstimate}`);
  } finally { await session.close(); }
});

test('dev tools cover every operation and hide the token from the schema and the result', async () => {
  const session = await openTools({
    listRepos: async () => ({ repos: [], token: 'ghp_abcdefghijklmnopqrstuvwxyz0123' }) as never,
  });
  try {
    const names = Object.keys(session.tools).sort();
    assert.deepEqual(names, [
      'github_checks', 'github_commit_files', 'github_compare', 'github_create_branch', 'github_delete_branch', 'github_get_default_branch',
      'github_get_tree', 'github_issue_assign', 'github_issue_close', 'github_issue_comment', 'github_issue_create', 'github_issue_get',
      'github_issue_labels', 'github_issue_reopen', 'github_list_commits', 'github_list_prs', 'github_list_repos', 'github_pr_close', 'github_pr_edit',
      'github_pr_get', 'github_pr_merge', 'github_pr_open', 'github_pr_reopen', 'github_pr_reply_comment', 'github_pr_resolve_thread',
      'github_pr_review', 'github_pr_threads', 'github_read_files', 'github_release_create', 'github_release_delete', 'github_releases_list',
      'github_tag_delete',
    ]);
    for (const name of names) {
      const tool = session.tools[name as keyof typeof session.tools];
      assert.equal(tool.description.length > 20, true);
      assert.ok(Math.ceil(tool.description.length / 4) <= 60, name);
      const shape = (tool.inputSchema as { shape?: Record<string, unknown> } | undefined)?.shape;
      if (shape) assert.equal('token' in shape, false, name);
    }
    assert.match(session.tools.github_pr_merge.description, /merge PR 3/i);
    assert.match(session.tools.github_pr_resolve_thread.description, /resolve all threads/i);
    assert.match(session.tools.github_issue_create.description, /create an issue/i);
    assert.match(session.tools.github_checks.description, /CI status/i);
    assert.match(session.tools.github_release_create.description, /release/i);
    const listed = await call(session.tools.github_list_repos, {}) as { token?: string; repos: unknown[] };
    assert.deepEqual(listed.repos, []);
    assert.equal(listed.token, undefined);
    assert.equal(JSON.stringify(session.calls).includes('ghp_'), false);
  } finally { await session.close(); }
});

test('ungated tools map arguments onto GitHubOps and do not send a token', async () => {
  const cases: { tool: string; input: Record<string, unknown>; method: string; args: unknown }[] = [
    { tool: 'github_create_branch', input: { repo: 'octo/demo', name: 'feature', from_ref: 'main' }, method: 'createBranch', args: { repo: 'octo/demo', name: 'feature', from_ref: 'main' } },
    { tool: 'github_get_default_branch', input: { repo: 'octo/demo' }, method: 'getDefaultBranch', args: { repo: 'octo/demo' } },
    { tool: 'github_list_repos', input: {}, method: 'listRepos', args: undefined },
    { tool: 'github_list_prs', input: { repo: 'octo/demo', state: 'open' }, method: 'listPrs', args: { repo: 'octo/demo', state: 'open' } },
    { tool: 'github_list_commits', input: { repo: 'octo/demo', limit: 5 }, method: 'listCommits', args: { repo: 'octo/demo', limit: 5 } },
    { tool: 'github_compare', input: { repo: 'octo/demo', base: 'main', head: 'feature' }, method: 'compare', args: { repo: 'octo/demo', base: 'main', head: 'feature' } },
    { tool: 'github_get_tree', input: { repo: 'octo/demo' }, method: 'getTree', args: { repo: 'octo/demo' } },
    { tool: 'github_read_files', input: { repo: 'octo/demo', paths: ['a.txt'], ref: 'main' }, method: 'readFiles', args: { repo: 'octo/demo', paths: ['a.txt'], ref: 'main' } },
    { tool: 'github_pr_open', input: { repo: 'octo/demo', head: 'feature', base: 'main', title: 'T', body: 'B' }, method: 'prOpen', args: { repo: 'octo/demo', head: 'feature', base: 'main', title: 'T', body: 'B' } },
    { tool: 'github_pr_get', input: { repo: 'octo/demo', number: 3 }, method: 'prGet', args: { repo: 'octo/demo', number: 3 } },
    { tool: 'github_pr_edit', input: { repo: 'octo/demo', number: 3, title: 'Renamed' }, method: 'prEdit', args: { repo: 'octo/demo', number: 3, title: 'Renamed' } },
    { tool: 'github_pr_review', input: { repo: 'octo/demo', number: 3, event: 'COMMENT', body: 'note' }, method: 'prReview', args: { repo: 'octo/demo', number: 3, event: 'COMMENT', body: 'note' } },
    { tool: 'github_pr_reply_comment', input: { repo: 'octo/demo', number: 3, comment_id: 9, body: 'done' }, method: 'prReplyComment', args: { repo: 'octo/demo', number: 3, comment_id: 9, body: 'done' } },
    { tool: 'github_pr_threads', input: { repo: 'octo/demo', number: 1 }, method: 'prThreads', args: { repo: 'octo/demo', number: 1 } },
    { tool: 'github_pr_resolve_thread', input: { thread_id: 'thr_1', resolve: true }, method: 'prResolveThread', args: { thread_id: 'thr_1', resolve: true } },
    { tool: 'github_pr_reopen', input: { repo: 'octo/demo', number: 3 }, method: 'prReopen', args: { repo: 'octo/demo', number: 3 } },
    { tool: 'github_issue_create', input: { repo: 'octo/demo', title: 'Bug', body: 'steps', labels: ['bug'] }, method: 'issueCreate', args: { repo: 'octo/demo', title: 'Bug', body: 'steps', labels: ['bug'] } },
    { tool: 'github_issue_get', input: { repo: 'octo/demo', number: 4 }, method: 'issueGet', args: { repo: 'octo/demo', number: 4 } },
    { tool: 'github_issue_comment', input: { repo: 'octo/demo', number: 4, body: 'note' }, method: 'issueComment', args: { repo: 'octo/demo', number: 4, body: 'note' } },
    { tool: 'github_issue_labels', input: { repo: 'octo/demo', number: 4, add: ['bug'], remove: ['wip'] }, method: 'issueLabels', args: { repo: 'octo/demo', number: 4, add: ['bug'], remove: ['wip'] } },
    { tool: 'github_issue_assign', input: { repo: 'octo/demo', number: 4, assignees: ['octo'] }, method: 'issueAssign', args: { repo: 'octo/demo', number: 4, assignees: ['octo'] } },
    { tool: 'github_issue_reopen', input: { repo: 'octo/demo', number: 4 }, method: 'issueReopen', args: { repo: 'octo/demo', number: 4 } },
    { tool: 'github_checks', input: { repo: 'octo/demo', ref: 'feature' }, method: 'checks', args: { repo: 'octo/demo', ref: 'feature' } },
    { tool: 'github_releases_list', input: { repo: 'octo/demo' }, method: 'releasesList', args: { repo: 'octo/demo' } },
  ];
  const session = await openTools();
  try {
    for (const item of cases) {
      session.calls.length = 0;
      await call(session.tools[item.tool as keyof typeof session.tools], item.input);
      assert.deepEqual(session.calls, [{ method: item.method, args: item.args }], item.tool);
      assert.equal(JSON.stringify(session.calls).includes('token'), false, item.tool);
    }
    session.calls.length = 0;
    await call(session.tools.github_pr_review, { repo: 'octo/demo', number: 3, event: 'REQUEST_CHANGES', body: 'fix the null check' });
    assert.equal(session.calls[0]?.method, 'prReview');
    assert.equal((session.calls[0]?.args as { event: string }).event, 'REQUEST_CHANGES');
  } finally { await session.close(); }
});

test('gated tools stage a confirmation and cannot run the operation themselves', async () => {
  const session = await openTools({
    readFiles: async () => ({ files: [{ path: 'README.md', content: 'a\nb\n' }, { path: 'gone.txt', content: 'a\nb\n' }] }),
  });
  try {
    const gated: { tool: string; input: Record<string, unknown>; method: string; summary: RegExp }[] = [
      { tool: 'github_pr_merge', input: { repo: 'octo/demo', number: 3, method: 'squash' }, method: 'prMerge', summary: /About to merge PR #3 on octo\/demo using squash\. Reply yes to confirm or no to cancel\./ },
      { tool: 'github_pr_close', input: { repo: 'octo/demo', number: 8 }, method: 'prClose', summary: /About to close PR #8 on octo\/demo\./ },
      { tool: 'github_delete_branch', input: { repo: 'octo/demo', name: 'feature/x' }, method: 'deleteBranch', summary: /About to delete branch feature\/x on octo\/demo\./ },
      { tool: 'github_release_create', input: { repo: 'octo/demo', tag: 'v1.0', name: 'Version 1', body: 'notes' }, method: 'releaseCreate', summary: /About to create release v1\.0 named "Version 1" on octo\/demo\./ },
      { tool: 'github_release_delete', input: { repo: 'octo/demo', id: 15 }, method: 'releaseDelete', summary: /About to delete release 15 on octo\/demo\./ },
      { tool: 'github_tag_delete', input: { repo: 'octo/demo', tag: 'v1.0' }, method: 'tagDelete', summary: /About to delete tag v1\.0 on octo\/demo\./ },
      { tool: 'github_pr_review', input: { repo: 'octo/demo', number: 3, event: 'APPROVE', body: 'ship it' }, method: 'prReview', summary: /About to approve PR #3 on octo\/demo\./ },
      { tool: 'github_issue_close', input: { repo: 'octo/demo', number: 4 }, method: 'issueClose', summary: /About to close issue #4 on octo\/demo\./ },
    ];
    for (const item of gated) {
      session.calls.length = 0;
      const result = await call(session.tools[item.tool as keyof typeof session.tools], item.input) as { message: string };
      assert.match(result.message, item.summary);
      assert.equal(session.calls.some(callItem => callItem.method === item.method), false, item.tool);
    }
    session.calls.length = 0;
    const feature = await call(session.tools.github_commit_files, { repo: 'octo/demo', branch: 'feature', message: 'wip', files: [{ path: 'a.txt', content: 'hi\n' }] }) as { sha?: string };
    assert.deepEqual(session.calls.map(item => item.method), ['getDefaultBranch', 'commitFiles']);
    assert.deepEqual(session.calls[1]?.args, { repo: 'octo/demo', branch: 'feature', message: 'wip', files: [{ path: 'a.txt', content: 'hi\n' }] });
    assert.equal((feature as { token?: string }).token, undefined);

    session.calls.length = 0;
    const staged = await call(session.tools.github_commit_files, {
      repo: 'octo/demo', branch: 'main', message: 'fix readme',
      files: [{ path: 'README.md', content: 'a\nc\n' }, { path: 'gone.txt', content: null }],
    }) as { message: string };
    assert.match(staged.message, /This replaces your previous pending action\. About to commit 2 files to main on octo\/demo: README\.md \(\+1\/-1\), gone\.txt \(\+0\/-2\)\. Reply yes to confirm or no to cancel\./);
    assert.deepEqual(session.calls.map(item => item.method), ['getDefaultBranch', 'readFiles']);
    const pending = await session.store.load(number);
    assert.equal(pending.state, 'ready');
    if (pending.state === 'ready') {
      assert.equal(pending.action.args.allow_default, true);
      assert.deepEqual(pending.action.args.files, [{ path: 'README.md', content: 'a\nc\n' }, { path: 'gone.txt', content: null }]);
    }

    const before = session.calls.filter(item => item.method === 'prMerge').length;
    const merge = await call(session.tools.github_pr_merge, { repo: 'octo/demo', number: 3, method: 'squash' }) as { message: string };
    assert.match(merge.message, /replaces your previous pending action/);
    assert.match(merge.message, /About to merge PR #3 on octo\/demo using squash/);
    assert.equal(session.calls.filter(item => item.method === 'prMerge').length, before);
    const denied = await confirmPending(number, 'no', session.store, session.ops);
    assert.equal(denied.handled && denied.text, 'Cancelled. Nothing was changed.');
    assert.equal(session.calls.filter(item => item.method === 'prMerge').length, before);

    await call(session.tools.github_pr_merge, { repo: 'octo/demo', number: 3, method: 'squash' });
    const done = await confirmPending(number, 'yes', session.store, session.ops);
    assert.equal(done.handled && done.text, 'Merged PR #3 (squash). Branch deleted.');
    assert.equal(session.calls.filter(item => item.method === 'prMerge').length, before + 1);
    assert.deepEqual(session.calls.filter(item => item.method === 'prMerge').at(-1)?.args, { repo: 'octo/demo', number: 3, method: 'squash' });
  } finally { await session.close(); }
});

test('confirmed results name what changed and a missing GitHub link does not run it', async () => {
  const session = await openTools();
  try {
    const action = { id: 'abc123', kind: 'pr_merge', summary: 'merge PR #3 on octo/demo using squash', args: { repo: 'octo/demo', number: 3, method: 'squash' }, expires: Date.now() + 60_000 };
    assert.equal(await performStaged(session.ops, action), 'Merged PR #3 (squash). Branch deleted.');
    await session.store.put(number, { ...action, kind: 'issue_close', args: { repo: 'octo/demo', number: 4 }, summary: 'close issue #4 on octo/demo' });
    const unlinked = await confirmPending(number, 'yes', session.store, null);
    assert.match(unlinked.handled ? unlinked.text : '', /not linked/);
    assert.equal(session.calls.some(item => item.method === 'issueClose'), false);
    const kept = await session.store.load(number);
    assert.equal(kept.state, 'ready');
  } finally { await session.close(); }
});
