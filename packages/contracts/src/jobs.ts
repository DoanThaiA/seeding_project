import { z } from 'zod';

/**
 * Queue contracts. A job only carries reference IDs — never API keys, cookies or content.
 * Handlers must be idempotent: the queue delivers at least once.
 */
export const Q = {
  TargetBrowser: 'target.browser',
  GroupPost: 'group.post',
  FriendCollection: 'friend.collection',
  SourcePoll: 'source.poll',
  SourceProfileScan: 'source.profile.scan',
  ProfileSync: 'profile.sync',
  ProfileSyncPublish: 'profile.sync.publish',
  ProfileArtwork: 'profile.artwork',
  ApplyProfileArtwork: 'profile.artwork.apply',
  ProfileDetails: 'profile.details',
  ApplyProfileBio: 'profile.bio.apply',
  CommentScan: 'comment.scan',
  CommentPublish: 'comment.publish',
  CommentScriptStep: 'comment.script.step',
  CommentScriptGenerate: 'comment.script.generate',
  CommentRolePlan: 'comment.role.plan',
  CommentRoleDue: 'comment.role.due',
  PersonaSummary: 'persona.summary',
  AssetFetch: 'asset.fetch',
  ContentRewrite: 'content.rewrite',
  ContentValidate: 'content.validate',
  MediaPrepare: 'media.prepare',
  PublishStandard: 'publish.standard',
  PublishAlbum: 'publish.album',
  PublishVideo: 'publish.video',
  PublishVerify: 'publish.verify',
  PublishReconcile: 'publish.reconcile',
  AgentRecover: 'agent.recover',
  SchedulerTick: 'scheduler.tick',
} as const;
export type QueueName = (typeof Q)[keyof typeof Q];

const id = z.string().uuid();
export const SOURCE_POLL_BUSY_RETRIES = 16;

export const JobSchemas = {
  [Q.TargetBrowser]: z.object({ runId: id }),
  [Q.GroupPost]: z.object({ runId: id, verificationId: id.optional() }),
  [Q.FriendCollection]: z.object({ runId: id }),
  [Q.SourcePoll]: z.object({
    sourceId: id, collectComments: z.boolean().optional(), scheduled: z.boolean().optional(), requestedAt: z.string().datetime().optional(),
  }),
  [Q.SourceProfileScan]: z.object({ scanId: id, phase: z.enum(['PROFILE', 'POSTS']), readTargetId: id.optional(), cursor: z.string().optional() }),
  [Q.ProfileSync]: z.object({ syncId: id, step: z.number().int().min(0) }),
  [Q.ProfileSyncPublish]: z.object({ syncId: id }),
  [Q.ProfileArtwork]: z.object({ mappingId: id, requestId: id }),
  [Q.ApplyProfileArtwork]: z.object({ mappingId: id, requestId: id, applyId: id }),
  [Q.ProfileDetails]: z.object({ mappingId: id, requestId: id }),
  [Q.ApplyProfileBio]: z.object({ mappingId: id, requestId: id, bioJobId: id }),
  [Q.CommentScan]: z.object({ scanId: id, readTargetId: id.optional(), manual: z.boolean().optional(), archiveOnly: z.boolean().optional() }),
  [Q.CommentPublish]: z.object({ replayId: id, sendVersion: z.number().int().min(1), automatic: z.boolean().optional() }),
  [Q.CommentScriptStep]: z.object({ stepId: id, sendVersion: z.number().int().min(1) }),
  [Q.CommentScriptGenerate]: z.object({ generationId: id }),
  [Q.CommentRolePlan]: z.object({ planId: id, requestedAt: z.string().datetime() }),
  [Q.CommentRoleDue]: z.object({ planId: id }),
  [Q.PersonaSummary]: z.object({ runId: id }),
  [Q.AssetFetch]: z.object({ assetId: id }),
  [Q.ContentRewrite]: z.object({ variantId: id, useAi: z.boolean().optional() }),
  [Q.ContentValidate]: z.object({ variantId: id }),
  [Q.MediaPrepare]: z.object({ assetId: id, preset: z.string() }),
  [Q.PublishStandard]: z.object({ publicationId: id, jobVersion: z.number().int() }),
  [Q.PublishAlbum]: z.object({ publicationId: id, jobVersion: z.number().int() }),
  [Q.PublishVideo]: z.object({ publicationId: id, jobVersion: z.number().int() }),
  [Q.PublishVerify]: z.object({ publicationId: id }),
  [Q.PublishReconcile]: z.object({ publicationId: id }),
  [Q.AgentRecover]: z.object({ publicationId: id, attemptId: id, reason: z.string() }),
  [Q.SchedulerTick]: z.object({}).passthrough(),
} satisfies Record<QueueName, z.ZodTypeAny>;

export type JobPayload<Q extends QueueName> = z.infer<(typeof JobSchemas)[Q]>;

export function parseJob<N extends QueueName>(queue: N, data: unknown): JobPayload<N> {
  return JobSchemas[queue].parse(data) as JobPayload<N>;
}

export const PUBLISH_QUEUE_BY_WORKFLOW = {
  STANDARD: Q.PublishStandard,
  ALBUM: Q.PublishAlbum,
  VIDEO: Q.PublishVideo,
} as const;
