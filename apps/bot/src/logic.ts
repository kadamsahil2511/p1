import { timingSafeEqual } from 'node:crypto';

export type Article = { title: string; url: string; source: string; published: string; text: string };
export type Incoming = { id: string; number: string; text: string };

export function firstLink(text: string): string | null {
  // shortcut: read the first link in a message; add multi-link support if chat requests need comparisons.
  const match = /https?:\/\/[^\s<>"']+/i.exec(text);
  return match?.[0].replace(/[.,!?;:)}\]]+$/, '') ?? null;
}

export function allowWebRead(reads: Map<string, { started: number; count: number }>, number: string, now: number): boolean {
  // shortcut: this quota resets on restart; persist it if Firecrawl spending needs a durable cap.
  const current = reads.get(number);
  if (!current || now - current.started >= 3_600_000) { reads.set(number, { started: now, count: 1 }); return true; }
  if (current.count >= 5) return false;
  current.count++;
  return true;
}

export function isWebhookPath(received: string, secret: string): boolean {
  const expected = `/webhook/${secret}`;
  const suffix = received.slice(expected.length);
  if (suffix && !/^\/[a-z-]+$/.test(suffix)) return false;
  const base = received.slice(0, expected.length);
  return Buffer.byteLength(base) === Buffer.byteLength(expected) && timingSafeEqual(Buffer.from(base), Buffer.from(expected));
}

export function evolutionIsOpen(payload: any): boolean {
  return payload?.instance?.state === 'open';
}

export function parseIncoming(payload: any, owner?: string, instance?: string): Incoming | null {
  if (payload?.event !== 'messages.upsert' || (instance && payload?.instance !== instance)) return null;
  const data = payload.data;
  const key = data?.key;
  const jid = key?.remoteJid?.endsWith('@lid') ? key.remoteJidAlt : key?.remoteJid;
  const number = typeof jid === 'string' ? jid.split('@')[0].replace(/\D/g, '') : '';
  if (!key?.id || key.fromMe || !jid?.endsWith('@s.whatsapp.net') || (owner && number !== owner)) return null;
  const text = data?.message?.conversation ?? data?.message?.extendedTextMessage?.text;
  if (typeof text !== 'string' || !text.trim()) return null;
  return { id: key.id, number, text: text.trim() };
}

export function selectNew(articles: Article[], delivered: { url: string; title: string }[], today: string): Article[] {
  const cutoff = new Date(`${today}T00:00:00Z`);
  cutoff.setUTCDate(cutoff.getUTCDate() - 7);
  const earliest = cutoff.toISOString().slice(0, 10);
  const selected: Article[] = [];
  const similar = (a: { url: string; title: string }, b: { url: string; title: string }) => {
    if (a.url === b.url) return true;
    const left: string[] = a.title.toLowerCase().match(/[a-z0-9]+/g) ?? [];
    const right: string[] = b.title.toLowerCase().match(/[a-z0-9]+/g) ?? [];
    if (left.length < 3 || right.length < 3) return false;
    const overlap = new Set(left.filter(word => right.includes(word))).size;
    return overlap / new Set([...left, ...right]).size >= 0.72;
  };
  for (const article of articles) {
    if (article.published < earliest || article.published > today) continue;
    if (delivered.some(item => similar(article, item)) || selected.some(item => similar(article, item))) continue;
    selected.push(article);
    if (selected.length === 5) break;
  }
  return selected;
}

export function formatDigest(day: string, stories: { title: string; summary: string; url: string; source: string }[]): string {
  return [`*P1 digest · ${day}*`, ...stories.map((story, index) =>
    `*${index + 1}. ${story.title.replace(/[*_~`]/g, '')}*\n${story.summary.replace(/[*_~`]/g, '')}\n${story.source} · ${story.url}`
  )].join('\n\n');
}

export function whatsAppText(text: string): string {
  return text.replace(/\[([^\]\n]+)\]\((https:\/\/[^\s)]+)\)/g, '$1: $2').replace(/\*\*([^*\n]+)\*\*/g, '*$1*');
}

const secretPattern = /gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|gsk_[A-Za-z0-9_-]{10,}/g;

const spacedTokenSpecs: { prefix: string; body: RegExp }[] = [
  { prefix: 'github_pat_', body: /[A-Za-z0-9_]/ },
  { prefix: 'ghp_', body: /[A-Za-z0-9]/ },
  { prefix: 'gho_', body: /[A-Za-z0-9]/ },
  { prefix: 'ghu_', body: /[A-Za-z0-9]/ },
  { prefix: 'ghs_', body: /[A-Za-z0-9]/ },
  { prefix: 'ghr_', body: /[A-Za-z0-9]/ },
];

// Tokens with whitespace inserted still match after the whitespace is removed.
function spacedGithubTokenRanges(text: string): Array<[number, number]> {
  let stripped = '';
  const map: number[] = [];
  for (let index = 0; index < text.length; index++) {
    if (/\s/.test(text[index])) continue;
    map.push(index);
    stripped += text[index];
  }
  const ranges: Array<[number, number]> = [];
  for (const spec of spacedTokenSpecs) {
    let from = 0;
    while (from < stripped.length) {
      const at = stripped.indexOf(spec.prefix, from);
      if (at < 0) break;
      let cursor = at + spec.prefix.length;
      let body = 0;
      while (cursor < stripped.length && body < 100 && spec.body.test(stripped[cursor])) {
        body++;
        cursor++;
      }
      if (body >= 20) ranges.push([map[at], map[cursor - 1] + 1]);
      from = at + spec.prefix.length;
    }
  }
  return ranges;
}

function blankRanges(text: string, ranges: Array<[number, number]>): string {
  const merged: Array<[number, number]> = [];
  for (const range of [...ranges].sort((left, right) => left[0] - right[0] || left[1] - right[1])) {
    const last = merged.at(-1);
    if (last && range[0] <= last[1]) last[1] = Math.max(last[1], range[1]);
    else merged.push([range[0], range[1]]);
  }
  let out = '';
  let cursor = 0;
  for (const [start, end] of merged) {
    out += text.slice(cursor, start) + '[redacted]';
    cursor = end;
  }
  return out + text.slice(cursor);
}

export function redactSecrets(text: string): string {
  const contiguous = text.replace(secretPattern, '[redacted]').replace(/\bBearer\s+[A-Za-z0-9._-]{20,}/gi, 'Bearer [redacted]');
  return blankRanges(contiguous, spacedGithubTokenRanges(contiguous));
}

export const USER_TEXT_LIMIT = 500;

export function clipUserText(text: string): string {
  return text.slice(0, USER_TEXT_LIMIT);
}

export const WHATSAPP_LIMIT = 4000;

export function splitWhatsAppText(text: string, limit = WHATSAPP_LIMIT): string[] {
  const normalized = text.replace(/\r\n/g, '\n').trim();
  if (normalized.length <= limit) return [normalized];
  const budget = Math.max(200, limit - 32);
  const pieces: string[] = [];
  let rest = normalized;
  while (rest && pieces.length < 4) {
    if (rest.length <= budget) { pieces.push(rest); rest = ''; break; }
    let cut = rest.lastIndexOf('\n\n', budget);
    if (cut < Math.floor(budget * 0.5)) cut = rest.lastIndexOf('\n', budget);
    if (cut < Math.floor(budget * 0.5)) cut = rest.lastIndexOf(' ', budget);
    if (cut < 1) cut = budget;
    pieces.push(rest.slice(0, cut).trimEnd());
    rest = rest.slice(cut).trimStart();
  }
  const total = pieces.length;
  return pieces.map((piece, index) => {
    const shortened = index === total - 1 && rest.length > 0;
    const suffix = shortened ? `\n… (${index + 1}/${total}, shortened)` : `\n(${index + 1}/${total})`;
    const body = piece.length + suffix.length <= limit ? piece : piece.slice(0, Math.max(0, limit - suffix.length));
    return `${body}${suffix}`;
  });
}

export type ReviewRequest = { code: string; language: string; question: string };

const codeSignals = [
  /^\s*(def|class|import|from\s+\S+\s+import|return|async\s+def)\b/m,
  /^\s*(function|const|let|var|export|interface|type)\s+\w+/m,
  /^\s*(public|private|protected|static)\s+[\w<>[\]]+\s+\w+\s*\(/m,
  /^\s*#include\s*</m,
  /=>\s*[{(]/,
  /;\s*$/m,
  /^\s*}\s*$/m,
  /\b(SELECT|INSERT|UPDATE|DELETE)\b[\s\S]*\b(FROM|INTO|SET|WHERE)\b/,
];

export function looksLikeCode(text: string): boolean {
  if (/```[\s\S]*?```/.test(text)) return true;
  const lines = text.split('\n').filter(line => line.trim());
  if (lines.length < 3) return false;
  return codeSignals.filter(signal => signal.test(text)).length >= 2;
}

export function guessLanguage(code: string, hint = ''): string {
  const known = hint.trim().toLowerCase();
  if (known) return ({ py: 'python', js: 'javascript', ts: 'typescript', node: 'javascript' } as Record<string, string>)[known] ?? known;
  if (/^\s*(def |import |from \S+ import |print\()/m.test(code)) return 'python';
  if (/^\s*(public|private)\s+(static\s+)?(class|void|[A-Z]\w*)/m.test(code) || /System\.out\.println/.test(code)) return 'java';
  if (/:\s*(string|number|boolean)\b|^\s*interface\s+\w+/m.test(code)) return 'typescript';
  if (/\b(const|let|var|function)\b|=>|console\.log/.test(code)) return 'javascript';
  return '';
}

export function parseReview(text: string): ReviewRequest | null {
  const body = text.replace(/^\/review\b/i, '').trim();
  const fence = /```([\w+-]*)[^\S\n]*\n?([\s\S]*?)```/.exec(body);
  const code = (fence ? fence[2] : body).trim();
  if (!code) return null;
  const question = fence ? (body.slice(0, fence.index) + ' ' + body.slice(fence.index + fence[0].length)).trim() : '';
  return { code: code.slice(0, 6000), language: guessLanguage(code, fence?.[1] ?? ''), question: clipUserText(question) };
}

export type RepoTarget = { repo: string; path: string; ref: string; pr?: number };

const repoName = /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/;

export function parseRepoTarget(argument: string): RepoTarget | null {
  const [first = '', ...rest] = argument.trim().split(/\s+/);
  const url = /^https:\/\/github\.com\/([A-Za-z0-9-]+\/[A-Za-z0-9._-]+?)(?:\.git)?(?:\/(pull|blob|tree)\/(.+))?\/?$/.exec(first);
  if (url) {
    const [, repo, kind, tail = ''] = url;
    if (kind === 'pull') { const number = Number(/^(\d+)/.exec(tail)?.[1]); return number ? { repo, path: '', ref: '', pr: number } : null; }
    if (kind) { const [ref, ...path] = tail.split('/'); return { repo, path: path.join('/'), ref }; }
    return { repo, path: rest[0] ?? '', ref: rest[1] ?? '' };
  }
  const pr = /^([^#\s]+)#(\d+)$/.exec(first);
  if (pr && repoName.test(pr[1])) return { repo: pr[1], path: '', ref: '', pr: Number(pr[2]) };
  if (!repoName.test(first)) return null;
  return { repo: first, path: rest[0] ?? '', ref: rest[1] ?? '' };
}

export function looksLikeGithubToken(text: string): boolean {
  return /\b(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/.test(text);
}

export function diffPreview(before: string, after: string, maxLines = 24): string {
  const left = before.split('\n');
  const right = after.split('\n');
  let start = 0;
  while (start < left.length && start < right.length && left[start] === right[start]) start++;
  let endLeft = left.length - 1;
  let endRight = right.length - 1;
  while (endLeft >= start && endRight >= start && left[endLeft] === right[endRight]) { endLeft--; endRight--; }
  if (start > endLeft && start > endRight) return 'No changes.';
  const lines = [`@@ line ${start + 1} @@`, ...left.slice(start, endLeft + 1).map(line => `- ${line}`), ...right.slice(start, endRight + 1).map(line => `+ ${line}`)];
  return lines.length > maxLines ? [...lines.slice(0, maxLines), `… ${lines.length - maxLines} more diff lines`].join('\n') : lines.join('\n');
}

export const FIX_PREVIEW_LIMIT = 60;
export const FIX_TOO_LARGE = 'change too large to preview, narrow the instruction';

export type FixDiff =
  | { status: 'unchanged' }
  | { status: 'too-large' }
  | { status: 'ok'; text: string; additions: number; deletions: number; lines: number };

export function assessFixDiff(before: string, after: string): FixDiff {
  const text = diffPreview(before, after, FIX_PREVIEW_LIMIT);
  if (text === 'No changes.') return { status: 'unchanged' };
  if (/(?:^|\n)… \d+ more diff lines$/.test(text)) return { status: 'too-large' };
  const rows = text.split('\n');
  if (rows.length > FIX_PREVIEW_LIMIT) return { status: 'too-large' };
  let additions = 0;
  let deletions = 0;
  for (const row of rows) {
    if (row.startsWith('+ ')) additions++;
    else if (row.startsWith('- ')) deletions++;
  }
  return { status: 'ok', text, additions, deletions, lines: rows.length };
}

export function parseFixReply(text: string): { summary: string; code: string } | null {
  const blocks = [...text.matchAll(/```[\w+.-]*[^\S\n]*\n([\s\S]*?)```/g)].map(match => match[1]);
  if (!blocks.length) return null;
  const code = blocks.reduce((longest, block) => block.length > longest.length ? block : longest, '');
  const summary = /SUMMARY:\s*(.+)/i.exec(text)?.[1].trim() || 'apply CodeGenius review fixes';
  return { summary: summary.replace(/[*_`]/g, '').slice(0, 72), code };
}
