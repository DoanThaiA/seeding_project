import { z } from 'zod';
import { GroupPostSchedule } from './group-post-schedule';

export const GROUP_POST_KIND = 'group-post';
export const GROUP_POST_MAX_GROUPS = 20;
export const GROUP_POST_MAX_TEXT = 10_000;
export const GROUP_POST_WAIT_MS = 30 * 60_000;
export const GROUP_POST_ATTEMPT_MS = 3 * 60_000;
export const GROUP_POST_RETRIES = 60;
// A recheck waits behind the account's other rechecks (one at a time, up to GROUP_POST_RETRIES x 30 s).
export const GROUP_POST_VERIFY_WAIT_MS = 30 * 60_000;
export const GROUP_POST_VERIFY_ATTEMPT_MS = 90_000;
export const GROUP_SEARCH_KIND = 'group-search';
export const GROUP_SEARCH_WAIT_MS = 4 * 60_000;
export const GROUP_SEARCH_MAX_KEYWORD = 120;
export const GROUP_SEARCH_LIMIT = 30;

export const GROUP_POST_MAX_IMAGES = 10;
export const GROUP_POST_MAX_IMAGE_BYTES = 15 * 1024 * 1024;
export const GROUP_POST_IMAGE_TYPES = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif' } as const;
export type GroupPostImageType = keyof typeof GROUP_POST_IMAGE_TYPES;

/** A photo uploaded for group posts: content-addressed in the shared (Cloudflare R2) store, so the API and a Windows worker both reach it. */
export const GroupPostImage = z.object({
  key: z.string().regex(/^group-posts\/[a-f0-9]{64}\.(?:jpg|png|webp|gif)$/),
  mime: z.enum(Object.keys(GROUP_POST_IMAGE_TYPES) as [GroupPostImageType, ...GroupPostImageType[]]),
  size: z.number().int().positive().max(GROUP_POST_MAX_IMAGE_BYTES),
  checksum: z.string().regex(/^[a-f0-9]{64}$/),
}).refine(image => image.key === groupPostImageKey(image.checksum, image.mime), 'Ảnh không hợp lệ.');
export type GroupPostImage = z.infer<typeof GroupPostImage>;
export const groupPostImageKey = (checksum: string, mime: GroupPostImageType) => `group-posts/${checksum}.${GROUP_POST_IMAGE_TYPES[mime]}`;

export const GroupPostInput = z.object({
  targetId: z.string().uuid(),
  requestId: z.string().regex(/^[a-f0-9]{32}$/),
  groupUrls: z.array(z.string().trim().min(1).max(2000)).min(1).max(GROUP_POST_MAX_GROUPS),
  text: z.string().max(GROUP_POST_MAX_TEXT).refine(text => text.trim().length > 0, 'Nhập nội dung bài đăng.'),
  schedule: GroupPostSchedule.default({ mode: 'now' }),
  images: z.array(GroupPostImage).max(GROUP_POST_MAX_IMAGES, `Tối đa ${GROUP_POST_MAX_IMAGES} ảnh cho một bài.`).default([]),
});

export const GroupPostData = GroupPostInput.pick({ requestId: true, text: true, images: true }).extend({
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
  /** Number of photos attached to the post. */
  images?: number;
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

/** What a group post looks like to people, once timeouts are taken into account. */
export const GROUP_POST_OUTCOMES = ['POSTED', 'PENDING_APPROVAL', 'SCHEDULED', 'IN_PROGRESS', 'UNKNOWN', 'FAILED', 'CANCELED'] as const;
export type GroupPostOutcome = (typeof GROUP_POST_OUTCOMES)[number];
export const GROUP_POST_OUTCOME_LABELS: Record<GroupPostOutcome, string> = {
  POSTED: 'Đã đăng', PENDING_APPROVAL: 'Chờ duyệt', SCHEDULED: 'Đã hẹn giờ', IN_PROGRESS: 'Đang đăng',
  UNKNOWN: 'Cần đối chiếu', FAILED: 'Chưa đăng', CANCELED: 'Đã huỷ',
};

export function groupPostOutcome(run: { status: string; createdAt: Date; scheduledAt?: Date | null }, now: Date): GroupPostOutcome {
  const start = +groupPostStart(run);
  if (run.status === 'QUEUED' && start > +now) return 'SCHEDULED';
  if (groupPostActive(run.status)) {
    const expired = +now >= start + GROUP_POST_WAIT_MS + (run.status === 'QUEUED' ? 0 : GROUP_POST_ATTEMPT_MS);
    if (!expired) return 'IN_PROGRESS';
    return run.status === 'COMMITTING' ? 'UNKNOWN' : 'FAILED';
  }
  return (GROUP_POST_OUTCOMES as readonly string[]).includes(run.status) ? run.status as GroupPostOutcome : 'FAILED';
}

export const GROUP_POST_REPORT_MAX_DAYS = 92;
export const GroupPostReportQuery = z.object({
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  targetId: z.string().uuid().optional(),
  userId: z.string().uuid().optional(),
  outcome: z.enum(GROUP_POST_OUTCOMES).optional(),
});

export type GroupPostCounts = Record<GroupPostOutcome, number> & { total: number };

export const GROUP_POST_HISTORY_PAGE_SIZE = 50;
export const GroupPostHistoryQuery = z.object({
  outcome: z.enum(GROUP_POST_OUTCOMES).optional(),
  targetId: z.string().uuid().optional(),
  page: z.coerce.number().int().min(1).max(10_000).default(1),
});
/** Every group post the caller may see, newest first, with counts per outcome for the tabs. */
export interface GroupPostHistory {
  counts: GroupPostCounts;
  runs: Array<GroupPostRun & { outcome: GroupPostOutcome }>;
  page: number;
  pages: number;
  targets: Array<{ id: string; code: string; name: string }>;
}
export interface GroupPostReport {
  from: string;
  to: string;
  totals: GroupPostCounts;
  /** Posted ÷ posts that have a final result (posted, pending approval, failed, unknown). */
  successRate: number | null;
  byDay: Array<{ day: string } & GroupPostCounts>;
  byTarget: Array<{ id: string; code: string; name: string } & GroupPostCounts>;
  byGroup: Array<{ url: string } & GroupPostCounts>;
  byUser: Array<{ id: string | null; name: string } & GroupPostCounts>;
  failures: Array<{ message: string; count: number }>;
  posts: Array<{ id: string; groupUrl: string; excerpt: string; outcome: GroupPostOutcome; message: string | null; permalink?: string;
    at: string; scheduledAt: string | null; target: string; user: string | null }>;
  /** Filter choices for this viewer. */
  targets: Array<{ id: string; code: string; name: string }>;
  users: Array<{ id: string; name: string }>;
}
