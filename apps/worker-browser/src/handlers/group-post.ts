import type { PublishSession } from '@seedingsys/connectors-core';
import { GROUP_POST_ATTEMPT_MS, GROUP_POST_KIND, GROUP_POST_RETRIES, GROUP_POST_WAIT_MS, GroupPostData, Q,
  GROUP_POST_IMAGE_TYPES, GROUP_POST_VERIFY_ATTEMPT_MS, groupPostActive, groupPostStart, groupPostNeedsVerification, groupPostVerificationActive,
  type GroupPostImage } from '@seedingsys/contracts';
import { accountResource, acquireLease, activeKillSwitch, assertLeaseHeld, audit, enqueue, json, releaseLease, tx } from '@seedingsys/db';
import { facebookGroupPostLink, facebookGroupUrl, facebookPostId, RetryLaterError, sha256 } from '@seedingsys/domain';
import type { BrowserCtx } from '../ctx';
import { withTimeout } from '../runtime/timeout';

const uncertainMessage = 'Mở group trên Facebook để kiểm tra kết quả trước khi gửi lại.';
const waitingForLink = 'Chưa có liên kết bài đã đăng. Có thể kiểm tra lại trên Facebook.';

export async function handleGroupPost(ctx: BrowserCtx, runId: string, nodeId: string, retryCount: number) {
  const { db, clock } = ctx;
  const where = { id: runId, kind: GROUP_POST_KIND };
  const run = await db.targetBrowserRun.findFirst({ where, include: { target: { include: { profile: true } } } });
  if (!run || !groupPostActive(run.status)) return;

  const target = run.target;
  // A scheduled post that reached the worker early waits for its time instead of posting.
  if (run.status === 'QUEUED' && run.scheduledAt && +run.scheduledAt > +clock.now() + 60_000) {
    await tx(db, t => enqueue(t, Q.GroupPost, { runId }, { startAfter: run.scheduledAt! }));
    return;
  }
  const expiresAt = +groupPostStart(run) + GROUP_POST_WAIT_MS;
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
  const controls: { targetId: string; connector: string; contentType: string } = { targetId: target.id, connector: target.connector, contentType: 'TEXT' };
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
    if (data.images.length) controls.contentType = data.images.length > 1 ? 'MULTI_PHOTO' : 'SINGLE_PHOTO';
    if (await activeKillSwitch(db, controls)) throw new Error('Đang bật công tắc dừng cho lượt đăng này.');
    const images = await loadImages(ctx, data.images);
    const ref = { ...target, profileDir: profile.profileDir };
    const connector = ctx.registry.publisher(target.connector);
    if (!connector.capabilities(ref).TEXT) throw new Error('Phiên Facebook chưa bật chức năng đăng bài văn bản.');

    let submittedAt: string | undefined;
    const receipt = await withTimeout((async () => {
      session = await withTimeout(connector.openSession(ref), 40_000, 'mở hồ sơ Facebook', late => late.close());
      if (!session.postToGroup || !(await session.checkIdentity(target.externalId)).ok) {
        throw new Error('Hồ sơ B cần đăng nhập đúng tài khoản Facebook.');
      }
      return session.postToGroup({ group, text: data.text, images }, async () => {
        abort.signal.throwIfAborted();
        await tx(db, async t => {
          const now = clock.now();
          if (+now >= expiresAt || !await assertLeaseHeld(t, lease, now, 20_000)) throw new Error('Phiên đăng đã hết hiệu lực.');
          if (await activeKillSwitch(t, controls)) throw new Error('Lượt đăng vừa được tạm dừng.');
          const ready = await t.targetAccount.findFirst({ where: { id: target.id, enabled: true, connector: target.connector,
            externalId: target.externalId, profile: { is: { id: profile.id, profileDir: profile.profileDir, workerNodeId: profile.workerNodeId } } },
            select: { id: true } });
          const changed = ready && await t.targetBrowserRun.updateMany({ where: { ...where, status: 'RUNNING' },
            data: { status: 'COMMITTING', results: json({ ...data, submittedAt: now.toISOString() }) } });
          if (!changed?.count) throw new Error('Hồ sơ hoặc lượt đăng vừa thay đổi.');
          submittedAt = now.toISOString();
        });
        abort.signal.throwIfAborted();
      });
    })(), GROUP_POST_ATTEMPT_MS, 'đăng bài vào group');

    if (!submittedAt) throw new Error('Phiên Facebook chưa xác thực bước gửi.');
    await tx(db, async t => {
      const link = receipt.status === 'POSTED' ? facebookGroupPostLink(receipt.permalink) : null;
      const status = link ? 'POSTED' : 'PENDING_APPROVAL';
      const changed = await t.targetBrowserRun.updateMany({ where: { ...where, status: 'COMMITTING' }, data: {
        status,
        message: link ? 'Đã xác thực liên kết bài trên Facebook.'
          : receipt.status === 'PENDING_APPROVAL' && receipt.approvalConfirmed ? 'Facebook báo bài đang chờ quản trị viên duyệt.' : waitingForLink,
        results: json({ ...data, submittedAt, ...(link && { permalink: link.url.href }) }),
      } });
      if (changed.count) await audit(t, { entityType: 'target', entityId: target.id, action: 'group_post_result', actor: ctx.actor,
        at: clock.now(), data: { runId, groupUrl: group.href, status, permalink: link?.url.href ?? null } });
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

/** The post's photos from Cloudflare R2, checked against the size and SHA-256 recorded at upload. */
async function loadImages(ctx: BrowserCtx, images: GroupPostImage[]) {
  if (!images.length) return [];
  const store = ctx.sharedStore;
  if (!store) throw new Error('Máy đăng bài chưa cấu hình kho ảnh Cloudflare R2 nên chưa đăng được bài có ảnh.');
  return Promise.all(images.map(async (image, index) => {
    const buffer = await store.get(image.key).catch(() => {
      throw new Error(`Không tải được ảnh ${index + 1} từ kho Cloudflare.`);
    });
    if (buffer.length !== image.size || sha256(buffer) !== image.checksum) throw new Error(`Ảnh ${index + 1} trong kho đã thay đổi.`);
    return { name: `anh-${index + 1}.${GROUP_POST_IMAGE_TYPES[image.mime]}`, mimeType: image.mime, buffer };
  }));
}

export async function handleGroupPostVerification(ctx: BrowserCtx, runId: string, verificationId: string, nodeId: string, retryCount: number) {
  const { db, clock } = ctx;
  const run = await db.targetBrowserRun.findFirst({ where: { id: runId, kind: GROUP_POST_KIND },
    include: { target: { include: { profile: true } } } });
  if (!run || !groupPostNeedsVerification(run.status)) return;
  const { verification, ...data } = GroupPostData.parse(run.results);
  if (verification?.id !== verificationId) return;
  const target = run.target;
  const where = { id: run.id, kind: GROUP_POST_KIND, status: run.status,
    results: { path: ['verification', 'id'], equals: verificationId } };
  const finish = (message: string) => db.targetBrowserRun.updateMany({ where,
    data: { message, results: json(data) } });
  if (!groupPostVerificationActive(verification, clock.now())) {
    await finish('Lượt kiểm tra đã hết thời gian chờ. Có thể kiểm tra lại.');
    return;
  }
  const profile = target.profile;
  const group = facebookGroupUrl(run.profileUrl ?? '');
  if (!group || !target.enabled || target.connector !== 'fb-web' || !profile || target.externalId !== data.targetExternalId) {
    await finish('Group hoặc hồ sơ Facebook đã thay đổi. Kiểm tra lại cấu hình hồ sơ.');
    return;
  }
  const lease = profile.workerNodeId && profile.workerNodeId !== nodeId ? null :
    await acquireLease(db, { resource: accountResource(target.id), holder: ctx.workerId,
      ttlMs: GROUP_POST_VERIFY_ATTEMPT_MS + 30_000, now: clock.now(), purpose: 'group-post-verification' });
  if (!lease) {
    if (retryCount < GROUP_POST_RETRIES) throw new RetryLaterError('Đang chờ hồ sơ Facebook để kiểm tra bài.');
    await finish('Hồ sơ Facebook đang bận. Có thể kiểm tra lại.');
    return;
  }

  let session: PublishSession | undefined;
  try {
    session = await withTimeout(ctx.registry.publisher(target.connector).openSession({ ...target, profileDir: profile.profileDir }),
      35_000, 'mở hồ sơ kiểm tra bài đã đăng', late => late.close());
    const permalink = await withTimeout((async () => {
      if (!session?.findPublishedGroupPost || !(await session.checkIdentity(target.externalId)).ok) {
        throw new Error('Hồ sơ B cần đăng nhập đúng tài khoản Facebook.');
      }
      // A post that waited for approval shows the time an admin approved it, which can be days after it was sent:
      // look from the send up to now, and skip posts already linked to the account's other sends to this group.
      const from = data.submittedAt ? Date.parse(data.submittedAt) - 1000 : +run.createdAt - 1000;
      const others = await db.targetBrowserRun.findMany({ select: { results: true },
        where: { kind: GROUP_POST_KIND, targetId: target.id, profileUrl: run.profileUrl, status: 'POSTED', id: { not: run.id } } });
      const exclude = others.flatMap(({ results }) => {
        const href = (results as { permalink?: unknown } | null)?.permalink;
        const id = typeof href === 'string' && URL.canParse(href) ? facebookPostId(new URL(href)) : null;
        return id ? [id] : [];
      });
      return session.findPublishedGroupPost({ group, text: data.text, from: new Date(from), to: clock.now(), exclude });
    })(), 50_000, 'kiểm tra bài đã đăng');
    const link = permalink && facebookGroupPostLink(permalink);
    await tx(db, async t => {
      const now = clock.now();
      if (!await assertLeaseHeld(t, lease, now)) throw new Error('Phiên kiểm tra đã hết hiệu lực.');
      const status = link ? 'POSTED' : 'PENDING_APPROVAL';
      const changed = await t.targetBrowserRun.updateMany({ where, data: { status,
        message: link ? 'Đã xác thực liên kết bài trên Facebook.' : waitingForLink,
        results: json({ ...data, ...(link && { permalink: link.url.href }) }),
      } });
      if (changed.count) await audit(t, { entityType: 'target', entityId: target.id, action: 'group_post_verified', actor: ctx.actor,
        at: now, data: { runId, status, permalink: link ? link.url.href : null } });
    });
  } catch (error) {
    const detail = error instanceof Error ? error.message.split('\n')[0].slice(0, 220) : 'Phiên kiểm tra bị gián đoạn.';
    await finish(`Chưa kiểm tra được trên Facebook. ${detail}`);
  } finally {
    if (session) await withTimeout(session.close(), 10_000, 'đóng phiên Facebook').catch(() => undefined);
    await releaseLease(db, lease, clock.now());
  }
}
