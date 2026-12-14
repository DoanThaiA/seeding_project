import { z } from 'zod';
import { CONTENT_TYPES, INCOMPLETE_FLAGS } from './content';
import { ProfileDetailsSnapshot } from './profile-details';

export const FB1_EXPORT_MAX_POSTS = 200;

const Fb1Asset = z.object({
  id: z.string().uuid(),
  kind: z.enum(['image', 'video']),
  mime: z.string(),
  path: z.string().regex(/^media\/[a-f\d-]+\.(?:jpg|png|gif|webp|mp4|bin)$/i),
  playerPath: z.string().regex(/^\/bff\/assets\/[a-f\d-]+\/content$/i),
  checksum: z.string().nullable(),
});

const Fb1Comment = z.object({
  id: z.string(),
  parentId: z.string().nullable(),
  text: z.string(),
  link: z.string().url().nullable(),
  authorName: z.string().nullable(),
  authorId: z.string().nullable(),
  authorLink: z.string().url().nullable(),
  isPostAuthor: z.boolean().nullable(),
  postedAt: z.string().datetime().nullable(),
  postedAtExact: z.boolean().nullable(),
});

export const Fb1Archive = z.object({
  format: z.literal('fb1'),
  version: z.literal(1),
  exportedAt: z.string().datetime(),
  profile: z.object({
    code: z.string(),
    name: z.string(),
    link: z.string().url(),
    details: ProfileDetailsSnapshot.nullable(),
    avatar: Fb1Asset.nullable(),
    cover: Fb1Asset.nullable(),
  }),
  posts: z.array(z.object({
    id: z.string(),
    link: z.string().url().nullable(),
    postedAt: z.string().datetime().nullable(),
    caption: z.string(),
    type: z.enum(CONTENT_TYPES),
    albumTitle: z.string().nullable(),
    pinned: z.boolean(),
    shared: z.boolean(),
    media: z.array(Fb1Asset.extend({ position: z.number().int().nonnegative() })),
    comments: z.array(Fb1Comment),
    quality: z.object({
      flags: z.array(z.enum(INCOMPLETE_FLAGS)),
      mediaStatus: z.string(),
      missingMedia: z.number().int().nonnegative(),
      comments: z.object({
        status: z.string(),
        expected: z.number().int().nonnegative().nullable(),
        lastRead: z.number().int().nonnegative(),
        missingParents: z.number().int().nonnegative(),
      }).nullable(),
    }),
  })).min(1).max(FB1_EXPORT_MAX_POSTS),
});

export type Fb1Archive = z.infer<typeof Fb1Archive>;
