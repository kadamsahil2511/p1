import assert from 'node:assert/strict';
import test from 'node:test';
import { isRequestTooLarge, REQUEST_TOO_LARGE, runSizedAnswer } from './chat-budget.js';

const tooBig = Object.assign(new Error('qwen/qwen3.8-27b ITPM Limit 7000, Requested 9264'), { statusCode: 413, type: 'rate_limit_exceeded' });

test('a 413 retries once with the read bundle and no history', async () => {
  const calls: { apiKey: string; tools?: Record<string, unknown>; memory: boolean }[] = [];
  const read = { github_list_repos: { id: 'github_list_repos' } };
  const selected = { ...read, github_pr_merge: { id: 'github_pr_merge' } };
  const text = await runSizedAnswer({
    primaryKey: 'primary',
    backupKey: 'backup',
    tools: selected,
    readTools: read,
    call: async input => {
      calls.push(input);
      if (calls.length === 1) throw tooBig;
      return 'narrowed';
    },
  });
  assert.equal(isRequestTooLarge(tooBig), true);
  assert.equal(isRequestTooLarge(new Error('rate_limit_exceeded')), true);
  assert.equal(isRequestTooLarge(new Error('timeout')), false);
  assert.equal(text, 'narrowed');
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0], { apiKey: 'primary', tools: selected, memory: true });
  assert.deepEqual(calls[1], { apiKey: 'primary', tools: read, memory: false });

  const again = await runSizedAnswer({
    primaryKey: 'primary',
    backupKey: 'backup',
    tools: selected,
    readTools: read,
    call: async () => { throw tooBig; },
  });
  assert.equal(again, REQUEST_TOO_LARGE);
});

test('other model errors use the backup key and keep the selected tools', async () => {
  const calls: { apiKey: string; memory: boolean }[] = [];
  const text = await runSizedAnswer({
    primaryKey: 'primary',
    backupKey: 'backup',
    tools: { github_pr_merge: {} },
    readTools: { github_list_repos: {} },
    call: async ({ apiKey, memory }) => {
      calls.push({ apiKey, memory });
      if (apiKey === 'primary') throw new Error('timeout');
      return 'backup ok';
    },
  });
  assert.equal(text, 'backup ok');
  assert.deepEqual(calls, [{ apiKey: 'primary', memory: true }, { apiKey: 'backup', memory: true }]);
});
