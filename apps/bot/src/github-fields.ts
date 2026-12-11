import { z } from 'zod';

export const repoName = z.string().describe('owner/name');
export const optionalRepo = repoName.optional();
export const OWNER_REPO = 'kadamsahil2511/p1';

let lastRepo = OWNER_REPO;

export function resolveRepo(value?: string): string {
  const name = (value ?? '').trim();
  if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(name)) {
    lastRepo = name;
    return name;
  }
  return lastRepo;
}

export function resetRepoMemory(repo = OWNER_REPO) {
  lastRepo = repo;
}
