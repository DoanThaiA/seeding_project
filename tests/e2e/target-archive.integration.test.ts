import { afterEach, describe, expect, it } from 'vitest';
import { ConfigController } from '../../apps/api/src/config.controller';
import { accountResource, acquireLease, releaseLease } from '@seedingsys/db';
import { createHarness, type Harness } from '../helpers/harness';

const actor = { role: 'admin', actor: 'target-admin-test' } as const;

describe('removing a destination account', () => {
  let harness: Harness | undefined;
  afterEach(async () => { await harness?.close(); });

  it('removes the account from configuration, stops queued work and keeps the published link', async () => {
    const h = harness = await createHarness({ codes: [1, 2] });
    const config = new ConfigController(h.db, h.clock);
    const targetId = h.ids.targets.B1;
    const otherId = h.ids.targets.B2;
    const { id: mappingId } = await h.db.sourceTargetMapping.findFirstOrThrow({ where: { targetId } });
    const permalink = 'https://www.facebook.com/groups/cong-dong/posts/123/';
    const posted = await h.db.targetBrowserRun.create({ data: { targetId, kind: 'group-post', status: 'POSTED', results: { permalink } } });
    const queued = await h.db.targetBrowserRun.create({ data: { targetId, kind: 'login', status: 'QUEUED' } });
    const slotAt = new Date(+h.clock.now() + 60_000);
    const scheduled = await h.db.publicationSlot.create({ data: { targetId, slotAt } });
    const other = await h.db.publicationSlot.create({ data: { targetId: otherId, slotAt } });

    await expect(config.deleteTarget(targetId, actor)).resolves.toEqual({ ok: true });
    await expect(config.deleteTarget(targetId, actor)).resolves.toEqual({ ok: true });
    expect((await config.targets()).map(target => target.id)).toEqual([otherId]);
    expect((await config.mappings()).some(mapping => mapping.targetId === targetId)).toBe(false);
    expect((await config.targetHealth()).some(target => target.id === targetId)).toBe(false);
    await expect(config.updateTarget(targetId, { enabled: true }, actor)).rejects.toThrow('Không tìm thấy tài khoản đích');
    await expect(config.browserAction(targetId, { kind: 'login' })).rejects.toThrow('Chọn tài khoản Facebook đã lưu');
    await expect(config.updateMapping(mappingId, { enabled: true }, actor)).rejects.toThrow('Không tìm thấy luồng');
    await expect(h.db.targetAccount.findUniqueOrThrow({ where: { id: targetId } })).resolves.toMatchObject({ enabled: false, archivedAt: h.clock.now() });
    await expect(h.db.targetBrowserRun.findUniqueOrThrow({ where: { id: queued.id } })).resolves.toMatchObject({ status: 'FAILED' });
    await expect(h.db.targetBrowserRun.findUniqueOrThrow({ where: { id: posted.id } })).resolves.toMatchObject({ status: 'POSTED', results: { permalink } });
    await expect(h.db.publicationSlot.findUniqueOrThrow({ where: { id: scheduled.id } })).resolves.toMatchObject({ status: 'MISSED', reason: 'TARGET_ARCHIVED' });
    await expect(h.db.publicationSlot.findUniqueOrThrow({ where: { id: other.id } })).resolves.toMatchObject({ status: 'PLANNED' });
    expect(await h.db.auditEvent.count({ where: { entityId: targetId, action: 'archived' } })).toBe(1);
  });

  it('keeps the account active while a browser session uses it', async () => {
    const h = harness = await createHarness({ codes: [1] });
    const config = new ConfigController(h.db, h.clock);
    const targetId = h.ids.targets.B1;
    const lease = await acquireLease(h.db, { resource: accountResource(targetId), holder: 'browser-test',
      ttlMs: 60_000, now: h.clock.now() });
    expect(lease).toBeTruthy();
    await expect(config.deleteTarget(targetId, actor)).rejects.toThrow('Hồ sơ đang được sử dụng');
    expect((await config.targets())[0]).toMatchObject({ id: targetId, enabled: true, archivedAt: null });
    await releaseLease(h.db, lease!, h.clock.now());
    await expect(config.deleteTarget(targetId, actor)).resolves.toEqual({ ok: true });
  });
});
