import { redactSecrets } from './logic.js';

export type FileChange = { path: string; content: string | null };
export type CommitFilesArgs = { repo: string; branch: string; message: string; files: FileChange[]; base_branch?: string; allow_default?: boolean };
export type CreateBranchArgs = { repo: string; name: string; from_ref?: string };
export type DeleteBranchArgs = { repo: string; name: string };
export type ListCommitsArgs = { repo: string; ref?: string; limit?: number };
export type ListPrsArgs = { repo: string; state?: 'open' | 'closed' | 'all' };
export type CompareArgs = { repo: string; base: string; head: string };
export type GetTreeArgs = { repo: string; ref?: string };
export type ReadFilesArgs = { repo: string; paths: string[]; ref?: string };
export type PrOpenArgs = { repo: string; head: string; base: string; title: string; body: string };
export type PrGetArgs = { repo: string; number: number };
export type PrEditArgs = { repo: string; number: number; title?: string; body?: string; base?: string };
export type ReviewComment = { path: string; body: string; line?: number; side?: string };
export type PrReviewArgs = { repo: string; number: number; event: 'APPROVE' | 'REQUEST_CHANGES' | 'COMMENT'; body: string; comments?: ReviewComment[] };
export type PrReplyCommentArgs = { repo: string; number: number; comment_id: number; body: string };
export type PrThreadsArgs = { repo: string; number: number };
export type PrResolveThreadArgs = { thread_id: string; resolve: boolean };
export type PrMergeArgs = { repo: string; number: number; method: 'merge' | 'squash' | 'rebase'; sha?: string };
export type PrCloseArgs = { repo: string; number: number };
export type PrReopenArgs = { repo: string; number: number };
export type IssueCreateArgs = { repo: string; title: string; body: string; labels?: string[]; assignees?: string[] };
export type IssueGetArgs = { repo: string; number: number };
export type IssueCommentArgs = { repo: string; number: number; body: string };
export type IssueLabelsArgs = { repo: string; number: number; add?: string[]; remove?: string[] };
export type IssueAssignArgs = { repo: string; number: number; assignees: string[] };
export type IssueCloseArgs = { repo: string; number: number };
export type IssueReopenArgs = { repo: string; number: number };
export type ChecksArgs = { repo: string; ref: string };
export type ReleasesListArgs = { repo: string };
export type ReleaseCreateArgs = { repo: string; tag: string; name: string; body: string; target?: string; draft?: boolean; prerelease?: boolean };
export type ReleaseDeleteArgs = { repo: string; id: number };
export type TagDeleteArgs = { repo: string; tag: string };

export type DefaultBranchResult = { branch?: string; default_branch?: string };
export type CommitFilesResult = { sha?: string; commit?: string; branch?: string; url?: string };
export type BranchResult = { name: string; sha?: string };
export type RepoListResult = { repos: { full_name: string; private?: boolean; default_branch?: string }[] };
export type CommitListResult = { commits: { sha: string; message: string; author?: string }[] };
export type PullListResult = { pulls: { number: number; title?: string; state?: string; url?: string; draft?: boolean; user?: string; head?: string; base?: string }[] };
export type CompareResult = { ahead_by?: number; behind_by?: number; files?: { filename: string; status: string; additions?: number; deletions?: number }[]; commits?: { sha: string; message: string }[] };
export type TreeResult = { tree?: { path: string; type: string; size?: number }[]; entries?: { path: string; type: string; size?: number }[] };
export type ReadFilesResult = { files: { path: string; content: string | null }[] };
export type PullResult = { number: number; title?: string; url?: string; state?: string; head?: string; base?: string };
export type ReviewResult = { id?: number; state?: string };
export type ThreadListResult = { threads: { id: string; resolved?: boolean; path?: string; line?: number }[] };
export type ThreadResult = { id: string; resolved: boolean };
export type MergeResult = { merged?: boolean; sha?: string; message?: string; branch_deleted?: boolean; deleted?: boolean };
export type IssueResult = { number: number; title?: string; url?: string; state?: string };
export type ChecksResult = { state?: string; statuses?: { context: string; state: string; description?: string }[]; check_runs?: { name: string; status?: string; conclusion?: string | null }[] };
export type ReleaseResult = { id: number; tag?: string; name?: string; url?: string; draft?: boolean };
export type ReleaseListResult = { releases: ReleaseResult[] };

export interface GitHubOps {
  commitFiles(args: CommitFilesArgs): Promise<CommitFilesResult>;
  createBranch(args: CreateBranchArgs): Promise<BranchResult>;
  deleteBranch(args: DeleteBranchArgs): Promise<{ deleted?: boolean }>;
  getDefaultBranch(args: { repo: string }): Promise<DefaultBranchResult>;
  listRepos(): Promise<RepoListResult>;
  listCommits(args: ListCommitsArgs): Promise<CommitListResult>;
  listPrs(args: ListPrsArgs): Promise<PullListResult>;
  compare(args: CompareArgs): Promise<CompareResult>;
  getTree(args: GetTreeArgs): Promise<TreeResult>;
  readFiles(args: ReadFilesArgs): Promise<ReadFilesResult>;
  prOpen(args: PrOpenArgs): Promise<PullResult>;
  prGet(args: PrGetArgs): Promise<PullResult>;
  prEdit(args: PrEditArgs): Promise<PullResult>;
  prReview(args: PrReviewArgs): Promise<ReviewResult>;
  prReplyComment(args: PrReplyCommentArgs): Promise<{ id?: number }>;
  prThreads(args: PrThreadsArgs): Promise<ThreadListResult>;
  prResolveThread(args: PrResolveThreadArgs): Promise<ThreadResult>;
  prMerge(args: PrMergeArgs): Promise<MergeResult>;
  prClose(args: PrCloseArgs): Promise<PullResult>;
  prReopen(args: PrReopenArgs): Promise<PullResult>;
  issueCreate(args: IssueCreateArgs): Promise<IssueResult>;
  issueGet(args: IssueGetArgs): Promise<IssueResult>;
  issueComment(args: IssueCommentArgs): Promise<{ id?: number; url?: string }>;
  issueLabels(args: IssueLabelsArgs): Promise<{ labels?: string[] }>;
  issueAssign(args: IssueAssignArgs): Promise<{ assignees?: string[] }>;
  issueClose(args: IssueCloseArgs): Promise<IssueResult>;
  issueReopen(args: IssueReopenArgs): Promise<IssueResult>;
  checks(args: ChecksArgs): Promise<ChecksResult>;
  releasesList(args: ReleasesListArgs): Promise<ReleaseListResult>;
  releaseCreate(args: ReleaseCreateArgs): Promise<ReleaseResult>;
  releaseDelete(args: ReleaseDeleteArgs): Promise<{ deleted?: boolean }>;
  tagDelete(args: TagDeleteArgs): Promise<{ deleted?: boolean }>;
}

export type OpsCaller = <T>(op: string, token: string, args?: Record<string, unknown>) => Promise<T>;

export function apiBase(): string {
  return (process.env.P1_API_URL ?? 'http://127.0.0.1:8765').replace(/\/$/, '');
}

function detailOf(body: unknown, status: number): string {
  if (body && typeof body === 'object' && 'detail' in body) {
    const detail = (body as { detail: unknown }).detail;
    if (typeof detail === 'string' && detail.trim()) return detail;
    if (Array.isArray(detail)) return detail.map(item => typeof item === 'string' ? item : JSON.stringify(item)).join('; ');
  }
  return `API returned HTTP ${status}`;
}

export async function ghOps<T>(op: string, token: string, args: Record<string, unknown> = {}, fetchImpl: typeof fetch = fetch): Promise<T> {
  if (!/^[a-z_]+$/.test(op)) throw new Error('Unknown GitHub operation');
  const rest = { ...args };
  delete rest.token;
  let response: Response;
  try {
    response = await fetchImpl(`${apiBase()}/github/ops/${op}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', Authorization: `Bearer ${process.env.P1_API_TOKEN ?? ''}` },
      body: JSON.stringify({ token, ...rest }),
      signal: AbortSignal.timeout(60_000),
    });
  } catch (error) {
    const message = redactSecrets(error instanceof Error ? error.message : 'request failed');
    throw new Error(`P1 API unavailable: ${message}`);
  }
  const raw = await response.text();
  let body: unknown = {};
  if (raw) {
    try { body = JSON.parse(raw); }
    catch { throw new Error(`P1 API returned HTTP ${response.status} without JSON.`); }
  }
  if (!response.ok) throw new Error(redactSecrets(detailOf(body, response.status)).slice(0, 500));
  return body as T;
}

export function defaultBranchOf(result: DefaultBranchResult): string {
  return result.branch || result.default_branch || '';
}

export function createGitHubOps(token: string, call: OpsCaller = ghOps): GitHubOps {
  const run = <T>(op: string, args: Record<string, unknown> = {}) => call<T>(op, token, args);
  return {
    commitFiles: args => run('commit_files', args),
    createBranch: args => run('create_branch', args),
    deleteBranch: args => run('delete_branch', args),
    getDefaultBranch: args => run('get_default_branch', args),
    listRepos: () => run('list_repos'),
    listCommits: args => run('list_commits', args),
    listPrs: args => run('list_prs', args),
    compare: args => run('compare', args),
    getTree: args => run('get_tree', args),
    readFiles: args => run('read_files', args),
    prOpen: args => run('pr_open', args),
    prGet: args => run('pr_get', args),
    prEdit: args => run('pr_edit', args),
    prReview: args => run('pr_review', args),
    prReplyComment: args => run('pr_reply_comment', args),
    prThreads: args => run('pr_threads', args),
    prResolveThread: args => run('pr_resolve_thread', args),
    prMerge: args => run('pr_merge', args),
    prClose: args => run('pr_close', args),
    prReopen: args => run('pr_reopen', args),
    issueCreate: args => run('issue_create', args),
    issueGet: args => run('issue_get', args),
    issueComment: args => run('issue_comment', args),
    issueLabels: args => run('issue_labels', args),
    issueAssign: args => run('issue_assign', args),
    issueClose: args => run('issue_close', args),
    issueReopen: args => run('issue_reopen', args),
    checks: args => run('checks', args),
    releasesList: args => run('releases_list', args),
    releaseCreate: args => run('release_create', args),
    releaseDelete: args => run('release_delete', args),
    tagDelete: args => run('tag_delete', args),
  };
}
