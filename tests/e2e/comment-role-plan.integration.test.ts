import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FbGraphReadConnector } from '@seedingsys/connectors-fb-graph';
import { COMMENT_ROLE_PREPARE_MS, Q, type JobPayload } from '@seedingsys/contracts';
import { dispatchBacklogItem, ingestPost, type PublicationComment } from '@seedingsys/db';
import { LlmGateway, type CommentRoleInput } from '@seedingsys/llm';
import { CommentRolesController } from '../../apps/api/src/comment-roles.controller';
import { LibraryController } from '../../apps/api/src/library.controller';
import { handleCommentPublish } from '../../apps/worker-browser/src/handlers/comment-publish';
import { handleCommentScan } from '../../apps/worker-browser/src/handlers/comment-scan';
import { handlePublish } from '../../apps/worker-browser/src/handlers/publish';
import { handleCommentRolePlan } from '../../apps/worker-core/src/handlers/comment-role-plan';
import { dispatchAutomaticComments } from '../../apps/worker-core/src/maintenance/automatic-comments';
import { dispatchCommentRolePlans, dispatchDueRoleComment } from '../../apps/worker-core/src/maintenance/comment-role-plans';
import { createHarness, MIN, type Harness } from '../helpers/harness';

const actor = { role: 'admin', actor: 'comment-roles-test' } as const;
const destination = 'https://www.facebook.com/200/posts/456';
const original = new Date('2026-05-01T12:00:00Z');
const originalBody = 'Tác giả\n\nNên bật strict trong TypeScript 🙂\nhttps://s.shopee.vn/fixture';

describe('comment role approval and delivery', () => {
  let h: Harness;
  let roles: CommentRolesController;
  let library: LibraryController;
  let postId: string;
  let b1: string;
  let b2: string;
  let b3: string;

  beforeEach(async () => {
    h = await createHarness({ codes: [1, 2, 3] });
    library = new LibraryController(h.db, h.clock);
    roles = new CommentRolesController(h.db, h.clock);
    ({ B1: b1, B2: b2, B3: b3 } = h.ids.targets);
    const sourceId = h.ids.sources.A1;
    await h.db.targetAccount.update({ where: { id: b1 }, data: { audience: 'PUBLIC' } });
    await h.db.$transaction(t => ingestPost(t, { sourceId, connector: 'fake', now: h.clock.now(), baseline: false, actor: actor.actor,
      post: { externalId: '100_123', permalink: 'https://www.facebook.com/100/posts/123', text: 'Thảo luận TypeScript',
        contentType: 'TEXT', identityConfidence: 'HIGH', media: [], incomplete: [], isPinned: false, isShared: false } }));
    await h.drain();
    const source = await h.db.sourcePost.findFirstOrThrow({ where: { sourceId } });
    postId = source.id;
    const variant = await h.db.contentVariant.findFirstOrThrow({ where: { sourcePostId: postId } });
    const publicationId = await dispatchBacklogItem(h.core, variant.id);
    await handlePublish(h.browser, { publicationId, jobVersion: 1 });
    await library.confirmPublishedLink(postId, b1, { permalink: destination }, actor);
    await h.db.publication.update({ where: { id: publicationId }, data: { autoReplayComments: true } });
    await h.db.targetAccount.updateMany({ data: { connector: 'fb-web' } });
    await h.db.targetAccount.update({ where: { id: b2 }, data: { profileDetails: {
      sourceCode: 'A2', requestId: randomUUID(), syncedAt: h.clock.now().toISOString(), targetExternalId: 'fb-B2', snapshot: {
      url: 'https://www.facebook.com/profile.php?id=200', name: 'Lê Thị Mai', bio: 'Kỹ sư phần mềm TypeScript',
      intro: [], sections: [], capturedAt: h.clock.now().toISOString(),
    } } } });
    await h.db.source.update({ where: { id: sourceId }, data: { connector: 'fb-graph', externalRef: '100' } });
  });
  afterEach(async () => { await h.close(); });

  async function scan(missingReply = false) {
    const at = (minutes: number) => new Date(+original + minutes * MIN).toISOString();
    const profile = { id: '301', name: 'Nguyễn Thị Thu' };
    h.browser.registry.addReader(new FbGraphReadConnector({ tokens: { A1: 'test' }, fetch: async input => {
      const path = new URL(String(input)).pathname;
      if (path.includes('100_201')) return missingReply ? Response.json({ wrong: [] }) : Response.json({ data: [
        { id: '100_202', message: 'Cảm ơn bạn đã góp ý', from: { id: '100', name: 'Tác giả nguồn' }, created_time: at(5), comment_count: 1 },
      ] });
      if (path.includes('100_202')) return Response.json({ data: [
        { id: '100_203', message: 'Tôi đã chạy lại kiểm thử', from: profile, created_time: at(10) },
      ] });
      return Response.json({ data: [
        { id: '100_201', message: originalBody, from: profile, created_time: at(0), comment_count: 1 },
        { id: '100_204', message: 'Nhóm đang tìm hiểu', from: { id: '999', name: 'CLB lập trình' }, created_time: at(480) },
      ] });
    } }));
    const queued = await library.queueComments(postId, actor, { archiveOnly: true, roleTargetId: b1 });
    const job = await h.db.outboxEvent.findFirstOrThrow({ where: { queue: Q.CommentScan }, orderBy: { id: 'desc' } });
    await handleCommentScan(h.browser, job.payload as JobPayload<typeof Q.CommentScan>);
    return queued;
  }

  async function prepare() {
    const plan = await roles.start(postId, b1, actor);
    const assignCommentRoles = vi.fn(async ({ commenters }: CommentRoleInput) => ({ output: { assignments: commenters.map(group => ({
      key: group.key, targetCode: group.name === 'CLB lập trình' ? null : 'B2',
      gender: group.name === 'CLB lập trình' ? 'UNKNOWN' as const : 'FEMALE' as const, reason: 'Đối chiếu hồ sơ kỹ thuật.',
    })) }, usage: [] }));
    const llm = new LlmGateway(h.db, { modelId: 'role-test', rewrite: h.editor.rewrite.bind(h.editor), assignCommentRoles },
      h.clock, { dailyBudgetUsd: 1, maxConcurrency: 1 });
    await handleCommentRolePlan({ ...h.core, llm }, { planId: plan.planId, requestedAt: plan.requestedAt.toISOString() });
    return { assignCommentRoles, requestedAt: plan.requestedAt.toISOString() };
  }

  it('holds automatic sending, preserves exact author and nested replies, and dispatches every approved role once when due', async () => {
    await scan();
    const saved = await h.db.sourceComment.findMany({ orderBy: { externalId: 'asc' } });
    const [root, reply, nested, unassigned] = saved;
    expect(root.text).toBe(originalBody);
    expect((await library.detail(postId)).comments.find(row => row.id === root.id)?.originalText).toBe(originalBody);
    expect(saved).toMatchObject([
      { authorExternalId: '301', isPostAuthor: false, postedAt: original, postedAtExact: true, archiveOnly: true },
      { authorExternalId: '100', isPostAuthor: true, parentExternalId: root.externalId },
      { authorExternalId: '301', parentExternalId: reply.externalId }, { authorExternalId: '999' },
    ]);
    expect(await dispatchAutomaticComments(h.core)).toBe(0);
    await expect(library.sendComments(postId, b1, actor)).rejects.toThrow('phân vai');
    const { requestedAt, assignCommentRoles } = await prepare();
    expect(assignCommentRoles).toHaveBeenCalledTimes(1);
    expect(assignCommentRoles).toHaveBeenCalledWith(expect.objectContaining({
      commenters: [
        expect.objectContaining({ name: 'Nguyễn Thị Thu', examples: [root.text, nested.text] }),
        expect.objectContaining({ name: 'CLB lập trình' }),
      ],
      personas: [expect.objectContaining({ code: 'B2', bio: 'Kỹ sư phần mềm TypeScript' }), expect.objectContaining({ code: 'B3' })],
    }));
    expect((await roles.read(postId, b1)).plan).toMatchObject({ status: 'READY', result: { assignments: [
      { commentId: root.id, targetId: b2, delayMs: 0, gender: 'FEMALE' },
      { commentId: reply.id, targetId: b1, delayMs: 5 * MIN, isPostAuthor: true },
      { commentId: nested.id, targetId: b2, delayMs: 10 * MIN },
      { commentId: unassigned.id, targetId: null, delayMs: 480 * MIN, state: 'BLOCKED' },
    ] } });
    expect(await h.db.outboxEvent.count({ where: { queue: Q.CommentPublish } })).toBe(0);
    await expect(roles.approve(postId, b1, { requestedAt, overrides: [{ authorKey: 'post-author', targetId: b3 }] }, actor)).rejects.toThrow('không hợp lệ');
    await expect(roles.approve(postId, b1, { requestedAt }, actor)).rejects.toThrow('Cần xác nhận');
    const input = { requestedAt, overrides: [{ authorKey: 'profile:999', targetId: b3 }] };
    const approval = await roles.approve(postId, b1, input, actor);
    expect(approval).toMatchObject({ scheduled: 4 });
    await roles.approve(postId, b1, input, actor);
    await expect(library.updateComment(postId, b1, reply.id, { action: 'send' }, actor)).rejects.toThrow('đến lượt');
    expect(await h.db.publicationComment.count({ where: { status: 'QUEUED' } })).toBe(1);
    expect(await dispatchCommentRolePlans(h.core)).toBe(0);

    const actual: Array<{ code: string; text: string; parentId?: string }> = [];
    let failedReplyOnce = false;
    h.browser.registry.addPublisher({ key: 'fb-web', version: 'test', capabilities: () => ({}), openSession: async target => {
      const session = await h.browser.registry.publisher('fake').openSession(target);
      session.postComment = async ({ post, text, parentId }, beforeSubmit) => {
        if (parentId === '501' && !failedReplyOnce) {
          failedReplyOnce = true;
          throw new Error('Không tìm thấy đúng bình luận cha.');
        }
        await beforeSubmit();
        actual.push({ code: target.code, text, parentId });
        const rootId = post.searchParams.get('comment_id');
        const id = String(500 + actual.length);
        return { externalId: id, permalink: destination + (rootId ? `?comment_id=${rootId}&reply_comment_id=${id}` : `?comment_id=${id}`) };
      };
      return session;
    } });
    const worker = { ...h.browser, actor: 'browser:test' };
    const latestSend = async () => {
      const event = await h.db.outboxEvent.findFirstOrThrow({ where: { queue: Q.CommentPublish }, orderBy: { id: 'desc' } });
      await handleCommentPublish(worker, event.payload as JobPayload<typeof Q.CommentPublish>);
    };
    await latestSend();
    await latestSend();
    h.advance(5 * MIN - 1);
    expect(await dispatchCommentRolePlans(h.core)).toBe(0);
    h.advance(1);
    expect(await dispatchCommentRolePlans(h.core)).toBe(1);
    await latestSend();
    expect((await roles.read(postId, b1)).plan?.replays).toMatchObject([
      { sourceCommentId: root.id, status: 'POSTED' },
      { sourceCommentId: reply.id, status: 'FAILED', sendDetail: 'Không tìm thấy đúng bình luận cha.' },
      { sourceCommentId: nested.id, status: 'APPROVED' },
      { sourceCommentId: unassigned.id, status: 'APPROVED' },
    ]);
    expect(await dispatchCommentRolePlans(h.core)).toBe(0);
    h.advance(2 * MIN);
    await library.updateComment(postId, b1, reply.id, { action: 'send' }, actor);
    await latestSend();
    const wake = await h.db.outboxEvent.findFirstOrThrow({ where: { queue: Q.CommentRoleDue }, orderBy: { id: 'desc' } });
    expect(wake.startAfter).toEqual(new Date(+approval.approvedAt + 12 * MIN - COMMENT_ROLE_PREPARE_MS));
    h.advance(5 * MIN - COMMENT_ROLE_PREPARE_MS - 1);
    expect(await dispatchDueRoleComment(h.core, (wake.payload as JobPayload<typeof Q.CommentRoleDue>).planId)).toBe(false);
    h.advance(1);
    expect(await dispatchDueRoleComment(h.core, (wake.payload as JobPayload<typeof Q.CommentRoleDue>).planId)).toBe(true);
    h.advance(COMMENT_ROLE_PREPARE_MS);
    await latestSend();
    h.advance(470 * MIN);
    expect(await dispatchCommentRolePlans(h.core)).toBe(1);
    await latestSend();
    await dispatchCommentRolePlans(h.core);
    expect(actual).toEqual([{ code: 'B2', text: root.text }, { code: 'B1', text: reply.text, parentId: '501' },
      { code: 'B2', text: nested.text, parentId: '502' }, { code: 'B3', text: unassigned.text }]);
    expect((await roles.read(postId, b1)).plan?.status).toBe('DONE');
    expect(await h.db.publicationComment.count({ where: { status: 'POSTED' } })).toBe(4);
  });

  it('assigns roles for incomplete times and holds their threads out of the schedule', async () => {
    await scan();
    await h.db.sourceComment.updateMany({ where: { externalId: '100_202' }, data: { postedAt: null, postedAtExact: null } });
    await h.db.sourceComment.updateMany({ where: { externalId: '100_204' }, data: { postedAtExact: false } });
    const { requestedAt } = await prepare();
    const comments = await h.db.sourceComment.findMany({ orderBy: { externalId: 'asc' } });
    const result = (await roles.read(postId, b1)).plan?.result;
    for (const row of comments.slice(1)) {
      expect(result?.assignments.find(assignment => assignment.commentId === row.id))
        .toMatchObject({ state: 'BLOCKED', delayMs: null, position: expect.any(Number), scheduleIssue: expect.any(String) });
    }
    expect(result?.assignments.find(assignment => assignment.commentId === comments[1].id)?.targetId).toBe(b1);
    expect(result?.assignments.find(assignment => assignment.commentId === comments[2].id)?.targetId).toBe(b2);
    const overrides = [{ authorKey: 'profile:999', targetId: b3 }];
    await expect(roles.approve(postId, b1, { requestedAt }, actor)).rejects.toThrow('Cần xác nhận');
    expect(await roles.approve(postId, b1, { requestedAt, allowPartial: true, overrides }, actor)).toMatchObject({ scheduled: 1 });
    expect(await h.db.publicationComment.count()).toBe(1);
  });

  it('drafts roles from stored comments while scanning and waits to approve the schedule', async () => {
    const { scanId } = await scan();
    await h.db.commentScan.update({ where: { id: scanId }, data: { status: 'RUNNING' } });
    const { requestedAt } = await prepare();
    expect((await roles.read(postId, b1)).plan).toMatchObject({ status: 'READY', stale: false });
    await expect(roles.approve(postId, b1, { requestedAt, allowPartial: true }, actor)).rejects.toThrow('chờ lượt quét');
    expect(await h.db.publicationComment.count()).toBe(0);
    await h.db.commentScan.update({ where: { id: scanId }, data: { status: 'COMPLETE' } });
    expect((await roles.read(postId, b1)).plan?.stale).toBe(false);
    expect(await roles.approve(postId, b1, { requestedAt, allowPartial: true }, actor)).toMatchObject({ scheduled: 3 });
  });

  it('requires renewed review after the scan changes and holds later roles when a receipt is uncertain', async () => {
    await scan(true);
    const initial = await prepare();
    expect(await roles.read(postId, b1)).toMatchObject({
      plan: { status: 'READY', stale: false }, scan: { status: 'PARTIAL', readCount: 2, expectedCount: null },
    });
    await expect(roles.approve(postId, b1, initial, actor)).rejects.toThrow('Cần xác nhận');
    h.advance(1);
    await scan();
    expect(await roles.read(postId, b1)).toMatchObject({
      plan: { status: 'READY', stale: true }, scan: { status: 'COMPLETE', readCount: 4 },
    });
    await expect(roles.approve(postId, b1, { ...initial, allowPartial: true }, actor)).rejects.toThrow('Dữ liệu nguồn đã thay đổi');
    const { requestedAt } = await prepare();
    await roles.approve(postId, b1, { requestedAt, allowPartial: true }, actor);
    const receipts = () => h.db.publicationComment.findMany({ orderBy: { rolePosition: 'asc' } });
    const [root, ...later] = await receipts();
    expect(later.every((row: PublicationComment) => row.status === 'APPROVED')).toBe(true);
    await h.db.publicationComment.update({ where: { id: root.id }, data: { status: 'UNKNOWN' } });
    h.advance(20 * MIN);
    expect(await dispatchCommentRolePlans(h.core)).toBe(0);
    await expect(roles.stop(postId, b1, actor)).rejects.toThrow('đối chiếu');
    await library.updateComment(postId, b1, root.sourceCommentId, { action: 'confirmed_absent' }, actor);
    expect(await dispatchCommentRolePlans(h.core)).toBe(0);
    await roles.stop(postId, b1, actor);
    expect(await h.db.publicationComment.count({ where: { status: 'DRAFT', rolePlanId: null, scheduledAt: null } })).toBe(3);
    expect((await roles.read(postId, b1)).plan?.status).toBe('STOPPED');
  });
});
