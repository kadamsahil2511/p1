import { createHmac, timingSafeEqual } from 'node:crypto';
import { redactSecrets } from './logic.js';

export type Severity = 'high' | 'medium' | 'low';
export type Finding = { path: string; line: number; severity: Severity; title: string; explanation: string; suggestion: string };
export type ReviewOutcome = { inline: Finding[]; summaryOnly: Finding[] };

export const MARKER_PREFIX = '<!-- codegenius-review sha=';

export function verifySignature(secret: string, body: string | Buffer, header: string | undefined): boolean {
  if (!secret || !header || !/^sha256=[0-9a-f]{64}$/.test(header)) return false;
  const expected = Buffer.from(`sha256=${createHmac('sha256', secret).update(body).digest('hex')}`);
  const received = Buffer.from(header);
  return expected.length === received.length && timingSafeEqual(expected, received);
}

// Lines on the new (RIGHT) side that GitHub accepts for inline comments: added or context lines inside a hunk.
export function rightSideLines(patch: string): Set<number> {
  const lines = new Set<number>();
  let next = 0;
  for (const raw of patch.split('\n')) {
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
    if (hunk) { next = Number(hunk[1]); continue; }
    if (!next) continue;
    if (raw.startsWith('+')) lines.add(next++);
    else if (raw.startsWith(' ')) lines.add(next++);
    // Removed lines and "\ No newline" markers do not advance the new-file counter.
  }
  return lines;
}

// Annotates a patch with new-file line numbers so the model can cite real lines.
export function numberPatch(patch: string): string {
  let next = 0;
  return patch.split('\n').map(raw => {
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
    if (hunk) { next = Number(hunk[1]); return raw; }
    if (!next || raw.startsWith('-') || raw.startsWith('\\')) return `     ${raw}`;
    return `${String(next++).padStart(4)} ${raw}`;
  }).join('\n');
}

function severity(value: unknown): Severity {
  const text = String(value ?? '').toLowerCase();
  if (/crit|high|severe|major/.test(text)) return 'high';
  if (/low|minor|info|nit|style/.test(text)) return 'low';
  return 'medium';
}

export function parseFindings(text: string, path: string): Finding[] | null {
  const cleaned = text.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(cleaned)?.[1];
  const candidates = [fenced, cleaned, cleaned.slice(cleaned.indexOf('['), cleaned.lastIndexOf(']') + 1), cleaned.slice(cleaned.indexOf('{'), cleaned.lastIndexOf('}') + 1)];
  for (const candidate of candidates) {
    if (!candidate?.trim()) continue;
    let data: unknown;
    try { data = JSON.parse(candidate); } catch { continue; }
    const list = Array.isArray(data) ? data : (data && typeof data === 'object' && Array.isArray((data as any).findings) ? (data as any).findings : null);
    if (!list) continue;
    return list.filter((item: any) => item && typeof item === 'object' && (item.title || item.explanation)).slice(0, 15).map((item: any) => ({
      path: typeof item.path === 'string' && item.path ? item.path : path,
      line: Number.isInteger(Number(item.line)) ? Number(item.line) : 0,
      severity: severity(item.severity),
      title: String(item.title ?? 'Issue').slice(0, 160),
      explanation: String(item.explanation ?? '').slice(0, 1200),
      suggestion: String(item.suggestion ?? '').slice(0, 1500),
    }));
  }
  return null;
}

export function placeFindings(findings: Finding[], validLines: Map<string, Set<number>>): ReviewOutcome {
  const inline: Finding[] = [];
  const summaryOnly: Finding[] = [];
  for (const finding of findings) (validLines.get(finding.path)?.has(finding.line) ? inline : summaryOnly).push(finding);
  return { inline, summaryOnly };
}

export function marker(sha: string): string { return `${MARKER_PREFIX}${sha} -->`; }
export function alreadyReviewed(bodies: string[], sha: string): boolean { return !!sha && bodies.some(body => body.includes(marker(sha))); }
export function lastReviewedSha(bodies: string[]): string {
  for (let index = bodies.length - 1; index >= 0; index--) {
    const found = /<!-- codegenius-review sha=([0-9a-f]{7,40}) -->/.exec(bodies[index]);
    if (found) return found[1];
  }
  return '';
}

const icon: Record<Severity, string> = { high: '🔴', medium: '🟠', low: '🟡' };
export function counts(findings: Finding[]): Record<Severity, number> {
  return { high: findings.filter(f => f.severity === 'high').length, medium: findings.filter(f => f.severity === 'medium').length, low: findings.filter(f => f.severity === 'low').length };
}
const order = (a: Finding, b: Finding) => ['high', 'medium', 'low'].indexOf(a.severity) - ['high', 'medium', 'low'].indexOf(b.severity);
const cell = (text: string) => text.replace(/\|/g, '\\|').replace(/\s+/g, ' ').trim();

export function commentBody(finding: Finding): string {
  return redactSecrets([`${icon[finding.severity]} **${finding.severity.toUpperCase()}: ${finding.title}**`, '', finding.explanation, finding.suggestion ? `\n**Suggested fix:**\n${finding.suggestion}` : ''].join('\n').trim());
}

export function summaryBody(input: { sha: string; files: string[]; outcome: ReviewOutcome; guidelines: string[]; notes: string[]; incremental: boolean }): string {
  const all = [...input.outcome.inline, ...input.outcome.summaryOnly].sort(order);
  const total = counts(all);
  const lines = [
    '## CodeGenius review',
    `${all.length} finding(s): ${total.high} high, ${total.medium} medium, ${total.low} low.${input.incremental ? ' Incremental review of files changed since the last reviewed commit.' : ''}`,
    '',
  ];
  if (all.length) {
    lines.push('| Severity | File | Line | Issue |', '| --- | --- | --- | --- |');
    for (const finding of all) lines.push(`| ${icon[finding.severity]} ${finding.severity} | \`${cell(finding.path)}\` | ${finding.line || '-'} | ${cell(finding.title)} |`);
    lines.push('');
  }
  if (input.outcome.summaryOnly.length) {
    lines.push('### Findings outside the diff', 'These could not be placed as inline comments because the line is not part of this diff.', '');
    for (const finding of input.outcome.summaryOnly.sort(order)) lines.push(`- **${cell(finding.path)}${finding.line ? `:${finding.line}` : ''}** (${finding.severity}) ${cell(finding.title)}: ${cell(finding.explanation)}${finding.suggestion ? ` Fix: ${cell(finding.suggestion)}` : ''}`);
    lines.push('');
  }
  if (input.notes.length) lines.push('### Notes', ...input.notes.map(note => `- ${cell(note)}`), '');
  lines.push('### Files reviewed', ...(input.files.length ? input.files.map(file => `- \`${file}\``) : ['- none']), '');
  lines.push('### Guidelines retrieved', ...(input.guidelines.length ? input.guidelines.map(title => `- ${title}`) : ['- none']), '');
  lines.push('_Automated comments only. Run the tests and review before merging._', marker(input.sha));
  return redactSecrets(lines.join('\n'));
}

export function whatsAppReview(input: { repo: string; number: number; title: string; url: string; findings: Finding[]; files: number; posted: boolean }): string {
  const all = [...input.findings].sort(order);
  const total = counts(all);
  const head = [`*CodeGenius reviewed PR #${input.number} in ${input.repo}*`, input.title, input.url, '', `${all.length} issue(s): ${total.high} high, ${total.medium} medium, ${total.low} low · ${input.files} file(s)${input.posted ? ' · comments posted on GitHub' : ''}`];
  const body = all.map((finding, index) => `${index + 1}. ${finding.path}${finding.line ? `:${finding.line}` : ''} · ${finding.severity.toUpperCase()} · ${finding.title}${finding.suggestion ? `\n   Fix: ${finding.suggestion.split('\n').find(line => line.trim())?.trim().slice(0, 200) ?? ''}` : ''}`);
  return redactSecrets([...head, '', ...(body.length ? body : ['No issues found in the changed lines.'])].join('\n'));
}

export function parsePrLink(text: string): { repo: string; number: number } | null {
  const url = /https:\/\/github\.com\/([A-Za-z0-9-]+\/[A-Za-z0-9._-]+)\/pull\/(\d+)/.exec(text);
  if (url) return { repo: url[1], number: Number(url[2]) };
  const short = /\b([A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100})#(\d+)\b/.exec(text);
  return short ? { repo: short[1], number: Number(short[2]) } : null;
}

export class ReviewQueue {
  private chain: Promise<void> = Promise.resolve();
  private seen = new Map<string, number>();
  constructor(private ttlMs = 6 * 60 * 60_000) {}
  // Returns false when the same repo, PR and head sha is already queued or recently done.
  enqueue(key: string, job: () => Promise<void>, now = Date.now()): boolean {
    for (const [seenKey, at] of this.seen) if (now - at > this.ttlMs) this.seen.delete(seenKey);
    if (this.seen.has(key)) return false;
    this.seen.set(key, now);
    this.chain = this.chain.then(job).catch(error => console.error(JSON.stringify({ stage: 'prreview.failed', error: error instanceof Error ? error.name : 'Error' })));
    return true;
  }
  idle(): Promise<void> { return this.chain; }
}
