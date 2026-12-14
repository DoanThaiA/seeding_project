import type { PublishSession } from '@seedingsys/connectors-core';
import { GROUP_POST_ATTEMPT_MS, GROUP_POST_KIND, GROUP_POST_RETRIES, GROUP_POST_WAIT_MS, GroupPostData,
  groupPostActive } from '@seedingsys/contracts';
import { accountResource, acquireLease, activeKillSwitch, assertLeaseHeld, audit, json, releaseLease, tx } from '@seedingsys/db';
import { facebookGroupUrl, RetryLaterError } from '@seedingsys/domain';
import type { BrowserCtx } from '../ctx';
import { withTimeout } from '../runtime/timeout';

const uncertainMessage = 'Mở group trên Facebook để kiểm tra kết quả trước khi gửi lại.';

export async function handleGroupPost(ctx: BrowserCtx, runId: string, nodeId: string, retryCount: number) {
  const { db, clock } = ctx;
  const where = { id: runId, kind: GROUP_POST_KIND };
  const run = await db.targetBrowserRun.findFirst({ where, include: { target: { include: { profile: true } } } });
  if (!run || !groupPostActive(run.status)) return;

  const target = run.target;
  const expiresAt = +run.createdAt + GROUP_POST_WAIT_MS;
  const failQueued = (message: string) => db.targetBrowserRun.updateMany({ where: { ...where, status: 'QUEUED' },
    data: { status: 'FAILED', message } });
  const defer = async (message: string) => {
    if (retryCount < GROUP_POST_RETRIES) throw new RetryLaterError(message);
    await failQueued(message);
  };
  if (run.status === 'QUEUED' && +clock.now() >= expiresAt) {
    await failQueued('Lượt đăng đã hết thời gian chờ.');
    return;
  }
  if (target.profile?.workerNodeId && target.profile.workerNodeId !== nodeId) {
    await defer('Đang chờ worker quản lý hồ sơ Facebook.');
    return;
  }
  const lease = await acquireLease(db, { resource: accountResource(target.id), holder: ctx.workerId,
    ttlMs: GROUP_POST_ATTEMPT_MS + 60_000, now: clock.now(), purpose: GROUP_POST_KIND });
  if (!lease) {
    await defer('Hồ sơ Facebook đang bận.');
    return;
  }

  let session: PublishSession | undefined;
  const abort = new AbortController();
  const controls = { targetId: target.id, connector: target.connector, contentType: 'TEXT' as const };
  const move = (from: string, status: string, message?: string) => db.targetBrowserRun.updateMany({ where: { ...where, status: from },
    data: { status, message: message ?? null } });
  try {
    // Holding the account lease proves any previous run left in progress has stopped.
    if (run.status === 'COMMITTING') {
      await move('COMMITTING', 'UNKNOWN', uncertainMessage);
      return;
    }
    if (run.status === 'RUNNING') {
      await move('RUNNING', 'FAILED', 'Lượt đăng bị gián đoạn trước khi gửi sang Facebook.');
      return;
    }
    if (!(await move('QUEUED', 'RUNNING')).count) return;

    const profile = target.profile;
    const data = GroupPostData.parse(run.results);
    const group = facebookGroupUrl(run.profileUrl ?? '');
    if (!group || !target.enabled || target.connector !== 'fb-web' || !profile || data.targetExternalId !== target.externalId) {
      throw new Error('Group hoặc cấu hình hồ sơ Facebook đã thay đổi.');
    }
    if (await activeKillSwitch(db, controls)) throw new Error('Đang bật công tắc dừng cho lượt đăng này.');
    const ref = { ...target, profileDir: profile.profileDir };
    const connector = ctx.registry.publisher(target.connector);
    if (!connector.capabilities(ref).TEXT) throw new Error('Phiên Facebook chưa bật chức năng đăng bài văn bản.');

    const receipt = await withTimeout((async () => {
      session = await withTimeout(connector.openSession(ref), 40_000, 'mở hồ sơ Facebook', late => late.close());
      if (!session.postToGroup || !(await session.checkIdentity(target.externalId)).ok) {
        throw new Error('Hồ sơ B cần đăng nhập đúng tài khoản Facebook.');
      }
      return session.postToGroup({ group, text: data.text }, async () => {
        abort.signal.throwIfAborted();
        await tx(db, async t => {
          const now = clock.now();
          if (+now >= expiresAt || !await assertLeaseHeld(t, lease, now, 20_000)) throw new Error('Phiên đăng đã hết hiệu lực.');
          if (await activeKillSwitch(t, controls)) throw new Error('Lượt đăng vừa được tạm dừng.');
          const ready = await t.targetAccount.findFirst({ where: { id: target.id, enabled: true, connector: target.connector,
            externalId: target.externalId, profile: { is: { id: profile.id, profileDir: profile.profileDir, workerNodeId: profile.workerNodeId } } },
            select: { id: true } });
          const changed = ready && await t.targetBrowserRun.updateMany({ where: { ...where, status: 'RUNNING' }, data: { status: 'COMMITTING' } });
          if (!changed?.count) throw new Error('Hồ sơ hoặc lượt đăng vừa thay đổi.');
        });
        abort.signal.throwIfAborted();
      });
    })(), GROUP_POST_ATTEMPT_MS, 'đăng bài vào group');

    await tx(db, async t => {
      const changed = await t.targetBrowserRun.updateMany({ where: { ...where, status: 'COMMITTING' }, data: {
        status: receipt.status,
        message: receipt.status === 'UNKNOWN' ? uncertainMessage : receipt.status === 'POSTED'
          ? 'Facebook đã trả liên kết bài viết.' : 'Facebook báo bài đang chờ quản trị viên duyệt.',
        results: json(receipt.status === 'POSTED' ? { ...data, permalink: receipt.permalink } : data),
      } });
      if (changed.count) await audit(t, { entityType: 'target', entityId: target.id, action: 'group_post_result', actor: ctx.actor,
        at: clock.now(), data: { runId, groupUrl: group.href, status: receipt.status } });
    });
  } catch (error) {
    abort.abort();
    const message = error instanceof Error ? error.message.split('\n')[0].slice(0, 350) : 'Không mở được ô đăng bài trong group.';
    if (!(await move('COMMITTING', 'UNKNOWN', uncertainMessage)).count) await move('RUNNING', 'FAILED', message);
  } finally {
    if (session) await withTimeout(session.close(), 10_000, 'đóng phiên Facebook').catch(() => undefined);
    await releaseLease(db, lease, clock.now());
  }
}
