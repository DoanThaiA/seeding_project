import { z } from 'zod';

export const COMMENT_ROLE_PLAN_MS = 20 * 60_000;
export const COMMENT_ROLE_PREPARE_MS = 10_000;

export const CommentRoleAssignment = z.object({
  commentId: z.string().uuid(),
  authorKey: z.string(),
  targetId: z.string().uuid().nullable(),
  isPostAuthor: z.boolean(),
  gender: z.enum(['MALE', 'FEMALE', 'UNKNOWN']),
  reason: z.string(),
  position: z.number().int().nonnegative().nullable(),
  delayMs: z.number().int().nonnegative().nullable(),
  scheduleIssue: z.string().optional(),
  state: z.enum(['READY', 'BLOCKED', 'POSTED', 'OMITTED']),
});
export type CommentRoleAssignment = z.infer<typeof CommentRoleAssignment>;

export const CommentRoleResult = z.object({
  assignments: z.array(CommentRoleAssignment),
  model: z.string().nullable(),
});
export type CommentRoleResult = z.infer<typeof CommentRoleResult>;
