import assert from 'node:assert/strict';
import test from 'node:test';
import {
  applyFix, emptyFixReply, githubTools, oneLineSummary, parseFixCommand, pendingSha, prepareFix, runApply, stageFixCommand, STALE_FIX, storePending,
  type GitFile, type PendingFix,
} from '../../src/codegenius-github.js';
import { assessFixDiff, clipUserText, FIX_TOO_LARGE, parseReview, redactSecrets } from '../../src/logic.js';

async function peek(fixes: { peekFix?: (number?: string, now?: number) => Promise<PendingFix | null> }): Promise<PendingFix | null> {
  if (!fixes.peekFix) throw new Error('expected peek');
  return fixes.peekFix();
}

function memoryFixes(initial?: PendingFix, options?: { peek?: boolean; dropSha?: boolean }) {
  let current = initial ?? null;
  const peek = options?.peek !== false;
  return {
    saved: [] as PendingFix[],
    takes: 0,
    async saveFix(_number: string, fix: PendingFix) {
      const copy = { ...fix, titles: [...fix.titles] };
      if (options?.dropSha) delete copy.sha;
      current = copy;
      this.saved.push(copy);
    },
    async takeFix() { this.takes++; const fix = current; current = null; return fix; },
    async cancelFix() { const had = !!current; current = null; return had; },
    ...(peek ? { async peekFix() { return current; } } : {}),
  };
}

const keys = { primaryKey: 'primary', backupKey: '' };
const number = '919876543210';

function sourceFile(content: string, sha = 'abc123def4567890aaaa'): GitFile {
  return { repo: 'octo/demo', path: 'app.py', ref: '', type: 'file', sha, size: content.length, content };
}

function reply(code: string, notes = '- Low: naming'): string {
  const body = code.endsWith('\n') ? code : `${code}\n`;
  return `SUMMARY: use a clearer name\nNOTES:\n${notes}\n\`\`\`python\n${body}\`\`\``;
}

function lines(count: number, text: string): string {
  return Array.from({ length: count }, () => text).join('\n');
}

const fix: PendingFix = {
  id: 'ab12cd34', repo: 'octo/demo', path: 'app.py', content: 'print(1)\n', summary: 'fix query', notes: '', titles: [], expires: Date.now() + 60_000, sha: 'abc123',
};

test('apply keeps the pending fix when GitHub fails and does not echo a token', async () => {
  const fixes = memoryFixes(fix);
  const token = 'ghp_abcdefghijklmnopqrstuvwxyz0123';
  const missing = await runApply(number, null, fixes, async () => ({ url: 'u', branch: 'b' }));
  assert.match(missing.text, /not linked/);
  assert.equal(fixes.saved.length, 0);
  assert.equal(fixes.takes, 0);
  const failed = await runApply(number, token, fixes, async () => { throw new Error(`GitHub refused ${token}`); }, fix.id);
  assert.equal(failed.opened, false);
  assert.doesNotMatch(failed.text, /ghp_/);
  assert.match(failed.text, /still pending/);
  assert.match(failed.text, new RegExp(`/apply ${fix.id}`));
  assert.equal((await peek(fixes))?.id, fix.id);
  const opened = await runApply(number, token, fixes, async saved => ({ url: 'https://github.com/octo/demo/pull/9', branch: `codegenius/fix-${saved.id}` }), fix.id);
  assert.equal(opened.opened, true);
  assert.match(opened.text, /pull\/9/);
  assert.equal(await peek(fixes), null);
});

test('apply requires the preview id and deletes the pending fix only when it matches', async () => {
  const fixes = memoryFixes(fix);
  let opened = false;
  const open = async () => { opened = true; return { url: 'u', branch: 'b' }; };
  const bare = await runApply(number, 'token', fixes, open, '');
  assert.match(bare.text, /\/apply <id>/);
  assert.match(bare.text, new RegExp(fix.id));
  assert.equal(fixes.takes, 0);
  const wrong = await runApply(number, 'token', fixes, open, 'ffffffff');
  assert.equal(opened, false);
  assert.match(wrong.text, new RegExp(`/apply ${fix.id}`));
  assert.match(wrong.text, /kept/);
  assert.equal(fixes.takes, 0);
  assert.equal((await peek(fixes))?.id, fix.id);
  const upper = await runApply(number, 'token', fixes, open, 'AB12CD34');
  assert.equal(upper.opened, true);
  assert.equal(await peek(fixes), null);
});

test('a store without peek restores a pending fix when the apply id does not match', async () => {
  const fixes = memoryFixes(fix, { peek: false });
  const result = await runApply(number, 'token', fixes, async () => ({ url: 'u', branch: 'b' }), 'ffffffff');
  assert.match(result.text, /kept/);
  assert.equal(fixes.takes, 2);
  const still = await fixes.takeFix();
  assert.equal(still?.id, fix.id);
});

test('a failed apply does not put back a fix that a later stage replaced', async () => {
  const fixes = memoryFixes();
  const first = await prepareFix(number, sourceFile('print(0)\n'), 'rename it', keys, fixes, {
    generate: async () => reply('print(1)\n'),
    matches: async () => [],
  });
  const oldId = /Reply \/apply ([a-f0-9]{8})/.exec(first)?.[1] ?? '';
  const result = await runApply(number, 'token', fixes, async () => {
    await prepareFix(number, sourceFile('print(0)\n', 'abc123def4567890aaaa'), 'rename it again', keys, fixes, {
      generate: async () => reply('print(2)\n'),
      matches: async () => [],
    });
    throw new Error('GitHub refused');
  }, oldId);
  assert.equal(result.opened, false);
  const pending = await peek(fixes);
  assert.ok(pending);
  assert.notEqual(pending?.id, oldId);
  assert.match(pending?.content ?? '', /print\(2\)/);
});

test('a later fix says it replaced the preview and shows the new id', async () => {
  const fixes = memoryFixes();
  const deps = {
    generate: async () => reply('print(1)\n'),
    matches: async () => [{ id: 'g1', kind: 'guideline', title: 'Naming', language: 'python', text: 'Use clear names.' }],
  };
  const first = await prepareFix(number, sourceFile('print(0)\n'), 'rename it', keys, fixes, deps);
  const oldId = /Reply \/apply ([a-f0-9]{8})/.exec(first)?.[1] ?? '';
  const second = await prepareFix(number, sourceFile('print(0)\n'), 'rename it', keys, fixes, {
    ...deps,
    generate: async () => reply('print(2)\n'),
  });
  const newId = /The new id is ([a-f0-9]{8})/.exec(second)?.[1] ?? '';
  assert.match(second, new RegExp(`replaced pending fix ${oldId}`));
  assert.equal((await peek(fixes))?.id, newId);
  assert.notEqual(newId, oldId);
  let opened = false;
  const missed = await runApply(number, 'token', fixes, async () => { opened = true; return { url: 'u', branch: 'b' }; }, oldId);
  assert.equal(opened, false);
  assert.match(missed.text, new RegExp(`/apply ${newId}`));
  assert.equal((await peek(fixes))?.id, newId);
});

test('oversized diffs are not staged and a full preview includes the file and counts', async () => {
  const fixes = memoryFixes(fix);
  const huge = await prepareFix(number, sourceFile(`${lines(30, 'a')}\n`), 'rewrite', keys, fixes, {
    generate: async () => reply(`${lines(30, 'b')}\n`),
    matches: async () => [],
  });
  assert.equal(huge, FIX_TOO_LARGE);
  assert.equal((await peek(fixes))?.id, fix.id);
  assert.equal(assessFixDiff(lines(30, 'a'), lines(30, 'b')).status, 'too-large');
  const boundary = assessFixDiff(lines(29, 'a'), lines(30, 'b'));
  assert.equal(boundary.status, 'ok');
  if (boundary.status === 'ok') assert.equal(boundary.lines, 60);
  const preview = await prepareFix(number, sourceFile('print(0)\n'), 'rename it', keys, memoryFixes(), {
    generate: async () => reply('print(1)\n'),
    matches: async () => [],
  });
  assert.match(preview, /app\.py \(\+1\/-1\)/);
  assert.match(preview, /- print\(0\)/);
  assert.match(preview, /\+ print\(1\)/);
  assert.doesNotMatch(preview, /more diff lines/);
  assert.match(preview, /Reply \/apply [a-f0-9]{8}/);
});

test('fix staging uses only the parsed path and clips the instruction', async () => {
  const fixes = memoryFixes();
  let seen: string[] = [];
  let asked = '';
  const parsed = parseFixCommand(`octo/demo src/app.py ${'i'.repeat(600)}`);
  assert.equal(parsed?.path, 'src/app.py');
  assert.equal(parsed?.instruction, 'i'.repeat(500));
  const text = await stageFixCommand(number, `octo/demo src/app.py also edit secrets.py ${'i'.repeat(600)}`, 'token', keys, fixes, async (_token, repo, path, ref) => {
    seen = [repo, path, ref];
    return { ...sourceFile('print(0)\n'), repo: 'nope/nope', path: 'OTHER.py' };
  }, {
    generate: async prompt => { asked = prompt; return reply('print(1)\n'); },
    matches: async () => [],
  });
  assert.deepEqual(seen, ['octo/demo', 'src/app.py', '']);
  assert.match(text, /src\/app\.py \(\+1\/-1\)/);
  assert.equal((await peek(fixes))?.path, 'src/app.py');
  assert.equal(asked.includes('i'.repeat(501)), false);
  assert.match(asked, /User instruction: also edit secrets\.py i{20,}/);
  assert.equal(clipUserText('q'.repeat(600)).length, 500);
  const review = parseReview(`/review ${'q'.repeat(600)}\n\`\`\`python\nprint(1)\n\`\`\``);
  assert.equal(review?.question.length, 500);
  const linked = parseFixCommand('https://github.com/octo/demo/blob/dev/src/a.ts tighten the check');
  assert.deepEqual(linked, { repo: 'octo/demo', path: 'src/a.ts', ref: 'dev', instruction: 'tighten the check' });
  assert.equal(parseFixCommand('octo/demo'), null);
  assert.match(emptyFixReply('') ?? '', /Example: \/fix octo\/demo src\/app.py/);
  assert.match(emptyFixReply('   ') ?? '', /Or just ask:/);
  assert.equal(emptyFixReply('octo/demo src/app.py'), null);
  const directory = await stageFixCommand(number, 'octo/demo src', 'token', keys, fixes, async () => ({ repo: 'octo/demo', path: 'src', type: 'dir', entries: [] }));
  assert.match(directory, /directory/);
});

test('review notes and the pull request body drop spaced github tokens', async () => {
  const body = 'abcdefghijklmnopqrstuvwxyz0123';
  const spaced = `g h p _ ${body.split('').join(' ')}`;
  const pat = `github _ pat _ ${'11ABCDEFG0123456789_abcdefghijkl'.split('').join(' ')}`;
  assert.equal(redactSecrets(`see ${spaced}. Keep this sentence.`), 'see [redacted]. Keep this sentence.');
  assert.equal(redactSecrets(`token ${pat}. end`), 'token [redacted]. end');
  assert.doesNotMatch(redactSecrets(`ghp_${' '.repeat(500)}${body}`), /ghp_|abcdefghijklmnopqrstuvwxyz0123/);
  for (const prefix of ['gho_', 'ghu_', 'ghs_', 'ghr_']) {
    assert.equal(redactSecrets(`${prefix.split('').join(' ')} ${body.split('').join(' ')}`), '[redacted]');
  }
  assert.equal(redactSecrets('the github page'), 'the github page');
  const summary = oneLineSummary(`use a clearer name\n${spaced}`);
  assert.equal(summary.includes('\n'), false);
  assert.doesNotMatch(summary, /ghp_/);
  assert.match(summary, /\[redacted\]/);
  const fixes = memoryFixes();
  await prepareFix(number, sourceFile('print(0)\n'), 'rename it', keys, fixes, {
    generate: async () => reply('print(1)\n', `- High: leaked ${spaced}`),
    matches: async () => [],
  });
  const pending = await peek(fixes);
  assert.doesNotMatch(pending?.notes ?? '', /ghp_|abcdefghijklmnopqrstuvwxyz0123/);
  assert.match(pending?.notes ?? '', /\[redacted\]/);
  assert.equal(pending?.summary.includes('\n'), false);
});

test('apply stores the file sha and aborts when the default branch copy changed', async () => {
  const fixes = memoryFixes(undefined, { dropSha: true });
  await prepareFix(number, sourceFile('print(0)\n', 'bbbbbbbbbbbbbbbbbbbb'), 'rename it', keys, fixes, {
    generate: async () => reply('print(1)\n'),
    matches: async () => [],
  });
  const pending = await peek(fixes);
  assert.ok(pending);
  assert.equal(pending?.sha, undefined);
  assert.equal(pendingSha(pending ?? { titles: [] }), 'bbbbbbbbbbbbbbbbbbbb');
  assert.ok(pending?.titles.some(title => title === 'codegenius-file-sha:bbbbbbbbbbbbbbbbbbbb'));
  let ref = 'unset';
  await assert.rejects(
    () => applyFix(pending as PendingFix, 'token', async (_token, _repo, _path, seen) => {
      ref = seen;
      return { ...sourceFile('print(0)\n'), sha: 'cccccccccccccccccccc' };
    }),
    (error: Error) => error.message === STALE_FIX,
  );
  assert.equal(ref, '');
  const stale = await runApply(number, 'token', fixes, async () => { throw new Error(STALE_FIX); }, pending?.id);
  assert.equal(stale.text, STALE_FIX);
  assert.equal((await peek(fixes))?.id, pending?.id);
  await assert.rejects(
    () => applyFix({ ...(pending as PendingFix), sha: 'bbbbbbbbbbbbbbbbbbbb' }, 'token', async () => ({ repo: 'octo/demo', path: 'app.py', type: 'dir', entries: [] })),
    (error: Error) => error.message === STALE_FIX,
  );
});

test('chat tools cannot stage a fix', () => {
  const tools = githubTools(number, 'token', keys, memoryFixes());
  assert.deepEqual(Object.keys(tools).sort(), ['github_read_file', 'github_review_pr', 'review_code']);
});

test('an unchanged file and a file over the size cap are not staged', async () => {
  const fixes = memoryFixes();
  const same = await prepareFix(number, sourceFile('print(0)\n'), 'rename it', keys, fixes, {
    generate: async () => reply('print(0)\n'),
    matches: async () => [],
  });
  assert.match(same, /No changes/);
  assert.equal(fixes.saved.length, 0);
  let generated = false;
  const capped = await prepareFix(number, sourceFile(`${'x'.repeat(15001)}`), 'rename it', keys, fixes, {
    generate: async () => { generated = true; return reply('y'); },
    matches: async () => [],
  });
  assert.equal(generated, false);
  assert.match(capped, /15,000/);
  assert.equal(fixes.saved.length, 0);
  const stored = await storePending(number, { repo: 'octo/demo', path: 'app.py', content: 'x', summary: 's', notes: '', titles: ['Naming'], sha: 'abc' }, fixes);
  assert.equal(stored.sha, 'abc');
  assert.deepEqual(stored.titles.filter(title => !title.startsWith('codegenius-file-sha:')), ['Naming']);
});
