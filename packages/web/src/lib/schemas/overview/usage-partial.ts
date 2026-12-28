// What the tokens and the cost of one row lack (`partial` on every row with usage).
import { z } from 'zod';
import type { UsagePartial } from '@seorak/types';

export const usagePartialSchema: z.ZodType<UsagePartial> = z.object({
  unpricedTokens: z.number().optional(),
  unreadCalls: z.number().optional(),
  leftOutSince: z.string().optional(),
}) as unknown as z.ZodType<UsagePartial>;
