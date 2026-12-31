import { z } from 'zod';

/** A worker counts as connected while its last heartbeat (sent every 20 s) is newer than this. */
export const WORKER_ONLINE_MS = 2 * 60_000;

/** Stored on a 'login' TargetBrowserRun: the worker machine that must open the window and keep the account. */
export const TargetLoginRequest = z.object({ workerNodeId: z.string().uuid() });
export type TargetLoginRequest = z.infer<typeof TargetLoginRequest>;
