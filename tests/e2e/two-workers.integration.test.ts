import { TARGET_HEALTH_KIND, Q } from '@seedingsys/contracts';
import { accountResource, activeLease } from '@seedingsys/db';
import { FbWebPublishConnector } from '@seedingsys/connectors-fb-web';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConfigController } from '../../apps/api/src/config.controller';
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
});
