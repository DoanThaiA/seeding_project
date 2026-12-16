import { z } from 'zod';

export const HOT_POSTS_KIND = 'hot-posts';
export const HOT_POSTS_WAIT_MS = 6 * 60_000;
export const HOT_POSTS_MAX_SOURCES = 5;
export const HOT_POSTS_KEYWORD_LENGTH = 120;
export const HOT_POSTS_WINDOWS = [1, 3, 7, 30] as const;

const keyword = z.string().trim().min(1).max(HOT_POSTS_KEYWORD_LENGTH);
const url = z.string().trim().url().max(2000);
export const HotPostSource = z.object({ kind: z.enum(['page', 'group']), url, name: z.string().trim().min(1).max(250) });
export type HotPostSource = z.infer<typeof HotPostSource>;

export const HotPostQuery = z.discriminatedUnion('action', [
  z.object({ action: z.literal('sources'), keyword }),
  z.object({ action: z.literal('posts'), keyword, days: z.union([z.literal(1), z.literal(3), z.literal(7), z.literal(30)]),
    sources: z.array(url).min(1).max(HOT_POSTS_MAX_SOURCES) }),
]);
export type HotPostQuery = z.infer<typeof HotPostQuery>;

const count = z.number().int().nonnegative().nullable();
const HotPost = z.object({ url, source: HotPostSource, caption: z.string(), postedAt: z.string().datetime(),
  reactions: count, comments: count, shares: count, score: z.number().nonnegative() });
export type HotPost = z.infer<typeof HotPost>;

export const HotPostResult = z.discriminatedUnion('action', [
  z.object({ action: z.literal('sources'), sources: z.array(HotPostSource), warnings: z.array(z.string()) }),
  z.object({ action: z.literal('posts'), posts: z.array(HotPost), warnings: z.array(z.string()) }),
]);
export type HotPostResult = z.infer<typeof HotPostResult>;

/** quotaUserId: the signed-in user whose 'hot-posts' quota the found posts are counted against. */
export const HotPostRun = z.object({ query: HotPostQuery, targetExternalId: z.string(), quotaUserId: z.string().uuid().optional(),
  result: HotPostResult.optional() });
