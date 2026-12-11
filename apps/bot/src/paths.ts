import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export function repoRoot(): string {
  return join(dirname(fileURLToPath(import.meta.url)), '../../..');
}

function fromEnv(name: string): string | undefined {
  const value = process.env[name]?.trim();
  return value ? value : undefined;
}

export function resolveFromRoot(value: string): string {
  return isAbsolute(value) ? value : join(repoRoot(), value);
}

export function dataDir(): string {
  return resolveFromRoot(fromEnv('DATA_DIR') ?? 'data');
}

export function pythonBin(): string {
  const bin = fromEnv('PYTHON_BIN') ?? join(repoRoot(), '.venv/bin/python');
  return bin.includes('/') || bin.includes('\\') ? resolveFromRoot(bin) : bin;
}

export function mcpServerPath(): string {
  return resolveFromRoot(fromEnv('P1_MCP_SERVER') ?? join('apps', 'api', 'mcp_server.py'));
}
