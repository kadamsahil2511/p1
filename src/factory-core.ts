import { redactSecrets } from './logic.js';

export type Severity = 'high' | 'medium' | 'low';
export type FactoryFinding = { path: string; line: number; severity: Severity; title: string; suggestion: string };
export type PlanDraft = { files_to_read: string[]; plan_steps: string[]; files_to_change: string[] };
export type ChangeDraft = { files: { path: string; content: string }[]; commit_message: string; pr_title: string; pr_body: string };
export type TreeEntry = { path: string; type?: string; size?: number };
export type TreeIndex = { files: Set<string>; dirs: Set<string> };
export type PathContext = {
  planned: readonly string[];
  existing: ReadonlySet<string>;
  dirs: ReadonlySet<string>;
  blocked?: ReadonlySet<string>;
};
export type Ok<T> = { ok: true; value: T };
export type Err = { ok: false; error: string };

export const MAX_READ_FILES = 8;
export const MAX_CHANGE_FILES = 6;
export const MAX_FILE_BYTES = 60 * 1024;
export const MAX_FIX_ROUNDS = 2;
export const CI_TIMEOUT_MS = 120_000;
export const CI_POLL_MS = 15_000;
export const CI_MAX_CHECKS = 9;
export const SIGNATURE = '— CodeGenius';

const OPEN_CI = new Set(['', 'none', 'pending', 'queued', 'in_progress', 'waiting', 'requested']);

export function slugify(text: string): string {
  const slug = text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/g, '');
  return slug || 'change';
}

export function branchName(issue: number, title: string): string {
  return `factory/issue-${issue}-${slugify(title)}`;
}

export function assertFactoryBranch(branch: string, base: string): void {
  if (!branch.startsWith('factory/issue-') || branch === base) throw new Error('Refusing to write the default branch.');
}

export function parentDir(path: string): string {
  const index = path.lastIndexOf('/');
  return index === -1 ? '' : path.slice(0, index);
}

function shown(path: string): string {
  const clean = path.replace(/\s+/g, ' ').trim();
  return clean.length <= 180 ? clean : `${clean.slice(0, 180)}…`;
}

function fail(error: string): Err {
  return { ok: false, error: redactSecrets(error) };
}

export function checkPath(input: string): { ok: true; path: string } | Err {
  if (typeof input !== 'string') return fail('Path is missing.');
  const path = input.trim().replace(/^\.\//, '');
  if (!path) return fail('Path is empty.');
  if (path.includes('\\') || path.includes('\0') || path.includes('%')) return fail(`Unsafe path ${shown(path)}.`);
  if (path.startsWith('/') || /^[A-Za-z]:/.test(path)) return fail(`Absolute path ${shown(path)}.`);
  const parts = path.split('/');
  if (parts.some(part => part === '' || part === '.' || part === '..')) return fail(`Unsafe path ${shown(path)}.`);
  if (path.length > 240) return fail('Path is too long.');
  const lower = path.toLowerCase();
  if (lower === '.github/workflows' || lower.startsWith('.github/workflows/')) return fail(`Refusing workflow path ${shown(path)}.`);
  if (lower === '.git' || lower.startsWith('.git/')) return fail(`Refusing git metadata path ${shown(path)}.`);
  return { ok: true, path };
}

export function indexTree(entries: TreeEntry[]): TreeIndex {
  const files = new Set<string>();
  const dirs = new Set<string>(['']);
  for (const entry of entries) {
    if (!entry || typeof entry.path !== 'string') continue;
    const path = entry.path.trim().replace(/^\.\//, '').replace(/\/$/, '');
    if (!path || path.startsWith('/') || path.includes('\\') || path.includes('\0') || path.split('/').includes('..')) continue;
    const kind = (entry.type || 'blob').toLowerCase();
    if (kind === 'tree' || kind === 'dir' || kind === 'directory') dirs.add(path);
    else files.add(path);
    let parent = parentDir(path);
    while (parent) {
      dirs.add(parent);
      parent = parentDir(parent);
    }
  }
  return { files, dirs };
}

export function treeListing(entries: TreeEntry[], limit = 400): string {
  const skip = /^(?:node_modules|\.git|dist|build|coverage)(?:\/|$)/;
  const paths = [...new Set(entries.map(entry => entry?.path).filter((path): path is string => typeof path === 'string' && !!path && !skip.test(path)))].sort();
  const shownPaths = paths.slice(0, limit);
  const lines = [...shownPaths];
  if (paths.length > shownPaths.length) lines.push(`… ${paths.length - shownPaths.length} more paths omitted`);
  return lines.join('\n');
}

export function clipText(text: string, maxBytes = MAX_FILE_BYTES): { text: string; truncated: boolean } {
  if (Buffer.byteLength(text) <= maxBytes) return { text, truncated: false };
  const buffer = Buffer.from(text);
  let end = maxBytes;
  while (end > 0 && (buffer[end] & 0b11000000) === 0b10000000) end -= 1;
  return { text: buffer.subarray(0, end).toString('utf8'), truncated: true };
}

function stringList(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  return value.filter((item): item is string => typeof item === 'string').map(item => item.trim()).filter(Boolean);
}

function sliceJsonObject(source: string): { ok: true; json: string } | Err | null {
  const start = source.indexOf('{');
  if (start < 0) return null;
  let depth = 0;
  let inString = false;
  let escape = false;
  for (let index = start; index < source.length; index++) {
    const char = source[index];
    if (inString) {
      if (escape) escape = false;
      else if (char === '\\') escape = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') inString = true;
    else if (char === '{') depth += 1;
    else if (char === '}') {
      depth -= 1;
      if (depth === 0) return { ok: true, json: source.slice(start, index + 1) };
    }
  }
  return fail('JSON object was not closed.');
}

export function extractJson(text: string): { ok: true; value: unknown } | Err {
  const cleaned = text.replace(/^\uFEFF/, '').replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(cleaned);
  const candidates = fence ? [fence[1], cleaned] : [cleaned];
  let unclosed = false;
  let invalid = false;
  for (const candidate of candidates) {
    const sliced = sliceJsonObject(candidate);
    if (!sliced) continue;
    if (!sliced.ok) { unclosed = true; continue; }
    try { return { ok: true, value: JSON.parse(sliced.json) }; } catch { invalid = true; }
  }
  if (invalid) return fail('Invalid JSON.');
  if (unclosed) return fail('JSON object was not closed.');
  return fail('No JSON object found.');
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

export function parsePlan(text: string): { ok: true; plan: PlanDraft } | Err {
  const extracted = extractJson(text);
  if (!extracted.ok) return extracted;
  const record = asRecord(extracted.value);
  if (!record) return fail('Expected a JSON object.');
  const filesToRead = stringList(record.files_to_read);
  const filesToChange = stringList(record.files_to_change);
  const steps = stringList(record.plan_steps);
  if (!filesToRead) return fail('files_to_read must be an array of paths.');
  if (!filesToChange) return fail('files_to_change must be an array of paths.');
  if (!steps?.length) return fail('plan_steps must be a non-empty array of strings.');
  return { ok: true, plan: { files_to_read: filesToRead, plan_steps: steps, files_to_change: filesToChange } };
}

export function parseChangeSet(text: string): { ok: true; change: ChangeDraft } | Err {
  const extracted = extractJson(text);
  if (!extracted.ok) return extracted;
  const record = asRecord(extracted.value);
  if (!record) return fail('Expected a JSON object.');
  if (!Array.isArray(record.files) || record.files.length === 0) return fail('files must be a non-empty array.');
  const files: { path: string; content: string }[] = [];
  for (const item of record.files) {
    const file = asRecord(item);
    if (!file || typeof file.path !== 'string' || typeof file.content !== 'string') return fail('Each file needs a string path and string content.');
    files.push({ path: file.path, content: file.content });
  }
  return {
    ok: true,
    change: {
      files,
      commit_message: typeof record.commit_message === 'string' ? record.commit_message : '',
      pr_title: typeof record.pr_title === 'string' ? record.pr_title : '',
      pr_body: typeof record.pr_body === 'string' ? record.pr_body : '',
    },
  };
}

function uniquePaths(paths: string[], max: number): string[] {
  const kept: string[] = [];
  for (const path of paths) {
    const checked = checkPath(path);
    if (!checked.ok || kept.includes(checked.path)) continue;
    kept.push(checked.path);
    if (kept.length === max) break;
  }
  return kept;
}

export function sanitizePlan(plan: PlanDraft): PlanDraft {
  return {
    files_to_read: uniquePaths(plan.files_to_read, MAX_READ_FILES),
    files_to_change: uniquePaths(plan.files_to_change, MAX_CHANGE_FILES),
    plan_steps: plan.plan_steps.map(step => step.trim()).filter(Boolean).slice(0, 12),
  };
}

export function validateChanges(files: { path: string; content: string }[], ctx: PathContext): { ok: true; files: { path: string; content: string }[] } | Err {
  if (files.length === 0) return fail('No files to commit.');
  if (files.length > MAX_CHANGE_FILES) return fail(`At most ${MAX_CHANGE_FILES} files can change.`);
  const planned = new Set<string>();
  for (const path of ctx.planned) {
    const checked = checkPath(path);
    if (checked.ok) planned.add(checked.path);
  }
  const problems: string[] = [];
  const seen = new Set<string>();
  const normalized: { path: string; content: string }[] = [];
  for (const file of files) {
    const checked = checkPath(file.path);
    if (!checked.ok) { problems.push(checked.error); continue; }
    if (typeof file.content !== 'string') { problems.push(`${checked.path} has no content.`); continue; }
    if (Buffer.byteLength(file.content) > MAX_FILE_BYTES) { problems.push(`${checked.path} is over 60KB.`); continue; }
    if (ctx.blocked?.has(checked.path)) { problems.push(`${checked.path} is over 60KB and cannot be rewritten.`); continue; }
    if (seen.has(checked.path)) { problems.push(`Duplicate path ${checked.path}.`); continue; }
    const allowed = planned.has(checked.path) || (!ctx.existing.has(checked.path) && ctx.dirs.has(parentDir(checked.path)));
    if (!allowed) {
      problems.push(ctx.existing.has(checked.path) ? `${checked.path} is not in the plan.` : `${checked.path} is outside existing directories.`);
      continue;
    }
    seen.add(checked.path);
    normalized.push({ path: checked.path, content: file.content });
  }
  if (problems.length) return fail(problems.slice(0, 6).join(' '));
  return { ok: true, files: normalized };
}

export function cleanLine(text: string, fallback: string, max = 72): string {
  const line = redactSecrets(String(text ?? '')).replace(/[\u0000-\u001f]+/g, ' ').split('\n')[0].replace(/\s+/g, ' ').trim();
  const value = line || fallback;
  return value.length <= max ? value : value.slice(0, max).trim();
}

function code(path: string): string {
  return `\`${path.replace(/`/g, '')}\``;
}

export function planComment(plan: PlanDraft): string {
  const paths = [...new Set([...plan.files_to_read, ...plan.files_to_change])];
  const files = paths.map(path => {
    const tags = [plan.files_to_read.includes(path) ? 'read' : '', plan.files_to_change.includes(path) ? 'change' : ''].filter(Boolean);
    return `- ${code(path)} (${tags.join(', ')})`;
  });
  const steps = plan.plan_steps.map((step, index) => `${index + 1}. ${step.trim()}`);
  return ['## Plan', '', '### Files', ...(files.length ? files : ['- none']), '', '### Steps', ...(steps.length ? steps : ['- none']), '', SIGNATURE].join('\n');
}

export function pullRequestBody(input: { issue: number; summary: string; files: string[] }): string {
  const summary = input.summary.trim();
  const closes = `Closes #${input.issue}`;
  const head = new RegExp(`\\bcloses\\s+#${input.issue}\\b`, 'i').test(summary) ? summary : `${closes}\n\n${summary}`.trim();
  const files = input.files.length ? input.files.map(path => `- ${code(path)}`) : ['- none'];
  return redactSecrets([head, '', '### Files', ...files, '', SIGNATURE].join('\n'));
}

export function openedComment(branch: string, base: string, sha: string, files: string[]): string {
  const lines = [`Opened ${code(branch)} against ${code(base)} at ${sha.slice(0, 7)}.`, '', ...files.map(path => `- ${code(path)}`), '', SIGNATURE];
  return lines.join('\n');
}

export function countFindings(findings: { severity: string }[]): Record<Severity, number> {
  return {
    high: findings.filter(finding => finding.severity === 'high').length,
    medium: findings.filter(finding => finding.severity === 'medium').length,
    low: findings.filter(finding => finding.severity === 'low').length,
  };
}

export function reviewComment(round: number, findings: FactoryFinding[]): string {
  const counts = countFindings(findings);
  const lines = [`Review ${round}: ${findings.length} finding(s) — ${counts.high} high, ${counts.medium} medium, ${counts.low} low.`];
  if (!findings.length) lines.push('Nothing to fix.');
  for (const finding of findings.slice(0, 15)) lines.push(`- ${finding.severity} ${finding.path}:${finding.line} ${finding.title}`);
  lines.push('', SIGNATURE);
  return lines.join('\n');
}

export function fixComment(branch: string, sha: string, round: number): string {
  return `Pushed fix ${round} on ${code(branch)} (${sha.slice(0, 7)}).\n\n${SIGNATURE}`;
}

export function ciComment(sha: string, state: string, waitedMs: number, settled: boolean): string {
  const short = sha.slice(0, 7);
  const line = settled ? `CI for ${short}: ${state}.` : `CI for ${short}: ${state}. Stopped waiting after ${Math.round(waitedMs / 1000)} seconds.`;
  return `${line}\n\n${SIGNATURE}`;
}

export function normalizeFindings(input: unknown): FactoryFinding[] {
  if (!Array.isArray(input)) return [];
  const findings: FactoryFinding[] = [];
  for (const item of input) {
    const record = asRecord(item);
    if (!record) continue;
    const severity = record.severity;
    if (severity !== 'high' && severity !== 'medium' && severity !== 'low') continue;
    const path = typeof record.path === 'string' ? record.path.replace(/[\u0000-\u001f]/g, '') : '';
    const title = typeof record.title === 'string' ? record.title.replace(/[\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim() : '';
    if (!path || !title) continue;
    const line = Number(record.line);
    findings.push({
      path: path.slice(0, 240),
      line: Number.isFinite(line) ? Math.max(0, Math.trunc(line)) : 0,
      severity,
      title: title.slice(0, 160),
      suggestion: typeof record.suggestion === 'string' ? record.suggestion.replace(/[\u0000-\u001f]/g, ' ').slice(0, 1500) : '',
    });
    if (findings.length === 30) break;
  }
  const rank: Record<Severity, number> = { high: 0, medium: 1, low: 2 };
  return findings.sort((left, right) => rank[left.severity] - rank[right.severity]);
}

export function actionable<T extends { severity: string }>(findings: T[]): T[] {
  return findings.filter(finding => finding.severity === 'high' || finding.severity === 'medium');
}

export function shouldFix(findings: { severity: string }[], fixRoundsDone: number, max = MAX_FIX_ROUNDS): boolean {
  return fixRoundsDone < max && actionable(findings).length > 0;
}

export function readCiState(state: unknown): string {
  if (state == null) return 'none';
  const value = String(state).trim().toLowerCase();
  return value || 'none';
}

export function ciSettled(state: string): boolean {
  return !OPEN_CI.has(state.trim().toLowerCase());
}

export function ciWaitMs(checksDone: number, waitedMs: number): number | null {
  if (checksDone >= CI_MAX_CHECKS || waitedMs >= CI_TIMEOUT_MS) return null;
  const remaining = CI_TIMEOUT_MS - waitedMs;
  return remaining <= 0 ? null : Math.min(CI_POLL_MS, remaining);
}

export function factoryUpdate(input: {
  repo: string;
  issue: number;
  prUrl: string;
  branch: string;
  files: string[];
  reviews: { round: number; findings: FactoryFinding[] }[];
  ci: { state: string; sha: string };
}): string {
  const lines = [
    `*CodeGenius · ${input.repo}#${input.issue}*`,
    input.prUrl,
    `Branch: ${input.branch}`,
    '',
    '*Files changed*',
    ...(input.files.length ? input.files.map(path => `• ${path}`) : ['• none']),
    '',
    '*Review*',
  ];
  if (!input.reviews.length) lines.push('No review ran.');
  for (const review of input.reviews) {
    const counts = countFindings(review.findings);
    lines.push(`Round ${review.round}: ${counts.high} high, ${counts.medium} medium, ${counts.low} low`);
    for (const finding of review.findings.slice(0, 8)) lines.push(`• ${finding.severity} ${finding.path}:${finding.line} ${finding.title}`);
  }
  lines.push('', `*CI* ${input.ci.state} (${input.ci.sha.slice(0, 7)})`);
  return redactSecrets(lines.join('\n')).slice(0, 3800);
}

export function failureText(error: unknown): string {
  const raw = error instanceof Error ? error.message : typeof error === 'string' ? error : 'The run failed.';
  return redactSecrets(raw).replace(/\s+/g, ' ').trim().slice(0, 300) || 'The run failed.';
}

export function failureNote(error: unknown): string {
  return `Factory run failed: ${failureText(error)}\n\n${SIGNATURE}`;
}

export function shouldTriggerFactory(event: unknown): boolean {
  if (!event || typeof event !== 'object') return false;
  const payload = event as { action?: unknown; label?: { name?: unknown }; issue?: { pull_request?: unknown } | null };
  if (payload.action !== 'labeled') return false;
  const name = typeof payload.label?.name === 'string' ? payload.label.name.trim() : '';
  if (name !== 'factory') return false;
  const issue = payload.issue;
  if (!issue || typeof issue !== 'object' || issue.pull_request) return false;
  return true;
}
