import { z } from 'zod';
import { ProfileDetailsSnapshot } from './profile-details';

export const FRIEND_COLLECTION_KIND = 'friend-collection';
export const FRIEND_COLLECTION_MAX_PROFILES = 100;
export const FRIEND_COLLECTION_READ_MS = 45 * 60_000;
export const FRIEND_COLLECTION_STALL_MS = 60 * 60_000;

export const FriendCollectionInput = z.object({
  targetId: z.string().uuid(),
  profileUrl: z.string().trim().min(1).max(2000),
  profileLimit: z.number().int().min(1).max(FRIEND_COLLECTION_MAX_PROFILES),
});

const friend = z.object({
  name: z.string(),
  url: z.string().url(),
  details: ProfileDetailsSnapshot.pick({ bio: true, intro: true, sections: true }).partial({ sections: true }).optional(),
});

export const FriendCollectionResult = z.object({
  discovered: z.number().int().nonnegative(),
  listStatus: z.enum(['PENDING', 'LIMIT', 'EXHAUSTED', 'PARTIAL', 'UNAVAILABLE']),
  profiles: z.array(friend),
});

export type FriendCollectionResult = z.infer<typeof FriendCollectionResult>;
export type FriendCollectionProfile = FriendCollectionResult['profiles'][number];

export interface FriendCollectionRun {
  id: string;
  profileUrl: string | null;
  profileLimit: number;
  status: string;
  message: string | null;
  createdAt: string;
  target: { code: string; name: string };
}
