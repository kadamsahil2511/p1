import assert from 'node:assert/strict';
import test from 'node:test';
import { createGitHubOps, ghOps, type GitHubOps, type OpsCaller } from '../../src/github-ops.js';

const ops: [keyof GitHubOps, string, Record<string, unknown> | undefined][] = [
  ['commitFiles', 'commit_files', { repo: 'octo/demo', branch: 'feature', message: 'wip', files: [{ path: 'a.txt', content: 'hi' }] }],
  ['createBranch', 'create_branch', { repo: 'octo/demo', name: 'feature', from_ref: 'main' }],
  ['deleteBranch', 'delete_branch', { repo: 'octo/demo', name: 'feature' }],
  ['getDefaultBranch', 'get_default_branch', { repo: 'octo/demo' }],
  ['listRepos', 'list_repos', undefined],
  ['listCommits', 'list_commits', { repo: 'octo/demo', ref: 'main', limit: 5 }],
  ['listPrs', 'list_prs', { repo: 'octo/demo', state: 'open' }],
  ['compare', 'compare', { repo: 'octo/demo', base: 'main', head: 'feature' }],
  ['getTree', 'get_tree', { repo: 'octo/demo', ref: 'main' }],
  ['readFiles', 'read_files', { repo: 'octo/demo', paths: ['a.txt'], ref: 'main' }],
  ['prOpen', 'pr_open', { repo: 'octo/demo', head: 'feature', base: 'main', title: 'T', body: 'B' }],
  ['prGet', 'pr_get', { repo: 'octo/demo', number: 3 }],
  ['prEdit', 'pr_edit', { repo: 'octo/demo', number: 3, title: 'T' }],
  ['prReview', 'pr_review', { repo: 'octo/demo', number: 3, event: 'COMMENT', body: 'looks fine' }],
  ['prReplyComment', 'pr_reply_comment', { repo: 'octo/demo', number: 3, comment_id: 9, body: 'done' }],
  ['prThreads', 'pr_threads', { repo: 'octo/demo', number: 1 }],
  ['prResolveThread', 'pr_resolve_thread', { thread_id: 'thr_1', resolve: true }],
  ['prMerge', 'pr_merge', { repo: 'octo/demo', number: 3, method: 'squash' }],
  ['prClose', 'pr_close', { repo: 'octo/demo', number: 3 }],
  ['prReopen', 'pr_reopen', { repo: 'octo/demo', number: 3 }],
  ['issueCreate', 'issue_create', { repo: 'octo/demo', title: 'Bug', body: 'steps' }],
  ['issueGet', 'issue_get', { repo: 'octo/demo', number: 4 }],
  ['issueComment', 'issue_comment', { repo: 'octo/demo', number: 4, body: 'note' }],
  ['issueLabels', 'issue_labels', { repo: 'octo/demo', number: 4, add: ['bug'] }],
  ['issueAssign', 'issue_assign', { repo: 'octo/demo', number: 4, assignees: ['octo'] }],
  ['issueClose', 'issue_close', { repo: 'octo/demo', number: 4 }],
  ['issueReopen', 'issue_reopen', { repo: 'octo/demo', number: 4 }],
  ['checks', 'checks', { repo: 'octo/demo', ref: 'feature' }],
  ['releasesList', 'releases_list', { repo: 'octo/demo' }],
  ['releaseCreate', 'release_create', { repo: 'octo/demo', tag: 'v1.0', name: '1.0', body: 'notes' }],
  ['releaseDelete', 'release_delete', { repo: 'octo/demo', id: 15 }],
  ['tagDelete', 'tag_delete', { repo: 'octo/demo', tag: 'v1.0' }],
];

test('GitHubOps methods post one operation each with the user token kept out of the path', async () => {
  const seen: { op: string; token: string; args: Record<string, unknown> | undefined }[] = [];
  const client = createGitHubOps('user-token', (async (op, token, args) => {
    seen.push({ op, token, args });
    return { ok: true };
  }) as OpsCaller);
  for (const [method, op, args] of ops) {
    if (args) await (client[method] as (value: Record<string, unknown>) => Promise<unknown>)(args);
    else await (client[method] as () => Promise<unknown>)();
    const last = seen.at(-1);
    assert.equal(last?.op, op);
    assert.equal(last?.token, 'user-token');
    assert.deepEqual(last?.args, args ?? {});
  }
  assert.equal(seen.length, ops.length);
});

test('ghOps calls the internal API with the bearer token and the user token in the body', async () => {
  const previousUrl = process.env.P1_API_URL;
  const previousToken = process.env.P1_API_TOKEN;
  process.env.P1_API_URL = 'http://127.0.0.1:8765/';
  process.env.P1_API_TOKEN = 'api-secret-token';
  const secret = 'github_pat_SHOULD_NOT_LEAK_0123456789ab';
  try {
    let seen: { url: string; headers: Record<string, string>; body: unknown } | null = null;
    const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
      seen = { url: String(url), headers: init?.headers as Record<string, string>, body: JSON.parse(String(init?.body)) };
      return new Response(JSON.stringify({ commits: [{ sha: 'abc', message: 'wip' }] }), { status: 200 });
    }) as typeof fetch;
    const result = await ghOps<{ commits: { sha: string }[] }>('list_commits', 'ghp_user_token_value', { repo: 'octo/demo', limit: 2, token: 'ignored' }, fetchImpl);
    assert.equal(seen!.url, 'http://127.0.0.1:8765/github/ops/list_commits');
    assert.equal(seen!.headers.Authorization, 'Bearer api-secret-token');
    assert.deepEqual(seen!.body, { token: 'ghp_user_token_value', repo: 'octo/demo', limit: 2 });
    assert.equal(result.commits[0].sha, 'abc');

    const failed = (async () => new Response(JSON.stringify({ detail: `refused ${secret}` }), { status: 403 })) as typeof fetch;
    await assert.rejects(ghOps('pr_merge', 'ghp_user_token_value', { repo: 'octo/demo' }, failed), (error: Error) => {
      assert.match(error.message, /\[redacted\]/);
      assert.doesNotMatch(error.message, /github_pat_/);
      return true;
    });

    const down = (async () => { throw new Error(`connect ${secret}`); }) as typeof fetch;
    await assert.rejects(ghOps('checks', 'ghp_user_token_value', { repo: 'octo/demo', ref: 'main' }, down), /P1 API unavailable/);
  } finally {
    if (previousUrl === undefined) delete process.env.P1_API_URL;
    else process.env.P1_API_URL = previousUrl;
    if (previousToken === undefined) delete process.env.P1_API_TOKEN;
    else process.env.P1_API_TOKEN = previousToken;
  }
});
