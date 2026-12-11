import assert from 'node:assert/strict';
import test from 'node:test';
import {
  FAILED_REPLY, MINUTE_TOKEN_BUDGET, STEP_INPUT_CAP, TOOL_RESULT_TOKENS, TOOL_TRUNCATED_NOTE, TOOL_TURN_TOKENS,
  allowStep, isSchemaError, remainingTokens,
  TokenMinuteBudget, ToolOutputBudget, capToolResults, estimateTokens, fitChunks, isRequestTooLarge,
  retryAfterSeconds, runSizedAnswer, trimPromptForBudget,
} from '../../src/chat-budget.js';
import { chunkedFindingPrompts } from '../../src/pr-review.js';

const tooBig = Object.assign(new Error('qwen/qwen3.8-27b ITPM Limit 7000, Requested 9264'), { statusCode: 413, type: 'rate_limit_exceeded' });

test('a 413 retries once with the read bundle and no history, then a fallback model', async () => {
  const calls: { apiKey: string; model: string; memory: boolean; historyLimit: number; tools?: Record<string, unknown> }[] = [];
  const read = { github_list_repos: { id: 'github_list_repos' } };
  const selected = { ...read, github_pr_merge: { id: 'github_pr_merge' } };
  const text = await runSizedAnswer({
    primaryKey: 'primary',
    backupKey: 'backup',
    model: 'qwen/qwen3.8-27b',
    fallbackModels: ['openai/gpt-oss-20b'],
    tools: selected,
    readTools: read,
    historyLimit: 1200,
    call: async input => {
      calls.push(input);
      if (calls.length === 1) throw tooBig;
      return 'narrowed';
    },
  });
  assert.equal(isRequestTooLarge(tooBig), true);
  assert.equal(isRequestTooLarge(new Error('429 rate_limit_exceeded')), true);
  assert.equal(isRequestTooLarge(new Error('timeout')), false);
  assert.equal(text, 'narrowed');
  assert.equal(calls.length, 2);
  assert.equal(calls[0].memory, true);
  assert.equal(calls[0].model, 'qwen/qwen3.8-27b');
  assert.equal(calls[0].apiKey, 'primary');
  assert.equal('github_pr_merge' in (calls[0].tools ?? {}), true);
  assert.equal(calls[1].memory, false);
  assert.equal(calls[1].historyLimit, 0);
  assert.deepEqual(Object.keys(calls[1].tools ?? {}), ['github_list_repos']);

  const failed: string[] = [];
  const again = await runSizedAnswer({
    primaryKey: 'primary',
    model: 'qwen/qwen3.8-27b',
    fallbackModels: ['openai/gpt-oss-20b'],
    tools: selected,
    readTools: read,
    call: async ({ model }) => {
      failed.push(model);
      throw tooBig;
    },
  });
  assert.equal(again, FAILED_REPLY);
  assert.deepEqual(failed, ['qwen/qwen3.8-27b', 'qwen/qwen3.8-27b', 'openai/gpt-oss-20b']);
});

test('a 429 with a short retry-after waits once, and a long one does not', async () => {
  const sleeps: number[] = [];
  let attempts = 0;
  const waited = await runSizedAnswer({
    primaryKey: 'primary',
    model: 'qwen/qwen3.8-27b',
    fallbackModels: [],
    sleep: async ms => { sleeps.push(ms); },
    call: async () => {
      attempts += 1;
      if (attempts === 1) throw Object.assign(new Error('429 rate_limit_exceeded'), { headers: { 'retry-after': '2' } });
      return 'retried';
    },
  });
  assert.equal(waited, 'retried');
  assert.deepEqual(sleeps, [2000]);
  assert.equal(retryAfterSeconds(Object.assign(new Error('429'), { headers: { 'retry-after': '2' } })), 2);

  const late: string[] = [];
  const skipped = await runSizedAnswer({
    primaryKey: 'primary',
    model: 'qwen/qwen3.8-27b',
    fallbackModels: ['openai/gpt-oss-20b'],
    readTools: { github_list_repos: {} },
    sleep: async () => { throw new Error('should not wait'); },
    call: async ({ model, memory }) => {
      late.push(`${model}:${memory}`);
      if (model === 'qwen/qwen3.8-27b' && memory) throw Object.assign(new Error('429 rate_limit_exceeded'), { headers: { 'retry-after': '30' } });
      return 'slim';
    },
  });
  assert.equal(skipped, 'slim');
  assert.deepEqual(late, ['qwen/qwen3.8-27b:true', 'qwen/qwen3.8-27b:false']);
});

test('other model errors use the backup key and keep the selected tools', async () => {
  const calls: { apiKey: string; memory: boolean }[] = [];
  const text = await runSizedAnswer({
    primaryKey: 'primary',
    backupKey: 'backup',
    model: 'qwen/qwen3.8-27b',
    fallbackModels: [],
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

test('tool output is truncated per result and across one turn', async () => {
  const budget = new ToolOutputBudget();
  const tree = { paths: Array.from({ length: 800 }, (_, index) => `src/module${index}/file.ts`) };
  const file = { path: 'src/app.ts', content: 'export const value = 1;\n'.repeat(2000) };
  const raw = estimateTokens(JSON.stringify(tree)) + estimateTokens(JSON.stringify(file)) * 3;
  const outputs = [budget.take(tree), budget.take(file), budget.take(file), budget.take(file)];
  const texts = outputs.map(item => typeof item === 'string' ? item : JSON.stringify(item));
  for (const text of texts) assert.ok(estimateTokens(text) <= TOOL_RESULT_TOKENS, String(estimateTokens(text)));
  const used = texts.reduce((sum, text) => sum + estimateTokens(text), 0);
  assert.ok(used <= TOOL_TURN_TOKENS, String(used));
  assert.ok(raw > used);
  assert.ok(texts.some(text => text.includes(TOOL_TRUNCATED_NOTE)));

  const tools = capToolResults({
    github_read_files: { description: 'Read files.', execute: async (_input: unknown, _context: unknown) => file },
  }, new ToolOutputBudget());
  const result = await tools.github_read_files.execute({}, {});
  assert.match(String(result), new RegExp(TOOL_TRUNCATED_NOTE.replace(/[.]/g, '\\.')));
});

test('the minute budget shrinks history before switching models', async () => {
  const budget = new TokenMinuteBudget();
  budget.note(6000, 0);
  const calls: { model: string; memory: boolean; historyLimit: number }[] = [];
  await runSizedAnswer({
    primaryKey: 'primary',
    model: 'qwen/qwen3.8-27b',
    fallbackModels: ['openai/gpt-oss-20b'],
    historyLimit: 1200,
    budget,
    now: () => 1_000,
    estimate: ({ memory }) => memory ? 2000 : 400,
    call: async ({ model, memory, historyLimit }) => {
      calls.push({ model, memory, historyLimit });
      return 'ok';
    },
  });
  assert.deepEqual(calls, [{ model: 'qwen/qwen3.8-27b', memory: false, historyLimit: 0 }]);
  assert.equal(budget.wouldExceed(200, 1_000), true);
  assert.equal(budget.wouldExceed(200, 61_000), false);

  const switched: { model: string; memory: boolean }[] = [];
  const full = new TokenMinuteBudget();
  full.note(6000, 0);
  await runSizedAnswer({
    primaryKey: 'primary',
    model: 'qwen/qwen3.8-27b',
    fallbackModels: ['openai/gpt-oss-20b'],
    budget: full,
    now: () => 1_000,
    estimate: () => 2000,
    call: async ({ model, memory }) => {
      switched.push({ model, memory });
      return 'fallback';
    },
  });
  assert.deepEqual(switched, [{ model: 'openai/gpt-oss-20b', memory: false }]);
  assert.equal(MINUTE_TOKEN_BUDGET, 6500);
});

test('old chat history is capped and the latest question stays', () => {
  const prompt = [
    { role: 'system', content: 'instructions' },
    { role: 'user', content: 'x'.repeat(3000) },
    { role: 'assistant', content: 'y'.repeat(3000) },
    { role: 'tool', content: 'z'.repeat(400) },
    { role: 'user', content: 'see my GitHub' },
  ];
  const trimmed = trimPromptForBudget(prompt, 100);
  assert.deepEqual(trimmed.map(item => item.role), ['system', 'tool', 'user']);
  assert.equal(trimmed.at(-1)?.content, 'see my GitHub');
});

test('a long diff is split so each review call stays under 5000 tokens', () => {
  const line = '+const name = "customer-record"; // keep the lookup stable across requests\n';
  const patch = line.repeat(500);
  const build = (chunk: string) => `Review this file.\n\n${chunk}`;
  const whole = estimateTokens(build(patch));
  const chunks = fitChunks(patch, build);
  assert.ok(whole > 5000);
  assert.ok(chunks.length > 1);
  for (const chunk of chunks) assert.ok(estimateTokens(build(chunk)) <= 5000, String(estimateTokens(build(chunk))));
  assert.equal(chunks.join('\n').split('customer-record').length - 1, 500);
  const prompts = chunkedFindingPrompts('src/app.ts', patch);
  assert.ok(prompts.length > 1);
  for (const prompt of prompts) assert.ok(estimateTokens(prompt) <= 5000, String(estimateTokens(prompt)));
  assert.equal(prompts.join('\n').split('customer-record').length - 1, 500);
});

test('a request Groq would count near 7000 is shrunk before it is sent', async () => {
  const calls: { memory: boolean; historyLimit: number; tools?: Record<string, unknown> }[] = [];
  const text = await runSizedAnswer({
    primaryKey: 'primary',
    model: 'qwen/qwen3.8-27b',
    fallbackModels: ['openai/gpt-oss-20b'],
    historyLimit: 800,
    tools: { github_list_prs: {}, github_issue_get: {} },
    readTools: { github_list_prs: {} },
    estimate: ({ memory, tools }) => (memory ? 3727 : 900) + (tools && Object.keys(tools).length > 1 ? 3727 : 0),
    call: async ({ memory, historyLimit, tools }) => {
      calls.push({ memory, historyLimit, tools });
      return 'listed';
    },
  });
  assert.equal(text, 'listed');
  assert.equal(calls[0].memory, false);
  assert.equal(calls[0].historyLimit, 0);
  assert.ok((calls[0].tools ? 0 : 1) === 0);
});

test('a tool schema failure retries once and then uses the fallback model', async () => {
  const schemaError = Object.assign(new Error('400 tool_use_failed parameters for tool github_read_file did not match schema: missing properties: repo'), { statusCode: 400, type: 'tool_use_failed' });
  assert.equal(isSchemaError(schemaError), true);
  const calls: { model: string; schemaHint?: boolean }[] = [];
  const text = await runSizedAnswer({
    primaryKey: 'primary',
    model: 'qwen/qwen3.8-27b',
    fallbackModels: ['openai/gpt-oss-20b'],
    tools: { github_read_file: {} },
    readTools: { github_read_file: {} },
    call: async ({ model, schemaHint }) => {
      calls.push({ model, schemaHint });
      if (model === 'qwen/qwen3.8-27b') throw schemaError;
      return 'No open pull requests on kadamsahil2511/p1.';
    },
  });
  assert.equal(text, 'No open pull requests on kadamsahil2511/p1.');
  assert.equal(calls.some(call => call.schemaHint), true);
  assert.equal(calls.at(-1)?.model, 'openai/gpt-oss-20b');
  assert.notEqual(text, 'Sorry, that request failed. Check the service logs and try again.');
});

test('a later tool step stops before the minute budget is exceeded', () => {
  const budget = new TokenMinuteBudget();
  budget.note(4000, 0);
  assert.equal(allowStep(budget, 3000, 1_000), false);
  assert.equal(budget.wouldExceed(0, 1_000), false);
  budget.syncFromRemaining(500, 1_000);
  assert.equal(allowStep(budget, 200, 1_000), false);
  assert.equal(remainingTokens({ headers: { 'x-ratelimit-remaining-tokens': '500' } }), 500);
  assert.equal(isSchemaError(Object.assign(new Error('rate'), { headers: { 'x-ratelimit-remaining-tokens': '500' } })), false);
});
