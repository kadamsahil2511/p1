import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import { createClient, type Client } from '@libsql/client';

export type Account = { number: string; primaryKey: string; backupKey: string; thread: string; lastActive: number };

export class AccountStore {
  private db: Client;
  private secret: Buffer;

  constructor(path: string, encryptionKey: string) {
    this.secret = Buffer.from(encryptionKey, 'base64');
    if (this.secret.length !== 32) throw new Error('ACCOUNT_ENCRYPTION_KEY must be 32 bytes encoded as base64');
    this.db = createClient({ url: `file:${path}` });
  }

  async init(): Promise<void> {
    await this.db.execute('CREATE TABLE IF NOT EXISTS accounts (number TEXT PRIMARY KEY, primary_key TEXT NOT NULL, backup_key TEXT NOT NULL, thread TEXT NOT NULL, last_active INTEGER NOT NULL)');
    await this.db.execute('CREATE TABLE IF NOT EXISTS setup_tokens (hash TEXT PRIMARY KEY, number TEXT NOT NULL UNIQUE, expires INTEGER NOT NULL, primary_key TEXT, backup_key TEXT, code_hash TEXT, attempts INTEGER NOT NULL DEFAULT 0)');
    await this.db.execute('CREATE TABLE IF NOT EXISTS handled_messages (id TEXT PRIMARY KEY, received INTEGER NOT NULL)');
    await this.db.execute('CREATE TABLE IF NOT EXISTS github_tokens (number TEXT PRIMARY KEY, token TEXT NOT NULL, login TEXT NOT NULL, saved INTEGER NOT NULL)');
    await this.db.execute('CREATE TABLE IF NOT EXISTS github_setup (hash TEXT PRIMARY KEY, number TEXT NOT NULL UNIQUE, expires INTEGER NOT NULL, token TEXT, login TEXT, code_hash TEXT, attempts INTEGER NOT NULL DEFAULT 0)');
    await this.db.execute('CREATE TABLE IF NOT EXISTS pending_fixes (number TEXT PRIMARY KEY, id TEXT NOT NULL, repo TEXT NOT NULL, path TEXT NOT NULL, content TEXT NOT NULL, summary TEXT NOT NULL, notes TEXT NOT NULL, titles TEXT NOT NULL, expires INTEGER NOT NULL)');
    await this.db.execute({ sql: 'DELETE FROM pending_fixes WHERE expires <= ?', args: [Date.now()] });
    await this.db.execute('CREATE TABLE IF NOT EXISTS pending_actions (number TEXT PRIMARY KEY, id TEXT NOT NULL, payload TEXT NOT NULL, expires INTEGER NOT NULL)');
    await this.db.execute('CREATE TABLE IF NOT EXISTS repo_watches (repo TEXT PRIMARY KEY, number TEXT NOT NULL, hook_id INTEGER NOT NULL, secret TEXT NOT NULL, created INTEGER NOT NULL)');
  }

  private encrypt(value: string): string {
    if (!value) return '';
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.secret, iv);
    const body = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
    return [iv, cipher.getAuthTag(), body].map(part => part.toString('base64url')).join('.');
  }

  private decrypt(value: string): string {
    if (!value) return '';
    const [iv, tag, body] = value.split('.').map(part => Buffer.from(part, 'base64url'));
    const decipher = createDecipheriv('aes-256-gcm', this.secret, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(body), decipher.final()]).toString('utf8');
  }

  async ensureOwner(number: string, primaryKey: string, backupKey: string, thread: string, lastActive: number): Promise<void> {
    await this.db.execute({ sql: 'INSERT OR IGNORE INTO accounts VALUES (?, ?, ?, ?, ?)', args: [number, this.encrypt(primaryKey), this.encrypt(backupKey), thread, lastActive] });
  }

  async get(number: string): Promise<Account | null> {
    const result = await this.db.execute({ sql: 'SELECT * FROM accounts WHERE number = ?', args: [number] });
    const row = result.rows[0];
    if (!row) return null;
    return { number, primaryKey: this.decrypt(String(row.primary_key)), backupKey: this.decrypt(String(row.backup_key)), thread: String(row.thread), lastActive: Number(row.last_active) };
  }

  async issueSetup(number: string): Promise<string> {
    if (!/^\d{10,15}$/.test(number)) throw new Error('Invalid WhatsApp number');
    const token = randomBytes(24).toString('hex');
    const hash = createHash('sha256').update(token).digest('hex');
    await this.db.batch([
      { sql: 'DELETE FROM setup_tokens WHERE number = ?', args: [number] },
      { sql: 'INSERT INTO setup_tokens (hash, number, expires) VALUES (?, ?, ?)', args: [hash, number, Date.now() + 10 * 60_000] },
    ], 'write');
    return token;
  }

  async setupNumber(token: string): Promise<string | null> {
    if (!/^[a-f0-9]{48}$/.test(token)) return null;
    const hash = createHash('sha256').update(token).digest('hex');
    const result = await this.db.execute({ sql: 'SELECT number FROM setup_tokens WHERE hash = ? AND expires > ? AND code_hash IS NULL', args: [hash, Date.now()] });
    return result.rows[0] ? String(result.rows[0].number) : null;
  }

  async submitKeys(token: string, primaryKey: string, backupKey: string): Promise<{ number: string; code: string }> {
    if (!primaryKey || (backupKey && backupKey === primaryKey)) throw new Error('Invalid or duplicate keys');
    const number = await this.setupNumber(token);
    if (!number) throw new Error('Setup link expired or used');
    const hash = createHash('sha256').update(token).digest('hex');
    const code = String(randomInt(100000, 1000000));
    const codeHash = createHmac('sha256', this.secret).update(`${hash}:${code}`).digest('hex');
    const result = await this.db.execute({
      sql: 'UPDATE setup_tokens SET primary_key = ?, backup_key = ?, code_hash = ?, attempts = 0 WHERE hash = ? AND expires > ? AND code_hash IS NULL',
      args: [this.encrypt(primaryKey), this.encrypt(backupKey), codeHash, hash, Date.now()],
    });
    if (!result.rowsAffected) throw new Error('Setup link expired or used');
    return { number, code };
  }

  async confirm(number: string, code: string): Promise<boolean> {
    if (!/^\d{6}$/.test(code)) return false;
    const transaction = await this.db.transaction('write');
    try {
      const result = await transaction.execute({ sql: 'SELECT * FROM setup_tokens WHERE number = ? AND expires > ? AND code_hash IS NOT NULL', args: [number, Date.now()] });
      const row = result.rows[0];
      if (!row) { await transaction.rollback(); return false; }
      const expected = Buffer.from(String(row.code_hash), 'hex');
      const actual = createHmac('sha256', this.secret).update(`${row.hash}:${code}`).digest();
      if (!timingSafeEqual(expected, actual)) {
        if (Number(row.attempts) >= 2) await transaction.execute({ sql: 'DELETE FROM setup_tokens WHERE number = ?', args: [number] });
        else await transaction.execute({ sql: 'UPDATE setup_tokens SET attempts = attempts + 1 WHERE number = ?', args: [number] });
        await transaction.commit();
        return false;
      }
      await transaction.execute({
        sql: 'INSERT INTO accounts VALUES (?, ?, ?, ?, 0) ON CONFLICT(number) DO UPDATE SET primary_key = excluded.primary_key, backup_key = excluded.backup_key',
        args: [number, String(row.primary_key), String(row.backup_key), randomUUID()],
      });
      await transaction.execute({ sql: 'DELETE FROM setup_tokens WHERE number = ?', args: [number] });
      await transaction.commit();
      return true;
    } catch (error) { await transaction.rollback(); throw error; }
  }

  async saveSession(number: string, thread: string, lastActive: number): Promise<void> {
    await this.db.execute({ sql: 'UPDATE accounts SET thread = ?, last_active = ? WHERE number = ?', args: [thread, lastActive, number] });
  }

  async remove(number: string): Promise<void> {
    await this.db.batch([
      { sql: 'DELETE FROM accounts WHERE number = ?', args: [number] },
      { sql: 'DELETE FROM setup_tokens WHERE number = ?', args: [number] },
      { sql: 'DELETE FROM github_tokens WHERE number = ?', args: [number] },
      { sql: 'DELETE FROM github_setup WHERE number = ?', args: [number] },
      { sql: 'DELETE FROM pending_fixes WHERE number = ?', args: [number] },
      { sql: 'DELETE FROM repo_watches WHERE number = ?', args: [number] },
    ], 'write');
  }

  async issueGithubSetup(number: string): Promise<string> {
    if (!/^\d{10,15}$/.test(number)) throw new Error('Invalid WhatsApp number');
    const token = randomBytes(24).toString('hex');
    const hash = createHash('sha256').update(token).digest('hex');
    await this.db.batch([
      { sql: 'DELETE FROM github_setup WHERE number = ?', args: [number] },
      { sql: 'INSERT INTO github_setup (hash, number, expires) VALUES (?, ?, ?)', args: [hash, number, Date.now() + 10 * 60_000] },
    ], 'write');
    return token;
  }

  async githubSetupNumber(token: string): Promise<string | null> {
    if (!/^[a-f0-9]{48}$/.test(token)) return null;
    const hash = createHash('sha256').update(token).digest('hex');
    const result = await this.db.execute({ sql: 'SELECT number FROM github_setup WHERE hash = ? AND expires > ? AND code_hash IS NULL', args: [hash, Date.now()] });
    return result.rows[0] ? String(result.rows[0].number) : null;
  }

  async submitGithub(token: string, githubToken: string, login: string): Promise<{ number: string; code: string }> {
    const number = await this.githubSetupNumber(token);
    if (!number || !githubToken) throw new Error('Setup link expired or used');
    const hash = createHash('sha256').update(token).digest('hex');
    const code = String(randomInt(100000, 1000000));
    const codeHash = createHmac('sha256', this.secret).update(`github:${hash}:${code}`).digest('hex');
    const result = await this.db.execute({
      sql: 'UPDATE github_setup SET token = ?, login = ?, code_hash = ?, attempts = 0 WHERE hash = ? AND expires > ? AND code_hash IS NULL',
      args: [this.encrypt(githubToken), login, codeHash, hash, Date.now()],
    });
    if (!result.rowsAffected) throw new Error('Setup link expired or used');
    return { number, code };
  }

  async hasGithubPending(number: string): Promise<boolean> {
    const result = await this.db.execute({ sql: 'SELECT 1 FROM github_setup WHERE number = ? AND expires > ? AND code_hash IS NOT NULL', args: [number, Date.now()] });
    return result.rows.length > 0;
  }

  async confirmGithub(number: string, code: string): Promise<string | null> {
    if (!/^\d{6}$/.test(code)) return null;
    const transaction = await this.db.transaction('write');
    try {
      const result = await transaction.execute({ sql: 'SELECT * FROM github_setup WHERE number = ? AND expires > ? AND code_hash IS NOT NULL', args: [number, Date.now()] });
      const row = result.rows[0];
      if (!row) { await transaction.rollback(); return null; }
      const expected = Buffer.from(String(row.code_hash), 'hex');
      const actual = createHmac('sha256', this.secret).update(`github:${row.hash}:${code}`).digest();
      if (!timingSafeEqual(expected, actual)) {
        if (Number(row.attempts) >= 2) await transaction.execute({ sql: 'DELETE FROM github_setup WHERE number = ?', args: [number] });
        else await transaction.execute({ sql: 'UPDATE github_setup SET attempts = attempts + 1 WHERE number = ?', args: [number] });
        await transaction.commit();
        return null;
      }
      await transaction.execute({
        sql: 'INSERT INTO github_tokens VALUES (?, ?, ?, ?) ON CONFLICT(number) DO UPDATE SET token = excluded.token, login = excluded.login, saved = excluded.saved',
        args: [number, String(row.token), String(row.login), Date.now()],
      });
      await transaction.execute({ sql: 'DELETE FROM github_setup WHERE number = ?', args: [number] });
      await transaction.commit();
      return String(row.login);
    } catch (error) { await transaction.rollback(); throw error; }
  }

  async getGithub(number: string): Promise<{ token: string; login: string } | null> {
    const result = await this.db.execute({ sql: 'SELECT token, login FROM github_tokens WHERE number = ?', args: [number] });
    const row = result.rows[0];
    return row ? { token: this.decrypt(String(row.token)), login: String(row.login) } : null;
  }

  async removeGithub(number: string): Promise<void> {
    await this.db.batch([
      { sql: 'DELETE FROM github_tokens WHERE number = ?', args: [number] },
      { sql: 'DELETE FROM github_setup WHERE number = ?', args: [number] },
    ], 'write');
  }

  async saveFix(number: string, fix: { id: string; repo: string; path: string; content: string; summary: string; notes: string; titles: string[]; expires: number }): Promise<void> {
    if (!/^\d{10,15}$/.test(number)) throw new Error('Invalid WhatsApp number');
    if (fix.content.length > 20000 || fix.repo.length > 200 || fix.path.length > 400) throw new Error('Fix is too large to store');
    await this.db.execute({
      sql: `INSERT INTO pending_fixes (number, id, repo, path, content, summary, notes, titles, expires)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(number) DO UPDATE SET id = excluded.id, repo = excluded.repo, path = excluded.path, content = excluded.content,
            summary = excluded.summary, notes = excluded.notes, titles = excluded.titles, expires = excluded.expires`,
      args: [number, fix.id, fix.repo, fix.path, this.encrypt(fix.content), fix.summary, this.encrypt(fix.notes), JSON.stringify(fix.titles), fix.expires],
    });
  }

  private fixFromRow(row: Record<string, unknown>): { id: string; repo: string; path: string; content: string; summary: string; notes: string; titles: string[]; expires: number } {
    const titles = JSON.parse(String(row.titles));
    return {
      id: String(row.id), repo: String(row.repo), path: String(row.path), content: this.decrypt(String(row.content)),
      summary: String(row.summary), notes: this.decrypt(String(row.notes)), titles: Array.isArray(titles) ? titles.map(String) : [], expires: Number(row.expires),
    };
  }

  async peekFix(number: string, _now = Date.now()): Promise<{ id: string; repo: string; path: string; content: string; summary: string; notes: string; titles: string[]; expires: number } | null> {
    const result = await this.db.execute({ sql: 'SELECT * FROM pending_fixes WHERE number = ?', args: [number] });
    const row = result.rows[0];
    return row ? this.fixFromRow(row as Record<string, unknown>) : null;
  }

  async takeFix(number: string, now = Date.now()): Promise<{ id: string; repo: string; path: string; content: string; summary: string; notes: string; titles: string[]; expires: number } | null> {
    const transaction = await this.db.transaction('write');
    try {
      const result = await transaction.execute({ sql: 'SELECT * FROM pending_fixes WHERE number = ?', args: [number] });
      const row = result.rows[0];
      if (!row) { await transaction.rollback(); return null; }
      await transaction.execute({ sql: 'DELETE FROM pending_fixes WHERE number = ?', args: [number] });
      await transaction.commit();
      if (Number(row.expires) <= now) return null;
      return this.fixFromRow(row as Record<string, unknown>);
    } catch (error) { await transaction.rollback(); throw error; }
  }

  async cancelFix(number: string, now = Date.now()): Promise<boolean> {
    const transaction = await this.db.transaction('write');
    try {
      const result = await transaction.execute({ sql: 'SELECT expires FROM pending_fixes WHERE number = ?', args: [number] });
      const row = result.rows[0];
      await transaction.execute({ sql: 'DELETE FROM pending_fixes WHERE number = ?', args: [number] });
      await transaction.commit();
      return !!row && Number(row.expires) > now;
    } catch (error) { await transaction.rollback(); throw error; }
  }

  async wasHandled(id: string): Promise<boolean> {
    const result = await this.db.execute({ sql: 'SELECT 1 FROM handled_messages WHERE id = ?', args: [id] });
    return result.rows.length > 0;
  }

  async markHandled(id: string): Promise<void> {
    await this.db.execute({ sql: 'INSERT OR IGNORE INTO handled_messages VALUES (?, ?)', args: [id, Date.now()] });
  }

  async addWatch(number: string, repo: string, hookId: number, secret: string): Promise<void> {
    await this.db.execute({
      sql: 'INSERT INTO repo_watches VALUES (?, ?, ?, ?, ?) ON CONFLICT(repo) DO UPDATE SET number = excluded.number, hook_id = excluded.hook_id, secret = excluded.secret, created = excluded.created',
      args: [repo.toLowerCase(), number, hookId, this.encrypt(secret), Date.now()],
    });
  }

  async getWatch(repo: string): Promise<{ repo: string; number: string; hookId: number; secret: string } | null> {
    const result = await this.db.execute({ sql: 'SELECT * FROM repo_watches WHERE repo = ?', args: [repo.toLowerCase()] });
    const row = result.rows[0];
    return row ? { repo: String(row.repo), number: String(row.number), hookId: Number(row.hook_id), secret: this.decrypt(String(row.secret)) } : null;
  }

  async listWatches(number: string): Promise<{ repo: string; hookId: number; created: number }[]> {
    const result = await this.db.execute({ sql: 'SELECT repo, hook_id, created FROM repo_watches WHERE number = ? ORDER BY repo', args: [number] });
    return result.rows.map(row => ({ repo: String(row.repo), hookId: Number(row.hook_id), created: Number(row.created) }));
  }

  async removeWatch(number: string, repo: string): Promise<boolean> {
    const result = await this.db.execute({ sql: 'DELETE FROM repo_watches WHERE repo = ? AND number = ?', args: [repo.toLowerCase(), number] });
    return result.rowsAffected > 0;
  }

  async close(): Promise<void> { this.db.close(); }
}
