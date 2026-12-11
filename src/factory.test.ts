import assert from 'node:assert/strict';
import test from 'node:test';
import { runFactory, shouldTriggerFactory, type FactoryDeps, type FactoryFinding, type FactoryOps } from './factory.js';
import {
  CI_MAX_CHECKS, CI_POLL_MS, CI_TIMEOUT_MS, MAX_FILE_BYTES, MAX_FIX_ROUNDS, branchName, checkPath, ciSettled, ciWaitMs,
  clipText, indexTree, parseChangeSet, parsePlan, pullRequestBody, shouldFix, slugify, validateChanges,
} from './factory-core.js';

const planReply = JSON.stringify({
  files_to_read: ['src/app.ts'],
  plan_steps: ['Read the handler', 'Add ping()'],
  files_to_change: ['src/app.ts'],
});

const ping = "export function ping() {\n  return 'pong';\n}\n";
const typedPing = "export function ping(): string {\n  return 'pong';\n}\n";

const implementReply = JSON.stringify({
  files: [{ path: 'src/app.ts', content: ping }],
  commit_message: 'add a ping handler',
  pr_title: 'Add a ping handler',
  pr_body: 'Adds ping() for the issue.',
});

const fixReply = JSON.stringify({
  files: [{ path: 'src/app.ts', content: typedPing }],
  commit_message: 'type the ping return value',
  pr_title: '',
  pr_body: '',
});

const fixAgain = JSON.stringify({
  files: [{ path: 'src/app.ts', content: "export function ping(): string {\n  return 'pong'; // stable\n}\n" }],
  commit_message: 'keep the ping return type',
  pr_title: '',
  pr_body: '',
});

const medium: FactoryFinding = { path: 'src/app.ts', line: 1, severity: 'medium', title: 'Name the return type', suggestion: 'Add a string return type' };
const high: FactoryFinding = { path: 'src/app.ts', line: 1, severity: 'high', title: 'Return can throw', suggestion: 'Return a string' };
const low: FactoryFinding = { path: 'src/app.ts', line: 2, severity: 'low', title: 'Quote style', suggestion: 'Use single quotes' };

type Call = { name: string; args: unknown[] };

function harness(options: {
  findings?: FactoryFinding[][];
  replies?: string[];
  checks?: () => { state: string; sha?: string };
  issueGet?: () => Promise<{ number: number; title: string; body: string }>;
} = {}) {
  const calls: Call[] = [];
  const prompts: string[] = [];
  const record = (name: string, args: unknown[]) => { calls.push({ name, args }); };
  const replies = options.replies ?? [];
  const batches = options.findings ?? [[]];
  let replyIndex = 0;
  let reviewIndex = 0;
  const ops: FactoryOps = {
    async issue_get(repo, number) {
      record('issue_get', [repo, number]);
      if (options.issueGet) return options.issueGet();
      return { number, title: 'Add a ping handler', body: 'Add ping() in src/app.ts so callers can check the process.' };
    },
    async issue_comment(repo, number, body) { record('issue_comment', [repo, number, body]); },
    async get_default_branch(repo) { record('get_default_branch', [repo]); return 'main'; },
    async get_tree(repo, ref) {
      record('get_tree', [repo, ref]);
      return [
        { path: 'src', type: 'tree' },
        { path: 'src/app.ts', type: 'blob', size: 40 },
        { path: 'README.md', type: 'blob', size: 12 },
        { path: '.github/workflows/ci.yml', type: 'blob', size: 30 },
      ];
    },
    async read_files(repo, paths, ref) {
      record('read_files', [repo, paths, ref]);
      return paths.map(path => ({ path, content: `export const name = ${JSON.stringify(path)};\n` }));
    },
    async create_branch(repo, name, from) { record('create_branch', [repo, name, from]); },
    async commit_files(repo, branch, message, files, base) {
      const sha = `sha${calls.filter(call => call.name === 'commit_files').length + 1}`;
      record('commit_files', [repo, branch, message, files, base]);
      return { sha };
    },
    async pr_open(repo, head, base, title, body) {
      record('pr_open', [repo, head, base, title, body]);
      return { number: 42, url: 'https://github.com/acme/app/pull/42' };
    },
    async pr_get(repo, number) {
      record('pr_get', [repo, number]);
      const commits = calls.filter(call => call.name === 'commit_files').length;
      return { number, url: 'https://github.com/acme/app/pull/42', head_sha: `sha${commits}` };
    },
    async checks(repo, ref) {
      record('checks', [repo, ref]);
      return options.checks ? options.checks() : { state: 'success' };
    },
    async compare(repo, base, head) {
      record('compare', [repo, base, head]);
      return { files: [{ filename: 'src/app.ts' }] };
    },
  };
  const deps: FactoryDeps = {
    ops: Object.assign(ops, { async merge() { record('merge', []); } }),
    async llm(prompt, opts) {
      prompts.push(prompt);
      record('llm', [opts]);
      const reply = replies[replyIndex++];
      if (reply == null) throw new Error(`unexpected reply request ${replyIndex}`);
      return reply;
    },
    async review(repo, pr) {
      record('review', [repo, pr]);
      const batch = batches[Math.min(reviewIndex, batches.length - 1)] ?? [];
      reviewIndex += 1;
      if (reviewIndex > 5) throw new Error('too many reviews');
      return { findings: batch };
    },
    async notify(text) { record('notify', [text]); },
    async stageMerge(summary, args) {
      record('stageMerge', [summary, args]);
      return `Reply YES to squash-merge ${args.repo}#${args.number}`;
    },
    async sleep(ms) {
      record('sleep', [ms]);
      if (calls.filter(call => call.name === 'sleep').length > 20) throw new Error('too many waits');
    },
    log(stage, data) { record('log', [stage, data]); },
  };
  return { calls, prompts, deps };
}

function names(calls: Call[]): string[] {
  return calls.map(call => call.name);
}

function assertNeverMerges(calls: Call[], base: string) {
  assert.equal(calls.filter(call => call.name === 'merge').length, 0);
  for (const call of calls) {
    if (call.name === 'create_branch') {
      assert.notEqual(call.args[1], base);
      assert.match(String(call.args[1]), /^factory\/issue-\d+-/);
      assert.equal(call.args[2], base);
    }
    if (call.name === 'commit_files') {
      assert.notEqual(call.args[1], base);
      assert.match(String(call.args[1]), /^factory\/issue-\d+-/);
      assert.equal(call.args[4], base);
    }
    if (call.name === 'pr_open') {
      assert.match(String(call.args[1]), /^factory\/issue-\d+-/);
      assert.equal(call.args[2], base);
      assert.notEqual(call.args[1], call.args[2]);
    }
  }
}

test('happy path plans, commits, fixes one review, and asks before merge', { timeout: 5000 }, async () => {
  const { calls, prompts, deps } = harness({ findings: [[medium], []], replies: [planReply, implementReply, fixReply] });
  const result = await runFactory(deps, { repo: 'acme/app', issue: 7 });

  assert.equal(result.branch, 'factory/issue-7-add-a-ping-handler');
  assert.deepEqual(result.pr, { number: 42, url: 'https://github.com/acme/app/pull/42' });
  assert.equal(result.rounds, 1);
  assert.deepEqual(result.findings_remaining, []);
  assert.deepEqual(result.ci, { state: 'success', sha: 'sha2' });

  assert.deepEqual(names(calls).filter(name => ['commit_files', 'pr_open', 'review', 'pr_get', 'checks', 'compare', 'notify', 'stageMerge'].includes(name)), [
    'commit_files', 'pr_open', 'review', 'commit_files', 'review', 'pr_get', 'checks', 'compare', 'notify', 'stageMerge', 'notify',
  ]);
  assert.equal(calls.filter(call => call.name === 'get_default_branch').length, 1);
  assert.equal(calls.filter(call => call.name === 'pr_open').length, 1);
  assert.equal(calls.filter(call => call.name === 'llm').length, 3);
  assert.deepEqual(calls.find(call => call.name === 'llm')?.args[0], { json: true });
  assert.deepEqual(calls.find(call => call.name === 'read_files')?.args[1], ['src/app.ts']);
  assert.equal(calls.find(call => call.name === 'read_files')?.args[2], 'main');
  assert.ok(names(calls).indexOf('issue_comment') < names(calls).indexOf('create_branch'));
  assert.ok(names(calls).indexOf('create_branch') < names(calls).indexOf('commit_files'));

  const plan = String(calls.find(call => call.name === 'issue_comment')?.args[2]);
  assert.equal(calls.find(call => call.name === 'issue_comment')?.args[1], 7);
  assert.match(plan, /## Plan/);
  assert.match(plan, /### Files/);
  assert.match(plan, /### Steps/);
  assert.match(plan, /src\/app\.ts/);
  assert.match(plan, /1\. Read the handler/);
  assert.match(plan, /CodeGenius/);

  const opened = calls.find(call => call.name === 'pr_open');
  assert.equal(opened?.args[3], 'Add a ping handler');
  const body = String(opened?.args[4]);
  assert.equal(body.match(/Closes #7/g)?.length, 1);
  assert.match(body, /### Files/);
  assert.match(body, /src\/app\.ts/);
  assert.match(body, /Adds ping\(\)/);
  assert.match(body, /CodeGenius/);

  const commits = calls.filter(call => call.name === 'commit_files');
  assert.equal(commits[0]?.args[2], 'add a ping handler');
  assert.match(JSON.stringify(commits[0]?.args[3]), /export function ping\(\)/);
  assert.match(JSON.stringify(commits[1]?.args[3]), /: string/);

  const prNotes = calls.filter(call => call.name === 'issue_comment' && call.args[1] === 42).map(call => String(call.args[2]));
  assert.ok(prNotes.some(note => note.includes('Opened')));
  assert.ok(prNotes.some(note => note.includes('Review 1') && note.includes('Name the return type')));
  assert.ok(prNotes.some(note => note.includes('Pushed fix 1')));
  assert.ok(prNotes.some(note => note.includes('Review 2')));
  assert.ok(prNotes.some(note => /CI for sha2: success/.test(note)));

  const fixPrompt = prompts.find(prompt => prompt.includes('CodeGenius fix'));
  assert.match(fixPrompt ?? '', /Name the return type/);
  assert.match(fixPrompt ?? '', /===== FILE src\/app\.ts =====/);
  assert.match(fixPrompt ?? '', /export function ping\(\)/);

  const notes = calls.filter(call => call.name === 'notify').map(call => String(call.args[0]));
  assert.equal(notes.length, 2);
  assert.match(notes[0], /https:\/\/github\.com\/acme\/app\/pull\/42/);
  assert.match(notes[0], /factory\/issue-7-add-a-ping-handler/);
  assert.match(notes[0], /src\/app\.ts/);
  assert.match(notes[0], /Round 1: 0 high, 1 medium, 0 low/);
  assert.match(notes[0], /Round 2: 0 high, 0 medium, 0 low/);
  assert.match(notes[0], /Name the return type/);
  assert.match(notes[0], /\*CI\* success \(sha2\)/);
  assert.doesNotMatch(notes[0], /merged/i);
  assert.equal(notes[1], 'Reply YES to squash-merge acme/app#42');
  assert.deepEqual(calls.find(call => call.name === 'stageMerge')?.args[1], { repo: 'acme/app', number: 42, method: 'squash' });
  assert.match(String(calls.find(call => call.name === 'stageMerge')?.args[0]), /pull\/42/);
  assert.equal(calls.filter(call => call.name === 'checks').length, 1);
  assert.equal(calls.filter(call => call.name === 'sleep').length, 0);
  assertNeverMerges(calls, 'main');
});

test('fix rounds stop at 2', { timeout: 5000 }, async () => {
  assert.equal(MAX_FIX_ROUNDS, 2);
  assert.equal(shouldFix([high], 0), true);
  assert.equal(shouldFix([high], 1), true);
  assert.equal(shouldFix([{ severity: 'medium' }], 1), true);
  assert.equal(shouldFix([high], 2), false);
  assert.equal(shouldFix([low], 0), false);
  assert.equal(shouldFix([], 0), false);

  const { calls, prompts, deps } = harness({ findings: [[high]], replies: [planReply, implementReply, fixReply, fixAgain] });
  const result = await runFactory(deps, { repo: 'acme/app', issue: 7 });
  assert.equal(result.rounds, 2);
  assert.equal(result.findings_remaining[0]?.severity, 'high');
  assert.equal(calls.filter(call => call.name === 'review').length, 3);
  assert.equal(calls.filter(call => call.name === 'commit_files').length, 3);
  assert.equal(calls.filter(call => call.name === 'pr_open').length, 1);
  assert.equal(prompts.filter(prompt => prompt.includes('CodeGenius fix')).length, 2);
  const prNotes = calls.filter(call => call.name === 'issue_comment' && call.args[1] === 42).map(call => String(call.args[2]));
  assert.ok(prNotes.some(note => note.includes('Review 1')));
  assert.ok(prNotes.some(note => note.includes('Review 3')));
  assert.ok(prNotes.some(note => note.includes('Pushed fix 1')));
  assert.ok(prNotes.some(note => note.includes('Pushed fix 2')));
  assert.equal(prNotes.some(note => note.includes('Pushed fix 3')), false);
  assert.equal(calls.filter(call => call.name === 'stageMerge').length, 1);
  assertNeverMerges(calls, 'main');
});

test('no findings skips fixing', { timeout: 5000 }, async () => {
  for (const findings of [[], [low]]) {
    const { calls, prompts, deps } = harness({ findings: [findings], replies: [planReply, implementReply] });
    const result = await runFactory(deps, { repo: 'acme/app', issue: 7 });
    assert.equal(result.rounds, 0);
    assert.equal(result.findings_remaining.length, findings.length);
    assert.equal(calls.filter(call => call.name === 'commit_files').length, 1);
    assert.equal(calls.filter(call => call.name === 'review').length, 1);
    assert.equal(prompts.some(prompt => prompt.includes('CodeGenius fix')), false);
    assertNeverMerges(calls, 'main');
  }
});

test('path validation rejects workflows and parent segments', { timeout: 5000 }, async () => {
  assert.equal(slugify('Add a ping handler'), 'add-a-ping-handler');
  assert.equal(slugify('---'), 'change');
  assert.ok(slugify('a'.repeat(80)).length <= 40);
  assert.equal(branchName(12, 'Add a ping handler'), 'factory/issue-12-add-a-ping-handler');
  assert.equal(checkPath('.github/workflows/ci.yml').ok, false);
  assert.equal(checkPath('.GitHub/Workflows/CI.yml').ok, false);
  assert.equal(checkPath('src/../../etc/passwd').ok, false);
  assert.equal(checkPath('../secrets').ok, false);
  assert.equal(checkPath('src\\app.ts').ok, false);
  const direct = checkPath('./src/app.ts');
  assert.equal(direct.ok, true);
  if (direct.ok) assert.equal(direct.path, 'src/app.ts');

  const index = indexTree([
    { path: 'src', type: 'tree' },
    { path: 'src/app.ts', type: 'blob' },
    { path: 'README.md', type: 'blob' },
  ]);
  const ctx = { planned: ['src/app.ts'], existing: index.files, dirs: index.dirs };
  assert.equal(validateChanges([{ path: '.github/workflows/ci.yml', content: 'name: ci' }], { ...ctx, planned: ['.github/workflows/ci.yml'] }).ok, false);
  const traversal = validateChanges([{ path: 'src/../../etc/passwd', content: 'x' }], ctx);
  assert.equal(traversal.ok, false);
  if (!traversal.ok) assert.match(traversal.error, /\.\./);
  const dotdot = validateChanges([{ path: '../secrets', content: 'x' }], ctx);
  assert.equal(dotdot.ok, false);
  if (!dotdot.ok) assert.match(dotdot.error, /Unsafe path/);
  assert.equal(validateChanges([{ path: 'src/app.ts', content: 'ok' }], ctx).ok, true);
  assert.equal(validateChanges([{ path: 'src/new.ts', content: 'ok' }], ctx).ok, true);
  assert.equal(validateChanges([{ path: 'README.md', content: 'ok' }], ctx).ok, false);
  assert.equal(validateChanges([{ path: 'missing/new.ts', content: 'ok' }], ctx).ok, false);
  assert.equal(validateChanges([{ path: 'missing/new.ts', content: 'ok' }], { ...ctx, planned: ['missing/new.ts'] }).ok, true);
  assert.equal(validateChanges([{ path: 'src/app.ts', content: 'a' }, { path: 'src/app.ts', content: 'b' }], ctx).ok, false);
  assert.equal(validateChanges(Array.from({ length: 7 }, (_, index) => ({ path: `src/f${index}.ts`, content: 'x' })), ctx).ok, false);
  assert.equal(validateChanges([{ path: 'src/app.ts', content: 'x'.repeat(MAX_FILE_BYTES) }], ctx).ok, true);
  assert.equal(validateChanges([{ path: 'src/app.ts', content: 'x'.repeat(MAX_FILE_BYTES + 1) }], ctx).ok, false);
  assert.equal(clipText('x'.repeat(MAX_FILE_BYTES)).truncated, false);
  const clipped = clipText('x'.repeat(MAX_FILE_BYTES + 1));
  assert.equal(clipped.truncated, true);
  assert.equal(clipped.text.length, MAX_FILE_BYTES);
  assert.deepEqual(clipText('éé', 3), { text: 'é', truncated: true });

  const token = `gsk_${'abcDEF123456'}`;
  const bad = JSON.stringify({
    files: [
      { path: '.github/workflows/ci.yml', content: `name: ci\n${token}` },
      { path: '../secrets', content: 'nope' },
    ],
    commit_message: 'bad',
    pr_title: 'bad',
    pr_body: 'bad',
  });
  const { calls, prompts, deps } = harness({ replies: [planReply, bad, bad] });
  await assert.rejects(() => runFactory(deps, { repo: 'acme/app', issue: 7 }), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.match(error.message, /workflow/i);
    assert.match(error.message, /\.\./);
    assert.doesNotMatch(error.message, /gsk_|ghp_/);
    return true;
  });
  assert.equal(calls.filter(call => call.name === 'commit_files').length, 0);
  assert.equal(calls.filter(call => call.name === 'pr_open').length, 0);
  assert.equal(calls.filter(call => call.name === 'stageMerge').length, 0);
  assert.equal(prompts.filter(prompt => prompt.includes('CodeGenius implement')).length, 2);
  assert.match(prompts.filter(prompt => prompt.includes('CodeGenius implement'))[1] ?? '', /previous reply was rejected/);
  const posted = [...calls.filter(call => call.name === 'issue_comment' || call.name === 'notify').map(call => JSON.stringify(call.args)), ...prompts].join('\n');
  assert.match(posted, /Factory run failed/);
  assert.doesNotMatch(posted, /gsk_|ghp_/);
  assertNeverMerges(calls, 'main');
});

test('bad JSON retries once and accepts a fenced object', { timeout: 5000 }, async () => {
  assert.equal(parsePlan('just text').ok, false);
  assert.equal(parsePlan(`<think>hidden</think>\n${planReply}`).ok, true);
  const unclosed = parseChangeSet('{');
  assert.equal(unclosed.ok, false);
  if (!unclosed.ok) assert.match(unclosed.error, /not closed/);
  const fenced = parseChangeSet(`Notes:\n\`\`\`json\n${implementReply}\n\`\`\`\nDone.`);
  assert.equal(fenced.ok, true);
  if (fenced.ok) assert.equal(fenced.change.files[0]?.content, ping);
  const content = 'const brace = "{"; const quote = "\\"";';
  const wrapped = `note ${JSON.stringify({ files: [{ path: 'src/app.ts', content }], commit_message: 'm', pr_title: 't', pr_body: 'b' })} tail`;
  const tricky = parseChangeSet(wrapped);
  assert.equal(tricky.ok, true);
  if (tricky.ok) assert.equal(tricky.change.files[0]?.content, content);
  const duplicated = pullRequestBody({ issue: 4, summary: 'Closes #4\n\nDone.', files: ['src/a.ts'] });
  assert.equal(duplicated.match(/Closes #4/gi)?.length, 1);

  const { calls, prompts, deps } = harness({
    replies: [planReply, 'Sure, updating the handler next.', `\`\`\`json\n${implementReply}\n\`\`\`\nDone.`],
  });
  const result = await runFactory(deps, { repo: 'acme/app', issue: 7 });
  const implementPrompts = prompts.filter(prompt => prompt.includes('CodeGenius implement'));
  assert.equal(implementPrompts.length, 2);
  assert.match(implementPrompts[1], /previous reply was rejected/);
  assert.match(implementPrompts[1], /No JSON object found/);
  assert.equal(calls.filter(call => call.name === 'commit_files').length, 1);
  assert.equal(result.pr.number, 42);
  assert.equal(result.rounds, 0);
  assertNeverMerges(calls, 'main');
});

test('CI pending stops at the wait cap', { timeout: 5000 }, async () => {
  assert.equal(CI_TIMEOUT_MS, 120_000);
  assert.equal((CI_MAX_CHECKS - 1) * CI_POLL_MS, CI_TIMEOUT_MS);
  assert.equal(ciSettled('pending'), false);
  assert.equal(ciSettled('none'), false);
  assert.equal(ciSettled('queued'), false);
  assert.equal(ciSettled('success'), true);
  assert.equal(ciSettled('failure'), true);
  assert.equal(ciWaitMs(1, 0), CI_POLL_MS);
  assert.equal(ciWaitMs(CI_MAX_CHECKS, 0), null);
  assert.equal(ciWaitMs(1, CI_TIMEOUT_MS), null);

  const started = Date.now();
  const { calls, deps } = harness({ replies: [planReply, implementReply], checks: () => ({ state: 'pending' }) });
  const result = await runFactory(deps, { repo: 'acme/app', issue: 7 });
  assert.ok(Date.now() - started < 2000);
  const waits = calls.filter(call => call.name === 'sleep');
  assert.equal(calls.filter(call => call.name === 'checks').length, CI_MAX_CHECKS);
  assert.equal(waits.length, CI_MAX_CHECKS - 1);
  assert.equal(waits.reduce((sum, call) => sum + Number(call.args[0]), 0), CI_TIMEOUT_MS);
  assert.deepEqual(result.ci, { state: 'pending', sha: 'sha1' });
  const notes = calls.filter(call => call.name === 'issue_comment').map(call => String(call.args[2]));
  assert.ok(notes.some(note => /CI for sha1: pending\. Stopped waiting after 120 seconds\./.test(note)));
  const update = String(calls.find(call => call.name === 'notify')?.args[0]);
  assert.match(update, /pending/);
  assert.equal(calls.filter(call => call.name === 'stageMerge').length, 1);
  assertNeverMerges(calls, 'main');
});

test('trigger detection only accepts a factory label on an issue', () => {
  const issue = { number: 15 };
  assert.equal(shouldTriggerFactory({ action: 'labeled', label: { name: 'factory' }, issue }), true);
  assert.equal(shouldTriggerFactory({ action: 'labeled', label: { name: ' factory ' }, issue }), true);
  assert.equal(shouldTriggerFactory({ action: 'opened', label: { name: 'factory' }, issue }), false);
  assert.equal(shouldTriggerFactory({ action: 'unlabeled', label: { name: 'factory' }, issue }), false);
  assert.equal(shouldTriggerFactory({ action: 'labeled', label: { name: 'bug' }, issue }), false);
  assert.equal(shouldTriggerFactory({ action: 'labeled', label: { name: 'Factory' }, issue }), false);
  assert.equal(shouldTriggerFactory({ action: 'labeled', label: { name: 'factory' }, issue: { number: 15, pull_request: { url: 'x' } } }), false);
  assert.equal(shouldTriggerFactory({ action: 'labeled', label: { name: 'factory' } }), false);
  assert.equal(shouldTriggerFactory({ action: 'labeled', label: { name: 'factory' }, pull_request: { number: 3 } }), false);
  assert.equal(shouldTriggerFactory(null), false);
  assert.equal(shouldTriggerFactory('labeled'), false);
});

test('never calls merge or writes the default branch', { timeout: 5000 }, async () => {
  const { calls, deps } = harness({ replies: [planReply, implementReply] });
  const result = await runFactory(deps, { repo: 'acme/app', issue: 7, base: 'develop' });
  assert.equal(calls.filter(call => call.name === 'get_default_branch').length, 0);
  assert.equal(calls.filter(call => call.name === 'merge').length, 0);
  assert.equal(calls.filter(call => call.name === 'stageMerge').length, 1);
  assert.equal(result.branch, 'factory/issue-7-add-a-ping-handler');
  assert.notEqual(result.branch, 'develop');
  assertNeverMerges(calls, 'develop');
});

test('failure notes stay short and omit secrets', { timeout: 5000 }, async () => {
  const apiKey = `gsk_${'abcDEF123456'}`;
  const github = `ghp_${'a'.repeat(36)}`;
  const { calls, deps } = harness({
    issueGet: async () => { throw new Error(`GitHub refused ${apiKey} and ${github}`); },
  });
  await assert.rejects(() => runFactory(deps, { repo: 'acme/app', issue: 7 }), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.match(error.message, /Factory run failed/);
    assert.match(error.message, /\[redacted\]/);
    assert.doesNotMatch(error.message, /gsk_|ghp_/);
    return true;
  });
  const posted = calls.filter(call => call.name === 'issue_comment' || call.name === 'notify').map(call => JSON.stringify(call.args)).join('\n');
  assert.match(posted, /Factory run failed/);
  assert.match(posted, /\[redacted\]/);
  assert.doesNotMatch(posted, /gsk_|ghp_/);
  assert.match(posted, /CodeGenius/);
  assert.equal(calls.filter(call => call.name === 'issue_comment').length, 1);
  assert.equal(calls.filter(call => call.name === 'notify').length, 1);
  assert.equal(calls.filter(call => call.name === 'commit_files').length, 0);
  assert.equal(calls.filter(call => call.name === 'stageMerge').length, 0);
  assert.equal(calls.filter(call => call.name === 'merge').length, 0);
});
