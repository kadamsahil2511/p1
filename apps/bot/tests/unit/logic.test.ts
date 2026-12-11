import assert from 'node:assert/strict';
import test from 'node:test';
import { parseIncoming, selectNew, formatDigest, whatsAppText, evolutionIsOpen, isWebhookPath, firstLink, allowWebRead, looksLikeCode, parseReview, guessLanguage, parseRepoTarget, looksLikeGithubToken, diffPreview, parseFixReply, redactSecrets, splitWhatsAppText } from '../../src/logic.js';

test('finds the first link and removes WhatsApp punctuation around it', () => {
  assert.equal(firstLink('Read this (https://example.com/story?q=1).'), 'https://example.com/story?q=1');
  assert.equal(firstLink('No link here'), null);
});

test('limits shared Firecrawl reads for each registered number', () => {
  const reads = new Map<string, { started: number; count: number }>();
  for (let i = 0; i < 5; i++) assert.equal(allowWebRead(reads, 'one', 1000), true);
  assert.equal(allowWebRead(reads, 'one', 1000), false);
  assert.equal(allowWebRead(reads, 'two', 1000), true);
  assert.equal(allowWebRead(reads, 'one', 3_601_000), true);
});

test('accepts Evolution event webhook paths with the configured secret', () => {
  assert.equal(isWebhookPath('/webhook/secret', 'secret'), true);
  assert.equal(isWebhookPath('/webhook/secret/messages-upsert', 'secret'), true);
  assert.equal(isWebhookPath('/webhook/secret/connection-update', 'secret'), true);
  assert.equal(isWebhookPath('/webhook/wrong/messages-upsert', 'secret'), false);
  assert.equal(isWebhookPath('/webhook/secret-extra/messages-upsert', 'secret'), false);
});

test('digest waits for a connected WhatsApp instance', () => {
  assert.equal(evolutionIsOpen({ instance: { state: 'connecting' } }), false);
  assert.equal(evolutionIsOpen({ instance: { state: 'open' } }), true);
  assert.equal(evolutionIsOpen({}), false);
});

test('only an inbound direct owner message is accepted', () => {
  const base = { instance: 'p1', event: 'messages.upsert', data: { key: { id: 'm1', remoteJid: '919876543210@s.whatsapp.net', fromMe: false }, message: { conversation: 'hello' } } };
  assert.deepEqual(parseIncoming(base, '919876543210', 'p1'), { id: 'm1', number: '919876543210', text: 'hello' });
  assert.deepEqual(parseIncoming(base, undefined, 'p1'), { id: 'm1', number: '919876543210', text: 'hello' });
  assert.equal(parseIncoming(base, '919876543211'), null);
  assert.equal(parseIncoming(base, '919876543210', 'wrong-instance'), null);
  assert.deepEqual(parseIncoming({ ...base, data: { ...base.data, key: { ...base.data.key, remoteJid: 'lid-number@lid', remoteJidAlt: '919876543210@s.whatsapp.net' } } }, '919876543210'), { id: 'm1', number: '919876543210', text: 'hello' });
  assert.equal(parseIncoming({ ...base, data: { ...base.data, key: { ...base.data.key, fromMe: true } } }, '919876543210'), null);
  assert.equal(parseIncoming({ ...base, data: { ...base.data, key: { ...base.data.key, remoteJid: '123@g.us' } } }, '919876543210'), null);
});

test('delivery ledger filters repeated URLs and titles', () => {
  const articles = [{ title: 'A substantial headline about chips', url: 'https://a', source: 'A', published: '2026-10-30', text: '' }, { title: 'New chip launch', url: 'https://b', source: 'B', published: '2026-10-30', text: '' }];
  assert.deepEqual(selectNew(articles, [{ title: articles[0].title, url: 'https://old' }], '2026-10-30'), [articles[1]]);
  assert.match(formatDigest('2026-10-30', [{ title: 'New chip', summary: 'Faster model.', url: 'https://b', source: 'B' }]), /\*1\. New chip\*\nFaster model\.\nB · https:\/\/b/);
});

test('digest excludes old articles and repeats within one batch', () => {
  const base = { title: 'Company releases faster AI chip', url: 'https://a', source: 'A', published: '2026-10-30', text: '' };
  assert.deepEqual(selectNew([{ ...base, published: '2026-10-01' }, base, { ...base, url: 'https://b' }], [], '2026-10-30'), [base]);
});

test('converts model Markdown to WhatsApp syntax', () => {
  assert.equal(whatsAppText('**Headline** [Read](https://example.com)'), '*Headline* Read: https://example.com');
});

test('routes fenced or obvious code to CodeGenius review', () => {
  assert.equal(looksLikeCode('```py\nprint(1)\n```'), true);
  assert.equal(looksLikeCode('def login(user):\n    q = "SELECT * FROM users WHERE name=" + user\n    return db.execute(q)'), true);
  assert.equal(looksLikeCode('What is new in AI today?'), false);
  assert.equal(looksLikeCode('Hi there\nhow are you\nsee you soon'), false);
});

test('parses /review commands and fenced code', () => {
  const fenced = parseReview('/review is this safe?\n```python\nPASSWORD = "admin123"\n```');
  assert.deepEqual(fenced, { code: 'PASSWORD = "admin123"', language: 'python', question: 'is this safe?' });
  const plain = parseReview('/review const x = a == b;');
  assert.equal(plain?.code, 'const x = a == b;');
  assert.equal(plain?.language, 'javascript');
  assert.equal(parseReview('/review'), null);
  assert.equal(guessLanguage('public static void main(String[] a) {}'), 'java');
});

test('parses GitHub repo, file, PR shorthand and PR links', () => {
  assert.deepEqual(parseRepoTarget('octo/demo src/app.py dev'), { repo: 'octo/demo', path: 'src/app.py', ref: 'dev' });
  assert.deepEqual(parseRepoTarget('octo/demo'), { repo: 'octo/demo', path: '', ref: '' });
  assert.equal(parseRepoTarget('octo/demo#12')?.pr, 12);
  assert.deepEqual(parseRepoTarget('https://github.com/octo/demo/pull/34/files'), { repo: 'octo/demo', path: '', ref: '', pr: 34 });
  assert.deepEqual(parseRepoTarget('https://github.com/octo/demo/blob/main/src/a.ts'), { repo: 'octo/demo', path: 'src/a.ts', ref: 'main' });
  assert.equal(parseRepoTarget('hello there'), null);
});

test('spots GitHub tokens, builds diff previews and parses fix replies', () => {
  assert.equal(looksLikeGithubToken('my token ghp_abcdefghijklmnopqrstuvwxyz0123'), true);
  assert.equal(looksLikeGithubToken('github_pat_11ABCDEFG0123456789_abcdefghijkl'), true);
  assert.equal(looksLikeGithubToken('the github page'), false);
  assert.equal(diffPreview('a\nb\nc', 'a\nB\nc'), '@@ line 2 @@\n- b\n+ B');
  assert.equal(diffPreview('same', 'same'), 'No changes.');
  const fix = parseFixReply('SUMMARY: use parameterized sql query\nNOTES:\n- High: injection\n```python\nx = 1\n```');
  assert.deepEqual(fix, { summary: 'use parameterized sql query', code: 'x = 1\n' });
  assert.equal(parseFixReply('no code here'), null);
});

test('redacts pasted tokens and splits long WhatsApp replies', () => {
  const token = 'ghp_abcdefghijklmnopqrstuvwxyz0123';
  assert.equal(redactSecrets(`failed ${token} Bearer ${token}`), 'failed [redacted] Bearer [redacted]');
  assert.equal(redactSecrets('github_pat_11ABCDEFG0123456789_abcdefghijkl'), '[redacted]');
  assert.deepEqual(splitWhatsAppText('short'), ['short']);
  const long = `${'para one.\n\n'.repeat(800)}end`;
  const parts = splitWhatsAppText(long);
  assert.ok(parts.length > 1 && parts.length <= 4);
  assert.ok(parts.every(part => part.length <= 4000));
  assert.match(parts[0], /\(1\//);
  const line = 'x'.repeat(20000);
  const chunks = splitWhatsAppText(line);
  assert.ok(chunks.every(part => part.length <= 4000));
  assert.match(chunks.at(-1) ?? '', /shortened/);
});
