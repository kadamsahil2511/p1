import assert from 'node:assert/strict';
import test from 'node:test';
import { runApply, type PendingFix } from './codegenius-github.js';

function memoryFixes(initial?: PendingFix) {
  let current = initial ?? null;
  return {
    saved: [] as PendingFix[],
    async saveFix(_number: string, fix: PendingFix) { current = fix; this.saved.push(fix); },
    async takeFix() { const fix = current; current = null; return fix; },
    async cancelFix() { const had = !!current; current = null; return had; },
  };
}

const fix: PendingFix = { id: 'ab12cd34', repo: 'octo/demo', path: 'app.py', content: 'print(1)\n', summary: 'fix query', notes: '', titles: [], expires: Date.now() + 60_000 };

test('apply keeps the pending fix when GitHub fails and does not echo a token', async () => {
  const fixes = memoryFixes(fix);
  const token = 'ghp_abcdefghijklmnopqrstuvwxyz0123';
  const missing = await runApply('919876543210', null, fixes, async () => ({ url: 'u', branch: 'b' }));
  assert.match(missing.text, /not linked/);
  assert.equal(fixes.saved.length, 0);
  const failed = await runApply('919876543210', token, fixes, async () => { throw new Error(`GitHub refused ${token}`); });
  assert.equal(failed.opened, false);
  assert.doesNotMatch(failed.text, /ghp_/);
  assert.match(failed.text, /still pending/);
  assert.equal(fixes.saved[0]?.id, 'ab12cd34');
  const opened = await runApply('919876543210', token, fixes, async saved => ({ url: 'https://github.com/octo/demo/pull/9', branch: `codegenius/fix-${saved.id}` }));
  assert.equal(opened.opened, true);
  assert.match(opened.text, /pull\/9/);
});
