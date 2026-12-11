import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { describeGatedAction, handleConfirmation, isGated, lineDelta, stageAction, type ActionStore, type StagedAction } from './action-gate.js';
import {
  defaultBranchOf, type CommitFilesArgs, type FileChange, type GitHubOps, type IssueCloseArgs, type PrCloseArgs,
  type PrMergeArgs, type PrReviewArgs, type ReleaseCreateArgs, type ReleaseDeleteArgs, type TagDeleteArgs,
} from './github-ops.js';
import { redactSecrets } from './logic.js';

export const githubChatPattern = /github|repo|pull request|\bprs?\b|watch|\bissues?\b|\breleases?\b|\bbranch|\bci\b|\bchecks?\b|\bcommits?\b|\bmerge|\btags?\b|\bthreads?\b|\bapprove|\boptimis|\boptimiz/i;

const repo = z.string().describe('owner/name');

function defined<T extends Record<string, unknown>>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as T;
}

function stripToken(value: unknown): unknown {
  if (!value || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(stripToken);
  const copy: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (key === 'token') continue;
    copy[key] = stripToken(item);
  }
  return copy;
}

async function guard(work: () => Promise<unknown>): Promise<unknown> {
  try { return stripToken(await work()); }
  catch (error) {
    const detail = redactSecrets(error instanceof Error ? error.message : 'request failed').replace(/\s+/g, ' ').trim().slice(0, 300);
    return { message: `GitHub: ${detail}` };
  }
}

async function countFiles(ops: GitHubOps, repoName: string, ref: string, files: FileChange[]) {
  const existing = new Map<string, string | null>();
  let known = false;
  try {
    const read = await ops.readFiles({ repo: repoName, paths: files.map(file => file.path), ref });
    known = true;
    for (const file of read.files ?? []) existing.set(file.path, file.content);
  } catch { known = false; }
  return files.map(file => {
    const before = known && existing.has(file.path) ? existing.get(file.path) ?? null : null;
    return { path: file.path, ...lineDelta(before, file.content) };
  });
}

export async function performStaged(ops: GitHubOps, action: StagedAction): Promise<string> {
  switch (action.kind) {
    case 'pr_merge': {
      const args = action.args as PrMergeArgs;
      const result = await ops.prMerge(args);
      const deleted = result.branch_deleted || result.deleted ? ' Branch deleted.' : '';
      return `Merged PR #${args.number} (${args.method}).${deleted}`;
    }
    case 'pr_close': {
      const args = action.args as PrCloseArgs;
      await ops.prClose(args);
      return `Closed PR #${args.number} on ${args.repo}.`;
    }
    case 'delete_branch': {
      const args = action.args as { repo: string; name: string };
      await ops.deleteBranch(args);
      return `Deleted branch ${args.name} on ${args.repo}.`;
    }
    case 'release_create': {
      const args = action.args as ReleaseCreateArgs;
      await ops.releaseCreate(args);
      return `Created release ${args.tag} on ${args.repo}.`;
    }
    case 'release_delete': {
      const args = action.args as ReleaseDeleteArgs;
      await ops.releaseDelete(args);
      return `Deleted release ${args.id} on ${args.repo}.`;
    }
    case 'tag_delete': {
      const args = action.args as TagDeleteArgs;
      await ops.tagDelete(args);
      return `Deleted tag ${args.tag} on ${args.repo}.`;
    }
    case 'pr_review': {
      const args = action.args as PrReviewArgs;
      await ops.prReview(args);
      return `Approved PR #${args.number} on ${args.repo}.`;
    }
    case 'commit_files': {
      const args = action.args as CommitFilesArgs;
      await ops.commitFiles(args);
      const count = args.files.length;
      return `Committed ${count} ${count === 1 ? 'file' : 'files'} to ${args.branch} on ${args.repo}.`;
    }
    case 'issue_close': {
      const args = action.args as IssueCloseArgs;
      await ops.issueClose(args);
      return `Closed issue #${args.number} on ${args.repo}.`;
    }
    default:
      throw new Error(`Action ${action.kind} cannot be confirmed`);
  }
}

export function confirmPending(number: string, text: string, store: ActionStore, ops: GitHubOps | null, now = Date.now()) {
  return handleConfirmation(number, text, store, async action => {
    if (!ops) throw new Error('GitHub is not linked. Send /github and try the action again.');
    return performStaged(ops, action);
  }, now);
}

export function githubDevTools(number: string, ops: GitHubOps, store: ActionStore) {
  const stage = (kind: string, summaryArgs: Record<string, unknown>, apiArgs: Record<string, unknown> = summaryArgs) =>
    stageAction(number, { kind, summary: describeGatedAction(kind, summaryArgs), args: defined(apiArgs) }, store).then(message => ({ message }));

  return {
    github_commit_files: createTool({
      id: 'github_commit_files',
      description: 'Commit file changes on a branch. Each file needs its path and the full new content, or null to delete that file. Use when the user asks to change, add, or delete files. A commit on the default branch is held until the user replies yes.',
      inputSchema: z.object({
        repo, branch: z.string().describe('branch that receives the commit'), message: z.string(),
        files: z.array(z.object({ path: z.string(), content: z.string().nullable().describe('full new text, or null to delete the file') })).min(1),
        base_branch: z.string().optional().describe('ref to start from when the branch does not exist yet'),
      }),
      execute: (input: { repo: string; branch: string; message: string; files: FileChange[]; base_branch?: string }) => guard(async () => {
        const found = defaultBranchOf(await ops.getDefaultBranch({ repo: input.repo }));
        if (!found) return { message: 'Could not check the default branch, so nothing was committed.' };
        const files = input.files.map(file => ({ path: file.path, content: file.content }));
        const shared = { repo: input.repo, branch: input.branch, message: input.message, files, base_branch: input.base_branch };
        if (!isGated('commit_files', { branch: input.branch }, found)) return ops.commitFiles(defined(shared));
        const counted = await countFiles(ops, input.repo, input.branch, files);
        return stage('commit_files', { repo: input.repo, branch: input.branch, files: counted }, defined({ ...shared, allow_default: true }));
      }),
    }),
    github_create_branch: createTool({
      id: 'github_create_branch',
      description: 'Create a branch. from_ref is the starting commit or branch; omit it to start from the default branch. Use when the user asks to create or start a branch.',
      inputSchema: z.object({ repo, name: z.string(), from_ref: z.string().optional() }),
      execute: (input: { repo: string; name: string; from_ref?: string }) => guard(() => ops.createBranch(defined(input))),
    }),
    github_delete_branch: createTool({
      id: 'github_delete_branch',
      description: 'Delete a branch. Nothing is deleted until the user replies yes. Use when the user asks to delete a branch.',
      inputSchema: z.object({ repo, name: z.string().describe('branch name to delete') }),
      execute: (input: { repo: string; name: string }) => guard(() => stage('delete_branch', input)),
    }),
    github_get_default_branch: createTool({
      id: 'github_get_default_branch',
      description: 'Return the default branch of a repository, usually main or master.',
      inputSchema: z.object({ repo }),
      execute: (input: { repo: string }) => guard(() => ops.getDefaultBranch(input)),
    }),
    github_list_repos: createTool({
      id: 'github_list_repos',
      description: 'List repositories the linked GitHub account can access. Call this first when the user says "see my GitHub", asks which repositories they have, or wants optimisations without naming a repository.',
      inputSchema: z.object({}),
      execute: () => guard(() => ops.listRepos()),
    }),
    github_list_prs: createTool({
      id: 'github_list_prs',
      description: 'List pull requests in a repository. state is open, closed, or all, and defaults to open. Use this when the user asks to see pull requests or what is open. You can list pull requests; do not claim this tool is missing.',
      inputSchema: z.object({ repo, state: z.enum(['open', 'closed', 'all']).optional().describe('open, closed, or all') }),
      execute: (input: { repo: string; state?: 'open' | 'closed' | 'all' }) => guard(() => ops.listPrs(defined(input))),
    }),
    github_list_commits: createTool({
      id: 'github_list_commits',
      description: 'List recent commits on a branch, tag, or commit. Use when the user asks what changed lately or wants the latest commits.',
      inputSchema: z.object({ repo, ref: z.string().optional(), limit: z.number().int().optional() }),
      execute: (input: { repo: string; ref?: string; limit?: number }) => guard(() => ops.listCommits(defined(input))),
    }),
    github_compare: createTool({
      id: 'github_compare',
      description: 'Compare two branches, tags, or commits and return the commits and files between base and head.',
      inputSchema: z.object({ repo, base: z.string(), head: z.string() }),
      execute: (input: { repo: string; base: string; head: string }) => guard(() => ops.compare(input)),
    }),
    github_get_tree: createTool({
      id: 'github_get_tree',
      description: 'Browse the files and directories in a repository at a branch, tag, or commit. Use this after choosing a repository so you can pick the key files to read.',
      inputSchema: z.object({ repo, ref: z.string().optional() }),
      execute: (input: { repo: string; ref?: string }) => guard(() => ops.getTree(defined(input))),
    }),
    github_read_files: createTool({
      id: 'github_read_files',
      description: 'Read the text of one or more files at a branch, tag, or commit. Use this to inspect code and suggest optimisations. You can read files; do not claim this tool is missing.',
      inputSchema: z.object({ repo, paths: z.array(z.string()).min(1), ref: z.string().optional() }),
      execute: (input: { repo: string; paths: string[]; ref?: string }) => guard(() => ops.readFiles(defined(input))),
    }),
    github_pr_open: createTool({
      id: 'github_pr_open',
      description: 'Open a pull request from head into base with a title and body.',
      inputSchema: z.object({ repo, head: z.string(), base: z.string(), title: z.string(), body: z.string() }),
      execute: (input: { repo: string; head: string; base: string; title: string; body: string }) => guard(() => ops.prOpen(input)),
    }),
    github_pr_get: createTool({
      id: 'github_pr_get',
      description: 'Get one pull request by its number, including title, state, and URL. To see which pull requests exist, use github_list_prs first.',
      inputSchema: z.object({ repo, number: z.number().int() }),
      execute: (input: { repo: string; number: number }) => guard(() => ops.prGet(input)),
    }),
    github_pr_edit: createTool({
      id: 'github_pr_edit',
      description: 'Edit a pull request title, body, or base branch.',
      inputSchema: z.object({ repo, number: z.number().int(), title: z.string().optional(), body: z.string().optional(), base: z.string().optional() }),
      execute: (input: { repo: string; number: number; title?: string; body?: string; base?: string }) => guard(() => ops.prEdit(defined(input))),
    }),
    github_pr_review: createTool({
      id: 'github_pr_review',
      description: 'Submit a pull request review. event is APPROVE, REQUEST_CHANGES, or COMMENT. APPROVE is held until the user replies yes. REQUEST_CHANGES and COMMENT are posted immediately.',
      inputSchema: z.object({
        repo, number: z.number().int(), event: z.enum(['APPROVE', 'REQUEST_CHANGES', 'COMMENT']), body: z.string(),
        comments: z.array(z.object({ path: z.string(), body: z.string(), line: z.number().int().optional(), side: z.string().optional() })).optional(),
      }),
      execute: (input: { repo: string; number: number; event: 'APPROVE' | 'REQUEST_CHANGES' | 'COMMENT'; body: string; comments?: { path: string; body: string; line?: number; side?: string }[] }) => guard(() => {
        const args = defined(input);
        if (!isGated('pr_review', args)) return ops.prReview(args as PrReviewArgs);
        return stage('pr_review', args);
      }),
    }),
    github_pr_reply_comment: createTool({
      id: 'github_pr_reply_comment',
      description: 'Reply to an existing review comment on a pull request.',
      inputSchema: z.object({ repo, number: z.number().int(), comment_id: z.number().int(), body: z.string() }),
      execute: (input: { repo: string; number: number; comment_id: number; body: string }) => guard(() => ops.prReplyComment(input)),
    }),
    github_pr_threads: createTool({
      id: 'github_pr_threads',
      description: 'List review threads on a pull request and whether each one is resolved. Call this first when the user asks to resolve all threads on a PR.',
      inputSchema: z.object({ repo, number: z.number().int() }),
      execute: (input: { repo: string; number: number }) => guard(() => ops.prThreads(input)),
    }),
    github_pr_resolve_thread: createTool({
      id: 'github_pr_resolve_thread',
      description: 'Resolve or unresolve one review thread. To resolve all threads on a pull request, list the threads and call this for each unresolved thread.',
      inputSchema: z.object({ thread_id: z.string(), resolve: z.boolean().describe('true resolves the thread, false reopens it') }),
      execute: (input: { thread_id: string; resolve: boolean }) => guard(() => ops.prResolveThread(input)),
    }),
    github_pr_merge: createTool({
      id: 'github_pr_merge',
      description: 'Merge a pull request. method is merge, squash, or rebase. Use this when the user says "merge PR 3" or asks to squash-merge. The merge waits until the user replies yes.',
      inputSchema: z.object({ repo, number: z.number().int(), method: z.enum(['merge', 'squash', 'rebase']), sha: z.string().optional() }),
      execute: (input: { repo: string; number: number; method: 'merge' | 'squash' | 'rebase'; sha?: string }) => guard(() => stage('pr_merge', defined(input))),
    }),
    github_pr_close: createTool({
      id: 'github_pr_close',
      description: 'Close a pull request without merging it. Nothing is closed until the user replies yes.',
      inputSchema: z.object({ repo, number: z.number().int() }),
      execute: (input: { repo: string; number: number }) => guard(() => stage('pr_close', input)),
    }),
    github_pr_reopen: createTool({
      id: 'github_pr_reopen',
      description: 'Reopen a closed pull request.',
      inputSchema: z.object({ repo, number: z.number().int() }),
      execute: (input: { repo: string; number: number }) => guard(() => ops.prReopen(input)),
    }),
    github_issue_create: createTool({
      id: 'github_issue_create',
      description: 'Create a GitHub issue. Use when the user says "create an issue" and include the repository, title, and body. Labels and assignees are optional.',
      inputSchema: z.object({
        repo, title: z.string(), body: z.string(),
        labels: z.array(z.string()).optional(), assignees: z.array(z.string()).optional(),
      }),
      execute: (input: { repo: string; title: string; body: string; labels?: string[]; assignees?: string[] }) => guard(() => ops.issueCreate(defined(input))),
    }),
    github_issue_get: createTool({
      id: 'github_issue_get',
      description: 'Get one issue by its number.',
      inputSchema: z.object({ repo, number: z.number().int() }),
      execute: (input: { repo: string; number: number }) => guard(() => ops.issueGet(input)),
    }),
    github_issue_comment: createTool({
      id: 'github_issue_comment',
      description: 'Add a comment on an issue.',
      inputSchema: z.object({ repo, number: z.number().int(), body: z.string() }),
      execute: (input: { repo: string; number: number; body: string }) => guard(() => ops.issueComment(input)),
    }),
    github_issue_labels: createTool({
      id: 'github_issue_labels',
      description: 'Add or remove labels on an issue.',
      inputSchema: z.object({ repo, number: z.number().int(), add: z.array(z.string()).optional(), remove: z.array(z.string()).optional() }),
      execute: (input: { repo: string; number: number; add?: string[]; remove?: string[] }) => guard(() => ops.issueLabels(defined(input))),
    }),
    github_issue_assign: createTool({
      id: 'github_issue_assign',
      description: 'Set the assignees on an issue.',
      inputSchema: z.object({ repo, number: z.number().int(), assignees: z.array(z.string()) }),
      execute: (input: { repo: string; number: number; assignees: string[] }) => guard(() => ops.issueAssign(input)),
    }),
    github_issue_close: createTool({
      id: 'github_issue_close',
      description: 'Close an issue. The issue stays open until the user replies yes.',
      inputSchema: z.object({ repo, number: z.number().int() }),
      execute: (input: { repo: string; number: number }) => guard(() => stage('issue_close', input)),
    }),
    github_issue_reopen: createTool({
      id: 'github_issue_reopen',
      description: 'Reopen a closed issue.',
      inputSchema: z.object({ repo, number: z.number().int() }),
      execute: (input: { repo: string; number: number }) => guard(() => ops.issueReopen(input)),
    }),
    github_checks: createTool({
      id: 'github_checks',
      description: 'Show CI and check status for a branch, tag, or commit. Use when the user asks "what is the CI status on my branch".',
      inputSchema: z.object({ repo, ref: z.string().describe('branch, tag, or commit') }),
      execute: (input: { repo: string; ref: string }) => guard(() => ops.checks(input)),
    }),
    github_releases_list: createTool({
      id: 'github_releases_list',
      description: 'List releases in a repository.',
      inputSchema: z.object({ repo }),
      execute: (input: { repo: string }) => guard(() => ops.releasesList(input)),
    }),
    github_release_create: createTool({
      id: 'github_release_create',
      description: 'Create a release for a tag such as v1.0, with a name and notes. Use when the user asks to make a release. The release is not published until the user replies yes.',
      inputSchema: z.object({
        repo, tag: z.string(), name: z.string(), body: z.string(),
        target: z.string().optional(), draft: z.boolean().optional(), prerelease: z.boolean().optional(),
      }),
      execute: (input: { repo: string; tag: string; name: string; body: string; target?: string; draft?: boolean; prerelease?: boolean }) => guard(() => stage('release_create', defined(input))),
    }),
    github_release_delete: createTool({
      id: 'github_release_delete',
      description: 'Delete a release by its id. Nothing is deleted until the user replies yes.',
      inputSchema: z.object({ repo, id: z.number().int() }),
      execute: (input: { repo: string; id: number }) => guard(() => stage('release_delete', input)),
    }),
    github_tag_delete: createTool({
      id: 'github_tag_delete',
      description: 'Delete a git tag. Nothing is deleted until the user replies yes.',
      inputSchema: z.object({ repo, tag: z.string() }),
      execute: (input: { repo: string; tag: string }) => guard(() => stage('tag_delete', input)),
    }),
  };
}
