import { z } from 'zod';

export const repoName = z.string().describe('owner/name');
