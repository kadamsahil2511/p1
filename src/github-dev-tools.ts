import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { describeGatedAction, handleConfirmation, isGated, lineDelta, stageAction, type ActionStore, type StagedAction } from './action-gate.js';
import {
  defaultBranchOf, type CommitFilesArgs, type FileChange, type GitHubOps, type IssueCloseArgs, type PrCloseArgs,
  type PrMergeArgs, type PrReviewArgs, type ReleaseCreateArgs, type ReleaseDeleteArgs, type TagDeleteArgs,
} from './github-ops.js';
import { optionalRepo, repoName as repo, resolveRepo } from './github-fields.js';
import { redactSecrets } from './logic.js';

export const githubChatPattern = /github|repo|pull request|\bprs?\b|watch|\bissues?\b|\breleases?\b|\bbranch|\bci\b|\bchecks?\b|\bcommits?\b|\bmerge|\btags?\b|\bthreads?\b|\bapprove|\boptimis|\boptimiz|\bfix(?:es|ed|ing)?\b|\bcode\b|\bprojects?\b|update on my/i;

export const READ_TOOLS = [
  'github_list_repos', 'github_get_default_branch', 'github_get_tree', 'github_read_file', 'github_read_files',
  'github_list_prs', 'github_pr_get', 'github_review_pr', 'github_post_pr_review', 'github_list_commits',
  'github_compare', 'github_checks', 'github_watch_repo', 'github_unwatch_repo', 'github_list_watches', 'review_code',
] as const;

export const WRITE_TOOLS = [
  'github_commit_files', 'github_create_branch', 'github_delete_branch', 'github_pr_open', 'github_pr_edit',
  'github_pr_review', 'github_pr_reply_comment', 'github_pr_threads', 'github_pr_resolve_thread', 'github_pr_merge',
  'github_pr_close', 'github_pr_reopen',
] as const;

export const ISSUE_TOOLS = [
  'github_issue_create', 'github_issue_get', 'github_issue_comment', 'github_issue_labels', 'github_issue_assign',
  'github_issue_close', 'github_issue_reopen',
] as const;

export const RELEASE_TOOLS = [
  'github_releases_list', 'github_release_create', 'github_release_delete', 'github_tag_delete',
] as const;

const WRITE_INTENT = /\b(?:merges?|merging|clos(?:e|es|ed|ing)|branch(?:es)?|commits?|committing|approv(?:e|es|al|ing)|comments?|commenting|delet(?:e|es|ed|ing)|resolv(?:e|es|ed|ing)|threads?|rebase|squash|reopens?|reopening)\b|\b(?:open|create|start)\b[^.]{0,40}\b(?:pull request|pr|branch)\b/i;
const ISSUE_INTENT = /\b(?:create|open|close|comment|label|assign|reopen|list)\b[^.]{0,60}\bissues?\b|\bissues?\b[^.]{0,40}\b(?:comment|label|assignee)\b|\bopen issues\b/i;
const RELEASE_INTENT = /\b(?:releases?|tags?)\b/i;

export type GithubBundle = 'read' | 'write' | 'issues' | 'releases';

export function bundlesFor(text: string): GithubBundle[] {
  const bundles: GithubBundle[] = ['read'];
  if (WRITE_INTENT.test(text)) bundles.push('write');
  const pullQuestion = /\bissue fix\b/i.test(text) || (/\bfix\b/i.test(text) && /\b(?:prs?|pull requests?)\b/i.test(text));
  if (!pullQuestion && ISSUE_INTENT.test(text)) bundles.push('issues');
  if (RELEASE_INTENT.test(text)) bundles.push('releases');
  return bundles;
}

export function wantsGithub(text: string, recentGithub = false): boolean {
  return recentGithub || githubChatPattern.test(text);
}

export function planGithubRoute(text: string, options: { recentGithub?: boolean; linked: boolean }): { github: boolean; bundles: GithubBundle[]; linked: boolean; reply?: string } {
  const github = wantsGithub(text, !!options.recentGithub);
  if (!github) return { github: false, bundles: [], linked: options.linked };
  const bundles = bundlesFor(text);
  if (!options.linked) return { github: true, bundles, linked: false, reply: 'Link GitHub with /github.' };
  return { github: true, bundles, linked: true };
}

export function rememberGithubTurn(history: boolean[], used: boolean): boolean[] {
  return [...history, used].slice(-2);
}

export function githubStillActive(history: boolean[]): boolean {
  return history.some(Boolean);
}

const BUNDLE_TOOLS: Record<GithubBundle, readonly string[]> = {
  read: READ_TOOLS,
  write: WRITE_TOOLS,
  issues: ISSUE_TOOLS,
  releases: RELEASE_TOOLS,
};

export function toolsForBundles<T extends Record<string, unknown>>(bundles: readonly GithubBundle[], tools: T): Partial<T> {
  const wanted = new Set(bundles.flatMap(bundle => BUNDLE_TOOLS[bundle]));
  const picked: Partial<T> = {};
  for (const [name, tool] of Object.entries(tools)) {
    if (wanted.has(name)) picked[name as keyof T] = tool as T[keyof T];
  }
  return picked;
}

function withRepo<T extends { repo?: string }>(input: T): T & { repo: string } {
  return { ...input, repo: resolveRepo(input.repo) };
}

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
      description: 'Commit files on a branch. content is the full new text, or null to delete. A default-branch commit waits for yes.',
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
      description: 'Create a branch. from_ref is the start; omit it to use the default branch.',
      inputSchema: z.object({ repo, name: z.string(), from_ref: z.string().optional() }),
      execute: (input: { repo: string; name: string; from_ref?: string }) => guard(() => ops.createBranch(defined(input))),
    }),
    github_delete_branch: createTool({
      id: 'github_delete_branch',
      description: 'Delete a branch. Nothing is deleted until the user replies yes.',
      inputSchema: z.object({ repo, name: z.string().describe('branch name to delete') }),
      execute: (input: { repo: string; name: string }) => guard(() => stage('delete_branch', input)),
    }),
    github_get_default_branch: createTool({
      id: 'github_get_default_branch',
      description: 'Return the default branch, usually main or master.',
      inputSchema: z.object({ repo: optionalRepo }),
      execute: (input: { repo?: string }) => guard(() => ops.getDefaultBranch(withRepo(input))),
    }),
    github_list_repos: createTool({
      id: 'github_list_repos',
      description: 'List repositories this account can access. Use this first when no repository was named.',
      inputSchema: z.object({}),
      execute: () => guard(() => ops.listRepos()),
    }),
    github_list_prs: createTool({
      id: 'github_list_prs',
      description: 'List pull requests. state is open, closed, or all. Defaults to open.',
      inputSchema: z.object({ repo: optionalRepo, state: z.enum(['open', 'closed', 'all']).optional().describe('open, closed, or all') }),
      execute: (input: { repo?: string; state?: 'open' | 'closed' | 'all' }) => guard(() => ops.listPrs(defined(withRepo(input)))),
    }),
    github_list_commits: createTool({
      id: 'github_list_commits',
      description: 'List recent commits on a branch, tag, or commit.',
      inputSchema: z.object({ repo: optionalRepo, ref: z.string().optional(), limit: z.number().int().optional() }),
      execute: (input: { repo?: string; ref?: string; limit?: number }) => guard(() => ops.listCommits(defined(withRepo(input)))),
    }),
    github_compare: createTool({
      id: 'github_compare',
      description: 'Compare base and head. Returns the commits and files between them.',
      inputSchema: z.object({ repo: optionalRepo, base: z.string(), head: z.string() }),
      execute: (input: { repo?: string; base: string; head: string }) => guard(() => ops.compare(withRepo(input))),
    }),
    github_get_tree: createTool({
      id: 'github_get_tree',
      description: 'List files and directories at a branch, tag, or commit.',
      inputSchema: z.object({ repo: optionalRepo, ref: z.string().optional() }),
      execute: (input: { repo?: string; ref?: string }) => guard(() => ops.getTree(defined(withRepo(input)))),
    }),
    github_read_files: createTool({
      id: 'github_read_files',
      description: 'Read one or more files at a branch, tag, or commit.',
      inputSchema: z.object({ repo: optionalRepo, paths: z.array(z.string()).min(1), ref: z.string().optional() }),
      execute: (input: { repo?: string; paths: string[]; ref?: string }) => guard(() => ops.readFiles(defined(withRepo(input)))),
    }),
    github_pr_open: createTool({
      id: 'github_pr_open',
      description: 'Open a pull request from head into base.',
      inputSchema: z.object({ repo, head: z.string(), base: z.string(), title: z.string(), body: z.string() }),
      execute: (input: { repo: string; head: string; base: string; title: string; body: string }) => guard(() => ops.prOpen(input)),
    }),
    github_pr_get: createTool({
      id: 'github_pr_get',
      description: 'Get one pull request by number: title, state, and URL.',
      inputSchema: z.object({ repo: optionalRepo, number: z.number().int() }),
      execute: (input: { repo?: string; number: number }) => guard(() => ops.prGet(withRepo(input))),
    }),
    github_pr_edit: createTool({
      id: 'github_pr_edit',
      description: 'Edit a pull request title, body, or base branch.',
      inputSchema: z.object({ repo, number: z.number().int(), title: z.string().optional(), body: z.string().optional(), base: z.string().optional() }),
      execute: (input: { repo: string; number: number; title?: string; body?: string; base?: string }) => guard(() => ops.prEdit(defined(input))),
    }),
    github_pr_review: createTool({
      id: 'github_pr_review',
      description: 'Submit a review. event is APPROVE, REQUEST_CHANGES, or COMMENT. APPROVE waits for yes.',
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
      description: 'Reply to one review comment on a pull request.',
      inputSchema: z.object({ repo, number: z.number().int(), comment_id: z.number().int(), body: z.string() }),
      execute: (input: { repo: string; number: number; comment_id: number; body: string }) => guard(() => ops.prReplyComment(input)),
    }),
    github_pr_threads: createTool({
      id: 'github_pr_threads',
      description: 'List review threads on a pull request and whether each is resolved.',
      inputSchema: z.object({ repo, number: z.number().int() }),
      execute: (input: { repo: string; number: number }) => guard(() => ops.prThreads(input)),
    }),
    github_pr_resolve_thread: createTool({
      id: 'github_pr_resolve_thread',
      description: 'Resolve or unresolve one review thread. List threads first to resolve all threads.',
      inputSchema: z.object({ thread_id: z.string(), resolve: z.boolean().describe('true resolves the thread, false reopens it') }),
      execute: (input: { thread_id: string; resolve: boolean }) => guard(() => ops.prResolveThread(input)),
    }),
    github_pr_merge: createTool({
      id: 'github_pr_merge',
      description: 'Merge a pull request. method is merge, squash, or rebase, as in merge PR 3. Waits for yes.',
      inputSchema: z.object({ repo, number: z.number().int(), method: z.enum(['merge', 'squash', 'rebase']), sha: z.string().optional() }),
      execute: (input: { repo: string; number: number; method: 'merge' | 'squash' | 'rebase'; sha?: string }) => guard(() => stage('pr_merge', defined(input))),
    }),
    github_pr_close: createTool({
      id: 'github_pr_close',
      description: 'Close a pull request without merging. Waits for yes.',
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
      description: 'Create an issue with a title and body. Labels and assignees are optional.',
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
      description: 'Close an issue. It stays open until the user replies yes.',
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
      description: 'Show CI status for a branch, tag, or commit.',
      inputSchema: z.object({ repo: optionalRepo, ref: z.string().describe('branch, tag, or commit') }),
      execute: (input: { repo?: string; ref: string }) => guard(() => ops.checks(withRepo(input))),
    }),
    github_releases_list: createTool({
      id: 'github_releases_list',
      description: 'List releases in a repository.',
      inputSchema: z.object({ repo }),
      execute: (input: { repo: string }) => guard(() => ops.releasesList(input)),
    }),
    github_release_create: createTool({
      id: 'github_release_create',
      description: 'Create a release for a tag, with a name and notes. Waits for yes.',
      inputSchema: z.object({
        repo, tag: z.string(), name: z.string(), body: z.string(),
        target: z.string().optional(), draft: z.boolean().optional(), prerelease: z.boolean().optional(),
      }),
      execute: (input: { repo: string; tag: string; name: string; body: string; target?: string; draft?: boolean; prerelease?: boolean }) => guard(() => stage('release_create', defined(input))),
    }),
    github_release_delete: createTool({
      id: 'github_release_delete',
      description: 'Delete a release by id. Waits for yes.',
      inputSchema: z.object({ repo, id: z.number().int() }),
      execute: (input: { repo: string; id: number }) => guard(() => stage('release_delete', input)),
    }),
    github_tag_delete: createTool({
      id: 'github_tag_delete',
      description: 'Delete a git tag. Waits for yes.',
      inputSchema: z.object({ repo, tag: z.string() }),
      execute: (input: { repo: string; tag: string }) => guard(() => stage('tag_delete', input)),
    }),
  };
}
