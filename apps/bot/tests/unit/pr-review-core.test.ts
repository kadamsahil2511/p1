import assert from 'node:assert/strict';
import test from 'node:test';
import { createHmac } from 'node:crypto';
import { alreadyReviewed, lastReviewedSha, marker, numberPatch, parseFindings, parsePrLink, placeFindings, rightSideLines, ReviewQueue, summaryBody, verifySignature, whatsAppReview, commentBody } from '../../src/pr-review-core.js';

test('webhook signatures use HMAC SHA-256 and reject bad or missing headers', () => {
  const body = '{"zen":"ok"}';
  const good = `sha256=${createHmac('sha256', 'secret').update(body).digest('hex')}`;
  assert.equal(verifySignature('secret', body, good), true);
  assert.equal(verifySignature('secret', Buffer.from(body), good), true);
  assert.equal(verifySignature('other', body, good), false);
  assert.equal(verifySignature('secret', body + ' ', good), false);
  assert.equal(verifySignature('secret', body, undefined), false);
  assert.equal(verifySignature('secret', body, 'sha1=abc'), false);
  assert.equal(verifySignature('', body, good), false);
});

const patch = '@@ -1,3 +1,4 @@\n import os\n-x = 1\n+x = 2\n+password = "admin"\n print(x)\n@@ -20,2 +21,2 @@ def f():\n-    return 1\n+    return 2\n     pass';

test('maps diff hunks to valid right-side lines', () => {
  assert.deepEqual([...rightSideLines(patch)], [1, 2, 3, 4, 21, 22]);
  assert.match(numberPatch(patch), /\n   3 \+password = "admin"/);
  assert.match(numberPatch(patch), /\n     -x = 1/);
});

test('parses strict JSON findings, fenced JSON and objects, and falls back to null', () => {
  const list = parseFindings('<think>hmm</think>```json\n[{"path":"a.py","line":3,"severity":"Critical","title":"Hardcoded password","explanation":"Secret in code","suggestion":"Use env"}]\n```', 'a.py');
  assert.equal(list?.[0].severity, 'high');
  assert.equal(list?.[0].line, 3);
  assert.equal(parseFindings('{"findings":[{"title":"Style","severity":"nit","line":"2"}]}', 'b.py')?.[0].path, 'b.py');
  assert.deepEqual(parseFindings('[]', 'a.py'), []);
  assert.equal(parseFindings('Looks fine to me!', 'a.py'), null);
});

test('moves findings on lines outside the diff into the summary', () => {
  const findings = [
    { path: 'a.py', line: 3, severity: 'high' as const, title: 'Secret', explanation: 'e', suggestion: 's' },
    { path: 'a.py', line: 10, severity: 'low' as const, title: 'Far away', explanation: 'e', suggestion: '' },
    { path: 'b.py', line: 1, severity: 'medium' as const, title: 'Other file', explanation: 'e', suggestion: '' },
  ];
  const outcome = placeFindings(findings, new Map([['a.py', rightSideLines(patch)]]));
  assert.deepEqual(outcome.inline.map(f => f.title), ['Secret']);
  assert.deepEqual(outcome.summaryOnly.map(f => f.title), ['Far away', 'Other file']);
  const body = summaryBody({ sha: 'abc1234', files: ['a.py'], outcome, guidelines: ['SQL injection'], notes: [], incremental: false });
  assert.match(body, /1 high, 1 medium, 1 low/);
  assert.match(body, /Findings outside the diff/);
  assert.ok(body.endsWith(marker('abc1234')));
});

test('dedupe marker finds reviewed commits and the last reviewed sha', () => {
  const bodies = ['plain comment', `review ${marker('1111111')}`, `later ${marker('2222222')}`];
  assert.equal(alreadyReviewed(bodies, '2222222'), true);
  assert.equal(alreadyReviewed(bodies, '3333333'), false);
  assert.equal(alreadyReviewed(bodies, ''), false);
  assert.equal(lastReviewedSha(bodies), '2222222');
  assert.equal(lastReviewedSha(['nothing']), '');
});

test('redacts tokens from posted comments and WhatsApp reviews', () => {
  const token = 'ghp_' + 'a'.repeat(36);
  const finding = { path: 'a.py', line: 3, severity: 'high' as const, title: 'Token in code', explanation: `Found ${token}`, suggestion: `remove ${token}` };
  assert.doesNotMatch(commentBody(finding), /ghp_a{10}/);
  const text = whatsAppReview({ repo: 'o/r', number: 4, title: 'T', url: 'https://github.com/o/r/pull/4', findings: [finding], files: 1, posted: true });
  assert.doesNotMatch(text, /ghp_a{10}/);
  assert.match(text, /1\. a\.py:3 · HIGH · Token in code/);
  assert.match(text, /1 issue\(s\): 1 high/);
});

test('parses PR links and queues one review per repo, PR and sha', async () => {
  assert.deepEqual(parsePrLink('review https://github.com/octo/demo/pull/12 please'), { repo: 'octo/demo', number: 12 });
  assert.deepEqual(parsePrLink('octo/demo#5'), { repo: 'octo/demo', number: 5 });
  assert.equal(parsePrLink('nothing here'), null);
  const queue = new ReviewQueue();
  const order: string[] = [];
  let running = 0;
  const job = (name: string) => async () => { running++; assert.equal(running, 1); await new Promise(r => setTimeout(r, 5)); order.push(name); running--; };
  assert.equal(queue.enqueue('o/r#1@a', job('a')), true);
  assert.equal(queue.enqueue('o/r#1@a', job('dup')), false);
  assert.equal(queue.enqueue('o/r#1@b', job('b')), true);
  await queue.idle();
  assert.deepEqual(order, ['a', 'b']);
});
