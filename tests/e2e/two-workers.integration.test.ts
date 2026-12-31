import { TARGET_HEALTH_KIND, Q } from '@seedingsys/contracts';
import { accountResource, activeLease } from '@seedingsys/db';
import { FbWebPublishConnector } from '@seedingsys/connectors-fb-web';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConfigController } from '../../apps/api/src/config.controller';
import { handleSourcePoll } from '../../apps/worker-browser/src/handlers/source-poll';
import { handleTargetBrowser } from '../../apps/worker-browser/src/handlers/target-browser';
import { createHarness, MIN, type Harness } from '../helpers/harness';

describe('two worker machines on one queue', () => {
  let h: Harness;
  let config: ConfigController;
  let targetId: string;
  let first: string;
  let second: string;
  const run = (id: string) => h.db.targetBrowserRun.findUniqueOrThrow({ where: { id } });
  const owner = async () => (await h.db.browserProfile.findUnique({ where: { targetId } }))?.workerNodeId;
  const openLogin = () => vi.spyOn(FbWebPublishConnector.prototype, 'openForManualLogin')
    .mockResolvedValue({ closed: Promise.resolve(), close: async () => undefined } as never);

  beforeEach(async () => {
    h = await createHarness({ codes: [1] });
    config = new ConfigController(h.db, h.clock);
    targetId = h.ids.targets.B1;
    await h.db.targetAccount.update({ where: { id: targetId }, data: { connector: 'fb-web' } });
    first = (await h.db.workerNode.findFirstOrThrow()).id;
    second = (await h.db.workerNode.create({ data: { name: 'browser:second', kind: 'BROWSER', lastHeartbeatAt: h.clock.now() } })).id;
  });
  afterEach(async () => { vi.restoreAllMocks(); await h.close(); });

  it.each(['login', TARGET_HEALTH_KIND, 'scan', 'comment-post-preview'])('puts a %s run back for the machine that holds the account', async kind => {
    const open = openLogin();
    const { id } = await h.db.targetBrowserRun.create({ data: { targetId, kind, createdAt: h.clock.now() } });
    await handleTargetBrowser(h.browser, id, second, 0);
    expect(await run(id)).toMatchObject({ status: 'QUEUED', message: 'Đang chờ máy worker giữ hồ sơ Facebook.' });
    expect(await h.db.outboxEvent.count({ where: { queue: Q.TargetBrowser, startAfter: { not: null } } })).toBe(1);
    expect(await activeLease(h.db, accountResource(targetId), h.clock.now())).toBeNull();
    expect(open).not.toHaveBeenCalled();
    expect(await owner()).toBe(first);
  });

  it('stops waiting when the machine that holds the account never comes back', async () => {
    const { id } = await h.db.targetBrowserRun.create({ data: { targetId, kind: 'login', createdAt: h.clock.now() } });
    h.advance(60 * MIN);
    await handleTargetBrowser(h.browser, id, second, 0);
    expect(await run(id)).toMatchObject({ status: 'FAILED', message: 'Yêu cầu đã hết thời gian.' });
  });

  it('opens a new account on the chosen machine only', async () => {
    const open = openLogin();
    await h.db.browserProfile.delete({ where: { targetId } });
    await expect(config.browserAction(targetId, { kind: 'login' })).rejects.toThrow('Có nhiều máy worker');
    const { id } = await config.browserAction(targetId, { kind: 'login', workerNodeId: second });
    await handleTargetBrowser(h.browser, id, first, 0);
    expect(open).not.toHaveBeenCalled();
    expect(await owner()).toBeUndefined();
    await handleTargetBrowser(h.browser, id, second, 0);
    expect(open).toHaveBeenCalledTimes(1);
    expect(await run(id)).toMatchObject({ status: 'DONE' });
    expect(await owner()).toBe(second);
  });

  it('moves an account to another machine once its login window opens there', async () => {
    openLogin();
    const { id } = await config.browserAction(targetId, { kind: 'login', workerNodeId: second });
    expect(await owner()).toBe(first);
    await handleTargetBrowser(h.browser, id, first, 0);
    expect(await owner()).toBe(first);
    await handleTargetBrowser(h.browser, id, second, 0);
    expect(await owner()).toBe(second);
  });

  it('lists connected machines and refuses one that is offline', async () => {
    expect(await config.browserRuns(targetId)).toMatchObject({ workerNodeId: first,
      workers: [{ id: second, name: 'second', online: true }, { id: first, name: 'test', online: true }] });
    await h.db.workerNode.update({ where: { id: second }, data: { lastHeartbeatAt: new Date(+h.clock.now() - 3 * MIN) } });
    expect((await config.browserRuns(targetId)).workers.map((worker: { id: string }) => worker.id)).toEqual([first]);
    await expect(config.browserAction(targetId, { kind: 'login', workerNodeId: second })).rejects.toThrow('chưa kết nối');
    // An account that already has a machine keeps it without choosing again.
    await expect(config.browserAction(targetId, { kind: 'login' })).resolves.toMatchObject({ status: 'QUEUED' });
  });

  it('puts a source read back for the machine that holds the session, and reports it only when that machine is away', async () => {
    const readSince = vi.fn(async () => ({ posts: [], nextWatermark: {}, incomplete: [] }));
    h.browser.registry.addReader({ key: 'fb-session', readSince } as never);
    const sourceId = h.ids.sources.A1;
    await h.db.source.update({ where: { id: sourceId }, data: { connector: 'fb-session' } });
    const other = { ...h.browser, actor: 'browser:second' };
    const job = { sourceId, scheduled: true, requestedAt: h.clock.now().toISOString() };
    expect((await handleSourcePoll(other, job, 0)).outcome).toBe('OTHER_WORKER');
    expect(await h.db.outboxEvent.findFirst({ where: { queue: Q.SourcePoll } })).toMatchObject({
      payload: job, startAfter: new Date(+h.clock.now() + 5000), singletonKey: sourceId });
    expect((await h.db.source.findUniqueOrThrow({ where: { id: sourceId } })).lastError).toBeNull();
    expect(readSince).not.toHaveBeenCalled();
    h.advance(3 * MIN);
    expect((await handleSourcePoll(other, job, 0)).outcome).toBe('READ_ERROR');
    expect((await h.db.source.findUniqueOrThrow({ where: { id: sourceId } })).lastError).toContain('mất kết nối');
    expect((await handleSourcePoll(h.browser, job, 0)).outcome).toBe('OK');
    expect(readSince).toHaveBeenCalledTimes(1);
  });

  it('keeps the posts already stored when a read is interrupted, and finishes on the next read', async () => {
    const post = (n: number) => ({ externalId: 'p' + n, identityConfidence: 'HIGH' as const, permalink: 'https://www.facebook.com/1/posts/' + n,
      text: 'Bài số ' + n, contentType: 'MULTI_PHOTO' as const, isPinned: false, isShared: false, incomplete: [],
      media: [1, 2, 3].map(i => ({ kind: 'image' as const, ref: n + '-' + i, sourceUrl: 'https://cdn.test/' + n + i })) });
    h.browser.registry.addReader({ key: 'fb-session', readSince: async () => ({ posts: [post(1), post(2)], nextWatermark: { at: 1 }, incomplete: [] }) } as never);
    const sourceId = h.ids.sources.A1;
    await h.db.source.update({ where: { id: sourceId }, data: { connector: 'fb-session' } });
    // The connection drops once, right after the first post is in.
    const real = h.db.$transaction.bind(h.db);
    let calls = 0;
    const db = new Proxy(h.db, { get: (target, key) => key !== '$transaction' ? Reflect.get(target, key)
      : async (...args: Parameters<typeof real>) => {
        if (await h.db.sourcePost.count() === 1 && !calls++) throw new Error('mất mạng');
        return (real as (...a: unknown[]) => unknown)(...args);
      } });
    const job = { sourceId, requestedAt: h.clock.now().toISOString() };
    await expect(handleSourcePoll({ ...h.browser, db }, job, 0)).rejects.toThrow('mất mạng');
    expect(await h.db.sourcePost.count()).toBe(1);
    expect((await h.db.source.findUniqueOrThrow({ where: { id: sourceId } })).lastSuccessAt).toBeNull();
    expect(await handleSourcePoll(h.browser, job, 1)).toMatchObject({ outcome: 'OK', counts: { UNCHANGED: 1, NEW_POST: 1 } });
    expect(await h.db.postAsset.count()).toBe(6);
    expect(await h.db.outboxEvent.count({ where: { queue: Q.AssetFetch } })).toBe(6);
    expect(await h.db.commentScan.count()).toBe(2);
  });
});
