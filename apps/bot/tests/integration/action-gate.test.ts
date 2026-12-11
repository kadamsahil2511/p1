import assert from 'node:assert/strict';
import test from 'node:test';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createClient } from '@libsql/client';
import { AccountStore } from '../../src/accounts.js';
import {
  ActionStore, PENDING_MS, describeGatedAction, handleConfirmation, lineDelta, stageAction, type StagedAction,
} from '../../src/action-gate.js';

const number = '919876543210';
const other = '919876543211';
const key = () => randomBytes(32).toString('base64');

async function openStore() {
  const dir = await mkdtemp(join(tmpdir(), 'p1-gate-'));
  const store = new ActionStore(join(dir, 'accounts.db'), key());
  await store.init();
  return {
    store, dir,
    async close() { await store.close(); await rm(dir, { recursive: true, force: true }); },
  };
}

test('accounts init creates the pending actions table', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'p1-gate-table-'));
  try {
    const path = join(dir, 'accounts.db');
    const accounts = new AccountStore(path, key());
    await accounts.init();
    await accounts.close();
    const db = createClient({ url: `file:${path}` });
    const result = await db.execute('SELECT number, id, payload, expires FROM pending_actions');
    assert.equal(result.rows.length, 0);
    db.close();
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('staging stores an encrypted action and the confirmation names the exact change', async () => {
  const session = await openStore();
  try {
    const secret = 'github_pat_SHOULD_NOT_LEAK_0123456789ab';
    const summary = describeGatedAction('commit_files', {
      repo: 'octo/demo', branch: 'main',
      files: [{ path: 'src/a.ts', additions: 12, deletions: 0 }, { path: 'README.md', additions: 1, deletions: 3 }],
    });
    assert.equal(summary, 'commit 2 files to main on octo/demo: src/a.ts (+12/-0), README.md (+1/-3)');
    const now = 1_700_000_000_000;
    const text = await stageAction(number, { kind: 'commit_files', summary, args: { repo: 'octo/demo', branch: 'main', files: [{ path: 'a.ts', content: secret }] } }, session.store, now);
    assert.equal(text, 'About to commit 2 files to main on octo/demo: src/a.ts (+12/-0), README.md (+1/-3). Reply yes to confirm or no to cancel.');
    const db = createClient({ url: `file:${join(session.dir, 'accounts.db')}` });
    const row = (await db.execute('SELECT id, payload, expires FROM pending_actions')).rows[0];
    assert.equal(String(row.id).length, 6);
    assert.equal(Number(row.expires), now + PENDING_MS);
    assert.match(String(row.payload), /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
    assert.doesNotMatch(String(row.payload), /github_pat_|src\/a\.ts/);
    db.close();
    assert.doesNotMatch(await readFile(join(session.dir, 'accounts.db'), 'utf8'), /github_pat_SHOULD_NOT_LEAK/);
    const loaded = await session.store.load(number, now);
    assert.equal(loaded.state, 'ready');
    if (loaded.state === 'ready') assert.equal((loaded.action.args.files as { content: string }[])[0].content, secret);
  } finally { await session.close(); }
});

test('a new pending action replaces the previous one and says so', async () => {
  const session = await openStore();
  try {
    const now = 1_700_000_000_000;
    const first = describeGatedAction('pr_merge', { repo: 'octo/demo', number: 3, method: 'squash' });
    await stageAction(number, { kind: 'pr_merge', summary: first, args: { repo: 'octo/demo', number: 3, method: 'squash' } }, session.store, now);
    const second = describeGatedAction('issue_close', { repo: 'octo/demo', number: 4 });
    const text = await stageAction(number, { kind: 'issue_close', summary: second, args: { repo: 'octo/demo', number: 4 } }, session.store, now + 1000);
    assert.equal(text, 'This replaces your previous pending action. About to close issue #4 on octo/demo. Reply yes to confirm or no to cancel.');
    const kinds: string[] = [];
    const done = await handleConfirmation(number, 'yes', session.store, async action => { kinds.push(action.kind); return 'closed'; }, now + 1000);
    assert.deepEqual(kinds, ['issue_close']);
    assert.equal(done.handled && done.text, 'closed');
    const quiet = await stageAction(number, { kind: 'pr_close', summary: 'close PR #1 on octo/demo', args: { repo: 'octo/demo', number: 1 } }, session.store, now);
    const later = await stageAction(number, { kind: 'pr_close', summary: 'close PR #2 on octo/demo', args: { repo: 'octo/demo', number: 2 } }, session.store, now + PENDING_MS + 1);
    assert.equal(later, 'About to close PR #2 on octo/demo. Reply yes to confirm or no to cancel.');
    assert.match(quiet, /^About to close PR #1/);
  } finally { await session.close(); }
});

test('only yes, y, confirm, or the matching id runs the action', async () => {
  const session = await openStore();
  try {
    const now = 1_700_000_000_000;
    const summary = describeGatedAction('pr_merge', { repo: 'octo/demo', number: 3, method: 'squash' });
    let runs = 0;
    const execute = async (action: StagedAction) => { runs += 1; return `ran ${action.kind}`; };
    await stageAction(number, { kind: 'pr_merge', summary, args: { repo: 'octo/demo', number: 3, method: 'squash' } }, session.store, now);
    for (const text of ['yes please', 'yeah', '/yes', 'confirm it', '/cancel', '/apply ab12cd34']) {
      const ignored = await handleConfirmation(number, text, session.store, execute, now);
      assert.equal(ignored.handled, false);
    }
    const stranger = await handleConfirmation(other, 'yes', session.store, execute, now);
    assert.equal(stranger.handled, false);
    assert.equal(runs, 0);
    const loaded = await session.store.load(number, now);
    assert.equal(loaded.state, 'ready');
    const id = loaded.state === 'ready' ? loaded.action.id : '';
    const wrong = await handleConfirmation(number, '/confirm-action 000000', session.store, execute, now);
    assert.equal(wrong.handled, true);
    assert.match(wrong.handled ? wrong.text : '', /does not match/);
    assert.equal(runs, 0);
    assert.equal((await session.store.load(number, now)).state, 'ready');
    const matched = await handleConfirmation(number, `/confirm-action ${id.toUpperCase()}`, session.store, execute, now);
    assert.equal(matched.handled && matched.text, 'ran pr_merge');
    assert.equal(runs, 1);
    for (const word of ['yes', 'y', 'confirm', 'YES']) {
      await stageAction(number, { kind: 'pr_close', summary: 'close PR #3 on octo/demo', args: { repo: 'octo/demo', number: 3 } }, session.store, now);
      const done = await handleConfirmation(number, word, session.store, execute, now);
      assert.equal(done.handled && done.text, 'ran pr_close');
    }
    assert.equal(runs, 5);
  } finally { await session.close(); }
});

test('no and cancel drop the pending action and an expired one does not run', async () => {
  const session = await openStore();
  try {
    const now = 1_700_000_000_000;
    let runs = 0;
    const execute = async () => { runs += 1; return 'ran'; };
    await stageAction(number, { kind: 'delete_branch', summary: 'delete branch old on octo/demo', args: { repo: 'octo/demo', name: 'old' } }, session.store, now);
    const cancelled = await handleConfirmation(number, 'no', session.store, execute, now);
    assert.equal(cancelled.handled && cancelled.text, 'Cancelled. Nothing was changed.');
    assert.equal(runs, 0);
    assert.equal((await session.store.load(number, now)).state, 'none');
    const plain = await handleConfirmation(number, 'yes', session.store, execute, now);
    assert.equal(plain.handled, false);
    await stageAction(number, { kind: 'tag_delete', summary: 'delete tag v1 on octo/demo', args: { repo: 'octo/demo', tag: 'v1' } }, session.store, now);
    const dropped = await handleConfirmation(number, 'Cancel', session.store, execute, now);
    assert.equal(dropped.handled && dropped.text, 'Cancelled. Nothing was changed.');
    await stageAction(number, { kind: 'pr_merge', summary: 'merge PR #3 on octo/demo using merge', args: { repo: 'octo/demo', number: 3, method: 'merge' } }, session.store, now);
    const expired = await handleConfirmation(number, 'yes', session.store, execute, now + PENDING_MS);
    assert.equal(runs, 0);
    assert.equal(expired.handled, true);
    assert.match(expired.handled ? expired.text : '', /expired after 10 minutes/);
    assert.equal((await session.store.load(number, now + PENDING_MS)).state, 'none');
  } finally { await session.close(); }
});

test('gated action phrases include the repo, pull request, method, and file counts', () => {
  assert.equal(describeGatedAction('pr_merge', { repo: 'octo/demo', number: 3, method: 'squash' }), 'merge PR #3 on octo/demo using squash');
  assert.equal(describeGatedAction('pr_merge', { repo: 'octo/demo', number: 3, method: 'merge', sha: 'abc' }), 'merge PR #3 on octo/demo using merge at abc');
  assert.equal(describeGatedAction('pr_close', { repo: 'octo/demo', number: 8 }), 'close PR #8 on octo/demo');
  assert.equal(describeGatedAction('delete_branch', { repo: 'octo/demo', name: 'feature/x' }), 'delete branch feature/x on octo/demo');
  assert.equal(describeGatedAction('release_create', { repo: 'octo/demo', tag: 'v1.0', name: 'Version 1' }), 'create release v1.0 named "Version 1" on octo/demo');
  assert.equal(describeGatedAction('release_delete', { repo: 'octo/demo', id: 15 }), 'delete release 15 on octo/demo');
  assert.equal(describeGatedAction('tag_delete', { repo: 'octo/demo', tag: 'v1.0' }), 'delete tag v1.0 on octo/demo');
  assert.equal(describeGatedAction('pr_review', { repo: 'octo/demo', number: 3, event: 'APPROVE' }), 'approve PR #3 on octo/demo');
  assert.equal(describeGatedAction('issue_close', { repo: 'octo/demo', number: 4 }), 'close issue #4 on octo/demo');
  assert.equal(describeGatedAction('commit_files', { repo: 'octo/demo', branch: 'main', files: [{ path: 'gone.txt', additions: 0, deletions: 2 }] }), 'commit 1 file to main on octo/demo: gone.txt (+0/-2)');
  assert.deepEqual(lineDelta('a\nb\n', 'a\nc\n'), { additions: 1, deletions: 1 });
  assert.deepEqual(lineDelta('a\nb\n', null), { additions: 0, deletions: 2 });
  assert.deepEqual(lineDelta(null, 'hello\n'), { additions: 1, deletions: 0 });
});
