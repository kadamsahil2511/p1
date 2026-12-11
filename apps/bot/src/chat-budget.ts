export const TOKEN_SCALE = 2;
export const GITHUB_HISTORY_LIMIT = 800;
export const PLAIN_HISTORY_LIMIT = 5000;
export const STEP_INPUT_CAP = 5500;
export const PROVIDER_TPM = 7000;
export const REQUEST_TOO_LARGE = 'That request was too large for the model. Try a narrower question.';
export const FAILED_REPLY = 'I tried to list open pull requests on kadamsahil2511/p1 and the model call failed. Ask more narrowly, for example: list my open PRs on p1.';
export const SCHEMA_HINT = 'Pass every required tool argument. github_read_file needs a repo of owner/name when you know it; otherwise omit repo and the server uses the last repository, or kadamsahil2511/p1.';
export const TOOL_RESULT_TOKENS = 1500;
export const TOOL_TURN_TOKENS = 2500;
export const MAX_TOOL_STEPS = 4;
export const MINUTE_TOKEN_BUDGET = 6500;
export const REVIEW_CALL_LIMIT = 5000;
export const TOOL_TRUNCATED_NOTE = '...truncated, ask for a specific path/range';

export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4 * TOKEN_SCALE);
}

type ToolLike = {
  id?: string;
  description?: string;
  inputSchema?: object;
};

export function errorText(error: unknown): string {
  const texts: string[] = [];
  const seen = new Set<unknown>();
  const visit = (value: unknown, depth: number) => {
    if (value == null || depth > 5 || seen.has(value)) return;
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      texts.push(String(value));
      return;
    }
    if (typeof value !== 'object') return;
    seen.add(value);
    if (value instanceof Error) texts.push(value.message);
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (/retry-after/i.test(key) && (typeof item === 'string' || typeof item === 'number')) texts.push(`retry-after: ${item}`);
      if (/ratelimit-remaining-tokens/i.test(key) && (typeof item === 'string' || typeof item === 'number')) texts.push(`remaining-tokens: ${item}`);
      visit(item, depth + 1);
    }
  };
  visit(error, 0);
  return texts.join(' ');
}

export function isRequestTooLarge(error: unknown): boolean {
  const text = errorText(error);
  return /\b413\b/.test(text) || /\b429\b/.test(text) || /rate_limit_exceeded/i.test(text);
}

export function isTooManyRequests(error: unknown): boolean {
  return /\b429\b/.test(errorText(error));
}

export function isSchemaError(error: unknown): boolean {
  const text = errorText(error);
  return /tool_use_failed/i.test(text) || /did not match schema/i.test(text) || /missing properties/i.test(text);
}

export function isBudgetStop(error: unknown): boolean {
  return /budget-stop/i.test(errorText(error));
}

export function remainingTokens(error: unknown): number | null {
  const match = /remaining-tokens:\s*(\d+)/i.exec(errorText(error));
  return match ? Number(match[1]) : null;
}

export function retryAfterSeconds(error: unknown): number | null {
  const match = /retry-after:\s*(\d+(?:\.\d+)?)/i.exec(errorText(error));
  if (!match) return null;
  const seconds = Number(match[1]);
  return Number.isFinite(seconds) ? seconds : null;
}

export function fallbackModelList(raw = process.env.GROQ_FALLBACK_MODELS): string[] {
  const source = raw === undefined ? 'openai/gpt-oss-20b' : raw;
  const seen = new Set<string>();
  const models: string[] = [];
  for (const part of source.split(',')) {
    const name = part.trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    models.push(name);
  }
  return models;
}

export function primaryModelName(): string {
  return (process.env.GROQ_MODEL || 'qwen/qwen3.8-27b').trim().replace(/^groq\//, '');
}

export function truncateToolText(text: string, tokenLimit: number): string {
  if (estimateTokens(text) <= tokenLimit) return text;
  const note = `\n${TOOL_TRUNCATED_NOTE}`;
  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = Math.floor((low + high + 1) / 2);
    if (estimateTokens(text.slice(0, mid) + note) <= tokenLimit) low = mid;
    else high = mid - 1;
  }
  return low > 0 ? text.slice(0, low) + note : TOOL_TRUNCATED_NOTE;
}

export class ToolOutputBudget {
  used = 0;

  take(value: unknown): unknown {
    const text = typeof value === 'string' ? value : JSON.stringify(value) ?? '';
    const room = TOOL_TURN_TOKENS - this.used;
    if (room <= estimateTokens(TOOL_TRUNCATED_NOTE)) return '';
    let limit = Math.min(TOOL_RESULT_TOKENS, room);
    let truncated = truncateToolText(text, limit);
    let tokens = estimateTokens(truncated);
    while (this.used + tokens > TOOL_TURN_TOKENS && limit > estimateTokens(TOOL_TRUNCATED_NOTE)) {
      limit -= 1;
      truncated = truncateToolText(text, limit);
      tokens = estimateTokens(truncated);
    }
    if (this.used + tokens > TOOL_TURN_TOKENS) return '';
    this.used += tokens;
    if (truncated === text) return value;
    return truncated;
  }
}

export function capToolResults<T extends Record<string, any>>(tools: T, budget = new ToolOutputBudget()): T {
  const wrapped = {} as T;
  for (const [name, tool] of Object.entries(tools)) {
    if (!tool || typeof tool.execute !== 'function') {
      wrapped[name as keyof T] = tool;
      continue;
    }
    wrapped[name as keyof T] = new Proxy(tool, {
      get(target, prop, receiver) {
        if (prop === 'execute') {
          return (input: unknown, context: unknown) => Promise.resolve(Reflect.apply(target.execute, target, [input, context])).then(result => budget.take(result));
        }
        const item = Reflect.get(target, prop, receiver);
        return typeof item === 'function' ? item.bind(target) : item;
      },
    });
  }
  return wrapped;
}

export class TokenMinuteBudget {
  private start = 0;
  private used = 0;
  private started = false;

  private roll(now: number) {
    if (!this.started) {
      this.started = true;
      this.start = now;
      return;
    }
    if (now - this.start >= 60_000) {
      this.start = now;
      this.used = 0;
    }
  }

  wouldExceed(tokens: number, now: number): boolean {
    this.roll(now);
    return this.used + tokens > MINUTE_TOKEN_BUDGET;
  }

  note(tokens: number, now: number) {
    this.roll(now);
    this.used += Math.max(0, tokens);
  }

  syncFromRemaining(remaining: number, now: number, limit = PROVIDER_TPM) {
    this.roll(now);
    const used = Math.max(0, limit - remaining);
    if (used > this.used) this.used = used;
  }
}

export function allowStep(budget: TokenMinuteBudget, nextTokens: number, now: number, cap = STEP_INPUT_CAP): boolean {
  if (nextTokens > cap || budget.wouldExceed(nextTokens, now)) return false;
  budget.note(nextTokens, now);
  return true;
}

export const minuteBudget = new TokenMinuteBudget();

type PromptMessage = { role?: string; content?: unknown };

function messageText(message: PromptMessage): string {
  if (typeof message.content === 'string') return message.content;
  if (!Array.isArray(message.content)) return '';
  return message.content.map(part => {
    if (!part || typeof part !== 'object') return '';
    const record = part as { type?: string; text?: string; output?: { value?: unknown }; input?: unknown };
    if (typeof record.text === 'string') return record.text;
    if (record.output && 'value' in record.output) return typeof record.output.value === 'string' ? record.output.value : JSON.stringify(record.output.value);
    if (record.input !== undefined) return JSON.stringify(record.input);
    return '';
  }).join('\n');
}

function isToolMessage(message: PromptMessage): boolean {
  if (message.role === 'tool') return true;
  if (message.role !== 'assistant' || !Array.isArray(message.content)) return false;
  return message.content.some(part => part && typeof part === 'object' && (part as { type?: string }).type === 'tool-call');
}

export function trimPromptForBudget<T extends PromptMessage>(prompt: T[], historyLimit = GITHUB_HISTORY_LIMIT): T[] {
  const history = prompt
    .map((message, index) => ({ message, index }))
    .filter(item => item.message.role !== 'system' && !isToolMessage(item.message));
  const droppable = history.slice(0, -1);
  let tokens = droppable.reduce((sum, item) => sum + estimateTokens(messageText(item.message)), 0);
  const dropped = new Set<number>();
  for (const item of droppable) {
    if (tokens <= historyLimit) break;
    dropped.add(item.index);
    tokens -= estimateTokens(messageText(item.message));
  }
  return prompt.filter((_, index) => !dropped.has(index));
}

export function historyTrimProcessor(historyLimit = GITHUB_HISTORY_LIMIT) {
  return {
    id: 'p1-history-cap',
    name: 'p1-history-cap',
    processLLMRequest: async ({ prompt }: { prompt?: PromptMessage[] }) => {
      if (!Array.isArray(prompt)) return;
      const next = trimPromptForBudget(prompt, historyLimit);
      if (next.length === prompt.length) return;
      return { prompt: next };
    },
  };
}

export function fitChunks(text: string, build: (chunk: string) => string, limit = REVIEW_CALL_LIMIT): string[] {
  if (estimateTokens(build(text)) <= limit) return [text];
  const chunks: string[] = [];
  let current: string[] = [];
  const flush = () => {
    if (!current.length) return;
    chunks.push(current.join('\n'));
    current = [];
  };
  for (const line of text.split('\n')) {
    const trial = current.length ? `${current.join('\n')}\n${line}` : line;
    if (current.length && estimateTokens(build(trial)) > limit) flush();
    if (estimateTokens(build(line)) > limit) {
      flush();
      const overhead = estimateTokens(build(''));
      const room = Math.max(80, (limit - overhead) * 4);
      for (let index = 0; index < line.length; index += room) chunks.push(line.slice(index, index + room));
      continue;
    }
    current.push(line);
  }
  flush();
  return chunks.length ? chunks : [text.slice(0, Math.max(80, limit * 4))];
}

export function logLlmRequest(model: string, estTokens: number, tools: number) {
  console.log(JSON.stringify({ stage: 'llm.request', model, estTokens, tools }));
}

export function toolSchemaText(name: string, tool: ToolLike): string {
  let parameters: unknown = {};
  const schema = tool.inputSchema as { toJSONSchema?: () => unknown } | undefined;
  if (typeof schema?.toJSONSchema === 'function') {
    const json = schema.toJSONSchema();
    if (json && typeof json === 'object') {
      const { $schema: _schema, ...rest } = json as Record<string, unknown>;
      parameters = rest;
    }
  }
  return JSON.stringify({ type: 'function', function: { name: tool.id || name, description: tool.description ?? '', parameters } });
}

export function schemaTokens(tools: Record<string, ToolLike | undefined>): number {
  let chars = 0;
  for (const [name, tool] of Object.entries(tools)) if (tool) chars += toolSchemaText(name, tool).length;
  return Math.ceil(chars / 4 * TOKEN_SCALE);
}

export function promptTokens(instructions: string, tools: Record<string, ToolLike | undefined>, historyTokens: number): number {
  return estimateTokens(instructions) + schemaTokens(tools) + historyTokens;
}

export type ModelCall = {
  apiKey: string;
  model: string;
  tools?: Record<string, any>;
  memory: boolean;
  historyLimit: number;
  schemaHint?: boolean;
};

export async function runSizedAnswer(options: {
  primaryKey: string;
  backupKey?: string;
  model?: string;
  fallbackModels?: string[];
  tools?: Record<string, any>;
  readTools?: Record<string, any>;
  historyLimit?: number;
  memory?: boolean;
  budget?: TokenMinuteBudget;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  estimate?: (input: { model: string; tools?: Record<string, any>; memory: boolean; historyLimit: number }) => number;
  call: (input: ModelCall) => Promise<string>;
}): Promise<string> {
  const budget = options.budget ?? new TokenMinuteBudget();
  const now = options.now ?? (() => Date.now());
  const sleep = options.sleep ?? ((ms: number) => new Promise(resolve => setTimeout(resolve, ms)));
  const primary = options.model ?? primaryModelName();
  const fallbacks = (options.fallbackModels ?? fallbackModelList()).filter(model => model !== primary);
  const historyLimit = options.historyLimit ?? GITHUB_HISTORY_LIMIT;

  const once = async (input: ModelCall): Promise<string> => {
    let memory = input.memory;
    let limit = input.historyLimit;
    let model = input.model;
    const estimate = (nextModel: string, nextMemory: boolean, nextLimit: number) =>
      options.estimate?.({ model: nextModel, tools: input.tools, memory: nextMemory, historyLimit: nextLimit }) ?? 0;
    let tokens = estimate(model, memory, limit);
    if (tokens > STEP_INPUT_CAP) {
      memory = false;
      limit = 0;
      tokens = estimate(model, false, 0);
    }
    if (budget.wouldExceed(tokens, now())) {
      const shrunk = estimate(model, false, 0);
      if (!budget.wouldExceed(shrunk, now())) {
        memory = false;
        limit = 0;
        tokens = shrunk;
      } else if (fallbacks.length && model === primary) {
        model = fallbacks[0];
        memory = false;
        limit = 0;
        tokens = estimate(model, false, 0);
      } else {
        memory = false;
        limit = 0;
        tokens = shrunk;
      }
    }
    budget.note(tokens, now());
    logLlmRequest(model, tokens, input.tools ? Object.keys(input.tools).length : 0);
    return options.call({ ...input, model, memory, historyLimit: limit, schemaHint: input.schemaHint });
  };

  const recoverable = (error: unknown) => isRequestTooLarge(error) || isSchemaError(error) || isBudgetStop(error);

  const withRetry = async (input: ModelCall): Promise<string> => {
    try {
      return await once(input);
    } catch (error) {
      const left = remainingTokens(error);
      if (left != null) budget.syncFromRemaining(left, now());
      if (isSchemaError(error) && !input.schemaHint) return once({ ...input, schemaHint: true });
      if (!recoverable(error)) {
        if (!options.backupKey) throw error;
        console.log(JSON.stringify({ stage: 'groq.fallback' }));
        return once({ ...input, apiKey: options.backupKey });
      }
      const wait = retryAfterSeconds(error);
      if (isTooManyRequests(error) && wait != null && wait < 10) {
        await sleep(Math.ceil(wait * 1000));
        return once(input);
      }
      throw error;
    }
  };

  const remember = options.memory !== false;
  const full: ModelCall = { apiKey: options.primaryKey, model: primary, tools: options.tools, memory: remember, historyLimit: remember ? historyLimit : 0 };
  try {
    return await withRetry(full);
  } catch (error) {
    if (!recoverable(error)) throw error;
    const slimTools = options.readTools ?? options.tools;
    if (options.readTools) {
      try {
        return await withRetry({ apiKey: options.primaryKey, model: primary, tools: options.readTools, memory: false, historyLimit: 0, schemaHint: isSchemaError(error) });
      } catch (again) {
        if (!recoverable(again)) throw again;
      }
    }
    for (const model of fallbacks) {
      try {
        return await withRetry({ apiKey: options.primaryKey, model, tools: slimTools, memory: false, historyLimit: 0, schemaHint: true });
      } catch (again) {
        if (!recoverable(again)) throw again;
      }
    }
    return FAILED_REPLY;
  }
}
