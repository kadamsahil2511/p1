export const GITHUB_HISTORY_LIMIT = 1200;
export const PLAIN_HISTORY_LIMIT = 5000;
export const REQUEST_TOO_LARGE = 'That request was too large for the model. Try a narrower question.';

export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

type ToolLike = {
  id?: string;
  description?: string;
  inputSchema?: object;
};

export function isRequestTooLarge(error: unknown): boolean {
  const texts: string[] = [];
  const seen = new Set<unknown>();
  const visit = (value: unknown, depth: number) => {
    if (value == null || depth > 4 || seen.has(value)) return;
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      texts.push(String(value));
      return;
    }
    if (typeof value !== 'object') return;
    seen.add(value);
    if (value instanceof Error) texts.push(value.message);
    const record = value as Record<string, unknown>;
    for (const key of ['message', 'status', 'statusCode', 'code', 'type', 'name']) {
      const item = record[key];
      if (item != null && typeof item !== 'object') texts.push(String(item));
    }
    for (const key of ['cause', 'data', 'error', 'response', 'responseBody']) visit(record[key], depth + 1);
  };
  visit(error, 0);
  const text = texts.join(' ');
  return /\b413\b/.test(text) || /rate_limit_exceeded/i.test(text);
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
  return Math.ceil(chars / 4);
}

export function promptTokens(instructions: string, tools: Record<string, ToolLike | undefined>, historyTokens: number): number {
  return estimateTokens(instructions) + schemaTokens(tools) + historyTokens;
}

export async function runSizedAnswer(options: {
  primaryKey: string;
  backupKey?: string;
  tools?: Record<string, any>;
  readTools?: Record<string, any>;
  call: (input: { apiKey: string; tools?: Record<string, any>; memory: boolean }) => Promise<string>;
}): Promise<string> {
  const attempt = async (tools: Record<string, any> | undefined, memory: boolean) => {
    try {
      return await options.call({ apiKey: options.primaryKey, tools, memory });
    } catch (error) {
      if (!options.backupKey || isRequestTooLarge(error)) throw error;
      console.log(JSON.stringify({ stage: 'groq.fallback' }));
      return options.call({ apiKey: options.backupKey, tools, memory });
    }
  };
  try {
    return await attempt(options.tools, true);
  } catch (error) {
    if (!isRequestTooLarge(error)) throw error;
    if (!options.readTools) return REQUEST_TOO_LARGE;
    try {
      return await attempt(options.readTools, false);
    } catch (again) {
      if (isRequestTooLarge(again)) return REQUEST_TOO_LARGE;
      throw again;
    }
  }
}
