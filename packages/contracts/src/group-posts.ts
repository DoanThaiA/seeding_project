import { z } from 'zod';
import { GroupPostSchedule } from './group-post-schedule';

export const GROUP_POST_KIND = 'group-post';
export const GROUP_POST_MAX_GROUPS = 20;
export const GROUP_POST_MAX_TEXT = 10_000;
export const GROUP_POST_WAIT_MS = 30 * 60_000;
export const GROUP_POST_ATTEMPT_MS = 3 * 60_000;
export const GROUP_POST_RETRIES = 60;
export const GROUP_POST_VERIFY_WAIT_MS = 5 * 60_000;
export const GROUP_POST_VERIFY_ATTEMPT_MS = 90_000;
export const GROUP_SEARCH_KIND = 'group-search';
export const GROUP_SEARCH_WAIT_MS = 4 * 60_000;
export const GROUP_SEARCH_MAX_KEYWORD = 120;
export const GROUP_SEARCH_LIMIT = 30;

export const GroupPostInput = z.object({
  targetId: z.string().uuid(),
  requestId: z.string().regex(/^[a-f0-9]{32}$/),
  groupUrls: z.array(z.string().trim().min(1).max(2000)).min(1).max(GROUP_POST_MAX_GROUPS),
  text: z.string().max(GROUP_POST_MAX_TEXT).refine(text => text.trim().length > 0, 'Nhập nội dung bài đăng.'),
  schedule: GroupPostSchedule.default({ mode: 'now' }),
});

export const GroupPostData = GroupPostInput.pick({ requestId: true, text: true }).extend({
  targetExternalId: z.string(),
  permalink: z.string().optional(),
  submittedAt: z.string().datetime().optional(),
  verification: z.object({ id: z.string().uuid(), requestedAt: z.string().datetime() }).optional(),
});

export const GroupPostConfirmation = z.discriminatedUnion('status', [
  z.object({ status: z.literal('POSTED'), permalink: z.string().trim().min(1).max(2000) }),
  z.object({ status: z.literal('PENDING_APPROVAL') }),
  z.object({ status: z.literal('FAILED') }),
]);

export const GroupSearchInput = z.object({
  targetId: z.string().uuid(),
  keyword: z.string().trim().min(1, 'Nhập từ khóa tìm group.').max(GROUP_SEARCH_MAX_KEYWORD),
});

const GroupSearchResult = z.object({ name: z.string().min(1).max(250), url: z.string().url() });
export type GroupSearchResult = z.infer<typeof GroupSearchResult>;

export const GroupSearchData = GroupSearchInput.pick({ keyword: true }).extend({
  targetExternalId: z.string(),
  groups: z.array(GroupSearchResult).max(GROUP_SEARCH_LIMIT),
});

export interface GroupSearchRun {
  status: string;
  message: string | null;
  groups: GroupSearchResult[];
}

export type GroupPostReceipt = { status: 'POSTED'; permalink: string } | { status: 'PENDING_APPROVAL'; approvalConfirmed: boolean };

export interface GroupPostRun {
  id: string;
  groupUrl: string;
  excerpt: string;
  status: string;
  message: string | null;
  permalink?: string;
  checking?: boolean;
  createdAt: string;
  /** When the post is due (scheduled posts); null = as soon as a worker is free. */
  scheduledAt: string | null;
  target: { code: string; name: string };
}

/** The moment a run's waiting time starts: its scheduled time, or its creation. */
export const groupPostStart = (run: { createdAt: Date; scheduledAt?: Date | null }) => run.scheduledAt ?? run.createdAt;
export const groupPostActive = (status: string) => ['QUEUED', 'RUNNING', 'COMMITTING'].includes(status);
export const groupPostNeedsVerification = (status: string) => status === 'UNKNOWN' || status === 'PENDING_APPROVAL';
export const groupPostVerificationActive = (verification: { requestedAt: string } | undefined, now: Date) =>
  !!verification && +now < Date.parse(verification.requestedAt) + GROUP_POST_VERIFY_WAIT_MS;
