import type { PublicationStatus } from '@seedingsys/contracts';

export interface Profile {
  id: string;
  code: string;
  name: string;
  enabled: boolean;
}

export interface Profiles {
  sources: Array<Profile & { connector: string; lastSuccessAt: string | null; lastError: string | null; lastIncomplete: string[]; _count: { posts: number } }>;
  targets: Array<Profile & { _count: { publications: number } }>;
}

export interface Listing {
  profile: Profile;
  kind: 'source' | 'target';
  page: number;
  hasMore: boolean;
  posts: Array<{ id: string; sourceCode: string; date: string; snippet: string; contentType: string; mediaStatus: string;
    status: string; commentCount: number; scanStatus: string | null; archivedAt: string | null }>;
}

export interface Revision {
  id: string;
  text: string;
  albumTitle: string | null;
  incomplete: string[];
  mediaStatus: string;
  sharedPermalink: string | null;
  assets: Array<{ position: number; asset: { id: string; kind: string; status: string; mime: string | null } }>;
}

export interface Destination {
  target: Profile & { audience: string };
  commentRoleEligible: boolean;
  publication: { id: string; status: PublicationStatus; permalink: string | null; directLink: boolean; verifiedAt: string | null; lastReason: string | null } | null;
  variant: { id: string; caption: string | null; contentType: string; status: string; expiresAt: string | null; reviewReasons: string[];
    mediaIncomplete?: boolean; missingMedia?: number;
    audience: string; snapshotHash: string | null; revision: Revision } | null;
}

export interface CommentReplay {
  destinationId: string;
  authorTargetId: string | null;
  author: { code: string } | null;
  status: 'DRAFT' | 'APPROVED' | 'QUEUED' | 'SENDING' | 'FAILED' | 'UNKNOWN' | 'POSTED' | 'OMITTED';
  sendDetail: string | null;
  rolePlanId: string | null;
  scheduledAt: string | null;
  updatedAt: string;
  text: string;
  permalink: string | null;
}

export interface SourceComment {
  id: string;
  externalId: string;
  parentExternalId: string | null;
  authorName: string | null;
  text: string;
  originalText?: string;
  permalink: string | null;
  postedAt: string | null;
  postedAtExact: boolean | null;
  isPostAuthor: boolean | null;
  replays: CommentReplay[];
}

export interface PostDetail {
  post: { id: string; permalink: string | null; contentType: string; postedAt: string | null; firstSeenAt: string;
    archivedAt: string | null; retiredByReset: boolean };
  source: Profile & { connector: string };
  revision: Revision;
  scan: { status: 'QUEUED' | 'RUNNING' | 'COMPLETE' | 'PARTIAL' | 'FAILED'; readCount: number; expectedCount: number | null;
    detail: string | null; updatedAt: string } | null;
  canScan: boolean;
  comments: SourceComment[];
  authors: Profile[];
  rolePlans: Array<{ destinationId: string }>;
  destinations: Destination[];
}

export interface ProfileSyncOption {
  target: Profile;
  latest: {
    id: string;
    phase: 'DISCOVERING' | 'PREPARING' | 'PREPARED' | 'FAILED';
    history: boolean;
    historyDone: boolean;
    publish: boolean;
    detail: string | null;
    updatedAt: string;
    stats: {
      posts: number; toReview: number; approved: number; posted: number; changed: number; missingMedia: number;
      waiting: number; working: number; needsCheck: number; duplicates: number; blocked: number;
      comments: number; commentsDrafted: number; commentsPosted: number; scansPending: number; scansPartial: number; scansComplete: number; scansUnrequested: number;
    } | null;
  } | null;
}
