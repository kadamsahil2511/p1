import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { createClient, type Client } from '@libsql/client';
import { redactSecrets } from './logic.js';

export const PENDING_MS = 10 * 60_000;
export const PENDING_ACTIONS_SQL = 'CREATE TABLE IF NOT EXISTS pending_actions (number TEXT PRIMARY KEY, id TEXT NOT NULL, payload TEXT NOT NULL, expires INTEGER NOT NULL)';

const ALWAYS_GATED = new Set(['pr_merge', 'pr_close', 'delete_branch', 'release_create', 'release_delete', 'tag_delete', 'issue_close']);
const YES = new Set(['yes', 'y', 'confirm']);
const NO = new Set(['no', 'cancel']);
const ID_ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789';

export type StagedAction = { id: string; kind: string; summary: string; args: Record<string, unknown>; expires: number };
export type ConfirmationDecision = { decision: 'yes'; id?: string } | { decision: 'no' };
export type ConfirmationOutcome = { handled: false } | { handled: true; text: string };
type Loaded = { state: 'none' } | { state: 'expired' } | { state: 'ready'; action: StagedAction };

export function isGated(kind: string, args: Record<string, unknown>, defaultBranch = ''): boolean {
  if (kind === 'pr_review') return String(args.event ?? '').toUpperCase() === 'APPROVE';
  if (kind === 'commit_files') return args.allow_default === true || (defaultBranch !== '' && args.branch === defaultBranch);
  return ALWAYS_GATED.has(kind);
}

export function lineDelta(before: string | null, after: string | null): { additions: number; deletions: number } {
  const oldLines = splitLines(before);
  const newLines = splitLines(after);
  const counts = new Map<string, number>();
  for (const line of oldLines) counts.set(line, (counts.get(line) ?? 0) + 1);
  let shared = 0;
  for (const line of newLines) {
    const left = counts.get(line) ?? 0;
    if (left > 0) { shared += 1; counts.set(line, left - 1); }
  }
  return { additions: newLines.length - shared, deletions: oldLines.length - shared };
}

function splitLines(text: string | null): string[] {
  if (!text) return [];
  const parts = text.split('\n');
  if (text.endsWith('\n')) parts.pop();
  return parts;
}

export function describeGatedAction(kind: string, args: Record<string, unknown>): string {
  const repo = String(args.repo ?? '');
  switch (kind) {
    case 'pr_merge': {
      const sha = args.sha ? ` at ${args.sha}` : '';
      return `merge PR #${args.number} on ${repo} using ${args.method}${sha}`;
    }
    case 'pr_close':
      return `close PR #${args.number} on ${repo}`;
    case 'delete_branch':
      return `delete branch ${args.name} on ${repo}`;
    case 'release_create': {
      const label = args.draft ? 'draft release' : args.prerelease ? 'prerelease' : 'release';
      const name = args.name ? ` named "${args.name}"` : '';
      return `create ${label} ${args.tag}${name} on ${repo}`;
    }
    case 'release_delete':
      return `delete release ${args.id} on ${repo}`;
    case 'tag_delete':
      return `delete tag ${args.tag} on ${repo}`;
    case 'pr_review':
      return `approve PR #${args.number} on ${repo}`;
    case 'commit_files': {
      const files = Array.isArray(args.files) ? args.files as { path?: string; additions?: number; deletions?: number }[] : [];
      const list = files.map(file => `${file.path} (+${file.additions ?? 0}/-${file.deletions ?? 0})`).join(', ');
      const noun = files.length === 1 ? 'file' : 'files';
      return `commit ${files.length} ${noun} to ${args.branch} on ${repo}${list ? `: ${list}` : ''}`;
    }
    case 'issue_close':
      return `close issue #${args.number} on ${repo}`;
    default:
      return `${kind}${repo ? ` on ${repo}` : ''}`;
  }
}

export function confirmationPrompt(summary: string, replaced = false): string {
  const lead = replaced ? 'This replaces your previous pending action. ' : '';
  return `${lead}About to ${summary}. Reply yes to confirm or no to cancel.`;
}

export function parseConfirmation(text: string): ConfirmationDecision | null {
  const trimmed = text.trim();
  const slash = /^\/confirm-action(?:\s+(\S+))?\s*$/i.exec(trimmed);
  if (slash) return { decision: 'yes', id: slash[1] ?? '' };
  const word = trimmed.toLowerCase();
  if (YES.has(word)) return { decision: 'yes' };
  if (NO.has(word)) return { decision: 'no' };
  return null;
}

function randomActionId(): string {
  const bytes = randomBytes(6);
  let id = '';
  for (let i = 0; i < 6; i++) id += ID_ALPHABET[bytes[i] % ID_ALPHABET.length];
  return id;
}

function encrypt(secret: Buffer, value: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', secret, iv);
  const body = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  return [iv, cipher.getAuthTag(), body].map(part => part.toString('base64url')).join('.');
}

function decrypt(secret: Buffer, value: string): string {
  const [iv, tag, body] = value.split('.').map(part => Buffer.from(part, 'base64url'));
  const decipher = createDecipheriv('aes-256-gcm', secret, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(body), decipher.final()]).toString('utf8');
}

export class ActionStore {
  private db: Client;
  private secret: Buffer;

  constructor(path: string, encryptionKey: string) {
    this.secret = Buffer.from(encryptionKey, 'base64');
    if (this.secret.length !== 32) throw new Error('ACCOUNT_ENCRYPTION_KEY must be 32 bytes encoded as base64');
    this.db = createClient({ url: `file:${path}` });
  }

  async init(): Promise<void> {
    await this.db.execute(PENDING_ACTIONS_SQL);
    await this.db.execute({ sql: 'DELETE FROM pending_actions WHERE expires <= ?', args: [Date.now()] });
  }

  async put(number: string, action: StagedAction, now = Date.now()): Promise<boolean> {
    const existing = await this.db.execute({ sql: 'SELECT expires FROM pending_actions WHERE number = ?', args: [number] });
    const row = existing.rows[0];
    const replaced = !!row && Number(row.expires) > now;
    const payload = encrypt(this.secret, JSON.stringify({ kind: action.kind, summary: action.summary, args: action.args }));
    await this.db.execute({
      sql: `INSERT INTO pending_actions (number, id, payload, expires) VALUES (?, ?, ?, ?)
            ON CONFLICT(number) DO UPDATE SET id = excluded.id, payload = excluded.payload, expires = excluded.expires`,
      args: [number, action.id, payload, action.expires],
    });
    return replaced;
  }

  async load(number: string, now = Date.now()): Promise<Loaded> {
    const result = await this.db.execute({ sql: 'SELECT id, payload, expires FROM pending_actions WHERE number = ?', args: [number] });
    const row = result.rows[0];
    if (!row) return { state: 'none' };
    if (Number(row.expires) <= now) return { state: 'expired' };
    return { state: 'ready', action: this.decode(row) };
  }

  async take(number: string, now = Date.now()): Promise<StagedAction | 'expired' | null> {
    const transaction = await this.db.transaction('write');
    try {
      const result = await transaction.execute({ sql: 'SELECT id, payload, expires FROM pending_actions WHERE number = ?', args: [number] });
      const row = result.rows[0];
      if (!row) { await transaction.rollback(); return null; }
      const action = Number(row.expires) > now ? this.decode(row) : null;
      await transaction.execute({ sql: 'DELETE FROM pending_actions WHERE number = ?', args: [number] });
      await transaction.commit();
      return action ?? 'expired';
    } catch (error) { await transaction.rollback(); throw error; }
  }

  async drop(number: string): Promise<void> {
    await this.db.execute({ sql: 'DELETE FROM pending_actions WHERE number = ?', args: [number] });
  }

  async close(): Promise<void> { this.db.close(); }

  private decode(row: Record<string, unknown>): StagedAction {
    const decoded = JSON.parse(decrypt(this.secret, String(row.payload))) as { kind: string; summary: string; args: Record<string, unknown> };
    return { id: String(row.id), expires: Number(row.expires), kind: decoded.kind, summary: decoded.summary, args: decoded.args };
  }
}

export async function stageAction(number: string, action: { kind: string; summary: string; args: Record<string, unknown> }, store: ActionStore, now = Date.now()): Promise<string> {
  if (!/^\d{10,15}$/.test(number)) throw new Error('Invalid WhatsApp number');
  const staged: StagedAction = { id: randomActionId(), kind: action.kind, summary: action.summary, args: action.args, expires: now + PENDING_MS };
  const replaced = await store.put(number, staged, now);
  return confirmationPrompt(action.summary, replaced);
}

export async function handleConfirmation(number: string, text: string, store: ActionStore, execute: (action: StagedAction) => Promise<string>, now = Date.now()): Promise<ConfirmationOutcome> {
  const decision = parseConfirmation(text);
  if (!decision) return { handled: false };
  const loaded = await store.load(number, now);
  if (loaded.state === 'none') return { handled: false };
  if (loaded.state === 'expired') {
    await store.drop(number);
    return { handled: true, text: 'That action expired after 10 minutes. Ask again if you still want it.' };
  }
  if (decision.decision === 'no') {
    await store.drop(number);
    return { handled: true, text: 'Cancelled. Nothing was changed.' };
  }
  if (decision.id !== undefined && decision.id.toLowerCase() !== loaded.action.id.toLowerCase()) {
    return { handled: true, text: 'That action id does not match. Reply yes to confirm or no to cancel.' };
  }
  const taken = await store.take(number, now);
  if (!taken || taken === 'expired') return { handled: true, text: 'That action expired after 10 minutes. Ask again if you still want it.' };
  try {
    return { handled: true, text: await execute(taken) };
  } catch (error) {
    const current = await store.load(number, Date.now());
    if (current.state === 'none' && taken.expires > Date.now()) await store.put(number, taken, Date.now());
    const raw = error instanceof Error ? error.message : 'request failed';
    if (raw.startsWith('GitHub is not linked')) return { handled: true, text: raw };
    const detail = redactSecrets(raw).replace(/\s+/g, ' ').trim().slice(0, 300);
    return { handled: true, text: `GitHub: ${detail}\nThe action is still pending. Reply yes to retry or no to cancel.` };
  }
}
