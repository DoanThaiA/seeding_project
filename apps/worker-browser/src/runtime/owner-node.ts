import { WORKER_ONLINE_MS } from '@seedingsys/contracts';
import type { BrowserCtx } from '../ctx';

type Profile = { workerNode?: { name: string; lastHeartbeatAt: Date | null } | null } | null | undefined;

/** Every worker reads the same queues, but a Facebook session lives on one machine. */
export const onOtherWorker = (ctx: BrowserCtx, profile: Profile) => !!profile?.workerNode && profile.workerNode.name !== ctx.actor;

export const ownerOnline = (ctx: BrowserCtx, profile: Profile) => {
  const seen = profile?.workerNode?.lastHeartbeatAt;
  return !!seen && +ctx.clock.now() - +seen < WORKER_ONLINE_MS;
};

/** When to offer the job again: soon while the owner is connected, rarely while it is away. */
export const handBackAt = (ctx: BrowserCtx, profile: Profile) => new Date(+ctx.clock.now() + (ownerOnline(ctx, profile) ? 5000 : 60_000));
