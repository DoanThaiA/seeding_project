import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Q, RECONCILE_EXHAUSTED } from '@seedingsys/contracts';
import { prepareCommentDrafts, setControl, tx } from '@seedingsys/db';
import { handlePublish, handleReconcile } from '../../apps/worker-browser/src';
import { handleSourcePoll } from '../../apps/worker-browser/src/handlers/source-poll';
import { dispatchDuePolls, dispatchDueSlots, ensureSlots } from '../../apps/worker-core/src';
import { dispatchAutomaticComments } from '../../apps/worker-core/src/maintenance/automatic-comments';
import { ConfigController } from '../../apps/api/src/config.controller';
import { createHarness, cycle, MIN, pubsOf, type Harness } from '../helpers/harness';

let h: Harness;
beforeEach(async () => {
  h = await createHarness({ codes: [1, 2, 3] });
});
afterEach(async () => {
  await h.close();
});

const TEN = '2026-11-20T03:00:10.000Z'; // 10:00:10 VN
const ELEVEN = '2026-11-20T04:00:10.000Z';

/** One READY text post for A1/B1, clock left just before 10:00. */
async function readyPostForB1(text = 'Khai trương chi nhánh mới ngày 5/12, giảm 20%') {
  await cycle(h); // baseline
  h.platform.addSourcePost('A1', { text, contentType: 'TEXT', media: [] });
  h.advance(5 * MIN);
  await cycle(h);
  const v = await h.db.contentVariant.findFirstOrThrow({ where: { targetId: h.ids.targets.B1 } });
  expect(v.status).toBe('READY');
}

/** Run the slot dispatch at 10:00 but start the publish job by hand (not awaited). */
async function startPublishInBackground() {
  h.setTime(TEN);
  await h.tick();
  const row = await h.db.outboxEvent.findFirstOrThrow({ where: { queue: Q.PublishStandard, publishedAt: null } });
  await h.db.outboxEvent.update({ where: { id: row.id }, data: { publishedAt: h.clock.now() } });
  const running = handlePublish(h.browser, row.payload as { publicationId: string; jobVersion: number });
  return { running, payload: row.payload as { publicationId: string } };
}

async function waitForStatus(pubId: string, statuses: string[], ms = 5000) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    const p = await h.db.publication.findUniqueOrThrow({ where: { id: pubId } });
    if (statuses.includes(p.status)) return p;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`publication never reached ${statuses.join('|')}`);
}

describe('fault injection (spec §12, plan phase 6)', () => {
  it('worker dies BEFORE COMMITTING → safe re-run, exactly one post', async () => {
    await readyPostForB1();
    let entered!: () => void;
    const dead = new Promise<void>((r) => (entered = r));
    h.platform.inject({ stage: 'prepare', action: { kind: 'hang', onEnter: entered }, match: 'fb-B1' });
    const { payload } = await startPublishInBackground();
    await dead;
    expect((await h.db.publication.findUniqueOrThrow({ where: { id: payload.publicationId } })).status).toBe('PREPARING');

    h.advance(4 * MIN); // lease (3') expired, still inside the 15' launch window
    const r = await h.tick();
    expect(r.leases.requeued).toBe(1);
    await h.drain();

    const [p] = await pubsOf(h, 'B1');
    expect(p.status).toBe('PUBLISHED_VERIFIED');
    expect(p.attempts.map((a) => a.outcome).sort()).toEqual(['ABANDONED', 'SUCCEEDED']);
    expect(h.platform.timeline('fb-B1')).toHaveLength(1);
  });

  it('worker dies AFTER pressing post → UNKNOWN → reconcile finds it, never re-posts', async () => {
    await readyPostForB1();
    let entered!: () => void;
    const dead = new Promise<void>((r) => (entered = r));
    h.platform.inject({ stage: 'commit.after', action: { kind: 'hang', onEnter: entered }, match: 'fb-B1' });
    const { payload } = await startPublishInBackground();
    await dead;
    await waitForStatus(payload.publicationId, ['COMMITTING']);
    expect(h.platform.timeline('fb-B1')).toHaveLength(1); // the post exists

    h.advance(4 * MIN);
    const r = await h.tick();
    expect(r.leases.unknown).toBe(1);
    expect((await pubsOf(h, 'B1'))[0].status).toBe('UNKNOWN');
    await h.drain();

    const [p] = await pubsOf(h, 'B1');
    expect(p.status).toBe('PUBLISHED_VERIFIED');
    expect(h.platform.timeline('fb-B1')).toHaveLength(1);
  });

  it('lease expires while the old worker is still alive → fencing blocks it', async () => {
    await readyPostForB1();
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    let entered!: () => void;
    const inPrepare = new Promise<void>((r) => (entered = r));
    h.platform.inject({ stage: 'prepare', action: { kind: 'gate', wait: gate, onEnter: entered }, match: 'fb-B1' });
    const { running } = await startPublishInBackground();
    await inPrepare; // old worker is now stalled inside prepare(), holding a draft

    h.advance(4 * MIN);
    await h.tick(); // requeue with a new job version
    await h.drain(); // the new worker publishes
    expect((await pubsOf(h, 'B1'))[0].status).toBe('PUBLISHED_VERIFIED');

    open(); // the stalled worker wakes up
    expect(await running).toBe('FENCED');
    expect(h.platform.timeline('fb-B1')).toHaveLength(1);
    expect((await pubsOf(h, 'B1'))[0].status).toBe('PUBLISHED_VERIFIED');
  });

  it('hands a publish and a reconcile back to the machine that holds the account', async () => {
    await readyPostForB1();
    h.setTime(TEN);
    await h.tick();
    const row = await h.db.outboxEvent.findFirstOrThrow({ where: { queue: Q.PublishStandard, publishedAt: null } });
    const job = row.payload as { publicationId: string; jobVersion: number };
    const other = { ...h.browser, actor: 'browser:other' };
    expect(await handlePublish(other, job)).toBe('OTHER_WORKER');
    expect((await pubsOf(h, 'B1'))[0]).toMatchObject({ status: 'QUEUED', attempts: [] });
    expect(await h.db.control.count({ where: { paused: true } })).toBe(0);
    expect(await h.db.outboxEvent.count({ where: { queue: Q.PublishStandard, startAfter: { not: null } } })).toBe(1);
    expect(await handlePublish(h.browser, job)).toBe('PUBLISHED_VERIFIED');
    await h.db.publication.update({ where: { id: job.publicationId }, data: { status: 'UNKNOWN' } });
    expect(await handleReconcile(other, job, true)).toBe('OTHER_WORKER');
    expect((await pubsOf(h, 'B1'))[0].status).toBe('UNKNOWN');
  });

  it('error right after commit → UNKNOWN, reconcile verifies, one post', async () => {
    await readyPostForB1();
    h.platform.inject({ stage: 'commit.after', action: { kind: 'throw', errorKind: 'TRANSIENT', sideEffectPossible: true }, match: 'fb-B1' });
    h.setTime(TEN);
    await cycle(h);
    expect((await pubsOf(h, 'B1'))[0].status).toBe('UNKNOWN');
    h.advance(3 * MIN);
    await h.drain();
    expect((await pubsOf(h, 'B1'))[0].status).toBe('PUBLISHED_VERIFIED');
    expect(h.platform.timeline('fb-B1')).toHaveLength(1);
  });

  it.each([true, false])('respects the total verify budget after a lost reconcile lease (initial verify: %s)', async initialVerify => {
    await readyPostForB1();
    if (initialVerify) {
      h.platform.inject({ stage: 'verify', action: { kind: 'verifyNotFound' }, match: 'fb-B1' });
    } else {
      h.platform.inject({ stage: 'commit.after', action: { kind: 'throw', errorKind: 'TRANSIENT', sideEffectPossible: true }, match: 'fb-B1' });
    }
    h.setTime(TEN);
    await cycle(h);
    const [p] = await pubsOf(h, 'B1');
    expect(p.status).toBe('UNKNOWN');
    let resume!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>(resolve => { resume = resolve; });
    const started = new Promise<void>(resolve => { entered = resolve; });
    h.platform.inject({ stage: 'verify', action: { kind: 'gate', wait: gate, onEnter: entered }, match: 'fb-B1' });
    const running = handleReconcile(h.browser, { publicationId: p.id });
    try {
      await started;
      await waitForStatus(p.id, ['RECONCILING']);
      h.advance(4 * MIN);
      expect((await h.tick()).leases.unknown).toBe(1);
      await h.drain();
    } finally {
      resume();
      expect(await running).toBe('FENCED');
    }
    const [settled] = await pubsOf(h, 'B1');
    expect(settled.status).toBe(initialVerify ? 'NEEDS_OPERATOR' : 'PUBLISHED_VERIFIED');
    expect(settled.reconcileTries).toBe(initialVerify ? 1 : 2);
    if (initialVerify) expect(settled.lastReason).toBe(RECONCILE_EXHAUSTED);
    expect(settled.attempts.filter(attempt => attempt.outcome === 'RUNNING')).toHaveLength(0);
    expect(h.platform.timeline('fb-B1')).toHaveLength(1);
    expect(h.failures).toEqual([]);
  });

  it('hands over reconciliation when the saved profile has switched identity', async () => {
    await readyPostForB1();
    h.platform.inject({ stage: 'verify', action: { kind: 'verifyNotFound' }, match: 'fb-B1' });
    h.setTime(TEN);
    await cycle(h);
    h.platform.setLoggedInAs('fb-B1', 'fb-someone-else');
    h.advance(3 * MIN);
    await h.drain();
    const [p] = await pubsOf(h, 'B1');
    expect(p.status).toBe('NEEDS_OPERATOR');
    expect(p.lastReason).toBe('WRONG_IDENTITY');
    expect(await h.db.operatorTask.count({ where: { kind: 'CONFIRM_RESULT', publicationId: p.id, status: 'OPEN' } })).toBe(1);
    expect(h.platform.timeline('fb-B1')).toHaveLength(1);
  });

  it('keeps the slot open for a pre-commit retry', async () => {
    await readyPostForB1();
    h.platform.inject({ stage: 'preview', action: { kind: 'throw', errorKind: 'TRANSIENT' }, match: 'fb-B1' });
    h.setTime(TEN);
    await cycle(h);
    expect((await pubsOf(h, 'B1'))[0].status).toBe('QUEUED');
    const slot = { where: { targetId: h.ids.targets.B1 } };
    expect((await h.db.publicationSlot.findFirstOrThrow(slot)).status).toBe('STARTED');
    h.advance(MIN);
    await cycle(h);
    expect((await pubsOf(h, 'B1'))[0].status).toBe('PUBLISHED_VERIFIED');
    expect((await h.db.publicationSlot.findFirstOrThrow(slot)).status).toBe('DONE');
    expect(h.platform.timeline('fb-B1')).toHaveLength(1);
  });

  it.each([
    ['a source kill switch enabled during preparation', 'KILL_SWITCH_SOURCE', async () => {
      await setControl(h.db, 'SOURCE', h.ids.sources.A1, true, 'test', 'paused mid-draft');
    }],
    ['a format kill switch enabled during preparation', 'KILL_SWITCH_FORMAT', async () => {
      await setControl(h.db, 'FORMAT', 'TEXT', true, 'test', 'paused mid-draft');
    }],
  ])('stops before commit for %s', async (_label, reason, change) => {
    await readyPostForB1();
    let resume!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>(resolve => { resume = resolve; });
    const preparing = new Promise<void>(resolve => { entered = resolve; });
    h.platform.inject({ stage: 'prepare', action: { kind: 'gate', wait: gate, onEnter: entered }, match: 'fb-B1' });
    const { running } = await startPublishInBackground();
    try {
      await preparing;
      await change();
    } finally {
      resume();
    }
    expect(await running).toBe('CANCELLED');
    expect((await pubsOf(h, 'B1'))[0].lastReason).toBe(reason);
    expect(h.platform.timeline('fb-B1')).toHaveLength(0);
  });

  it('stops after two verification attempts and dispatches a different post to the same account', async () => {
    await readyPostForB1('Bài cũ báo đăng thành công nhưng chưa tìm thấy');
    h.platform.inject({ stage: 'commit.after', action: { kind: 'dropPost' }, match: 'fb-B1' });
    h.setTime(TEN);
    await cycle(h);
    expect((await pubsOf(h, 'B1'))[0].status).toBe('UNKNOWN');
    h.advance(h.browser.reconcileMinAgeMs + MIN);
    await h.drain();
    h.advance(3 * MIN);
    await h.drain();
    const [skipped] = await pubsOf(h, 'B1');
    expect(skipped).toMatchObject({ status: 'NEEDS_OPERATOR', lastReason: RECONCILE_EXHAUSTED, reconcileTries: 1, publishTries: 1 });
    expect(skipped.attempts.map(attempt => attempt.kind)).toEqual(['publish', 'reconcile']);
    expect(await h.db.operatorTask.count({ where: { publicationId: skipped.id, kind: 'CONFIRM_RESULT', status: 'OPEN' } })).toBe(1);
    expect(h.platform.timeline('fb-B1')).toHaveLength(0);

    h.platform.addSourcePost('A1', { text: 'Bài tiếp theo có nội dung riêng', contentType: 'TEXT', media: [] });
    h.advance(5 * MIN);
    await cycle(h);
    h.setTime(ELEVEN);
    await cycle(h);
    const rows = await pubsOf(h, 'B1');
    expect(rows).toHaveLength(2);
    expect(rows.find(row => row.id !== skipped.id)).toMatchObject({ status: 'PUBLISHED_VERIFIED', publishTries: 1 });
    expect(rows.find(row => row.id === skipped.id)).toMatchObject({ status: 'NEEDS_OPERATOR', publishTries: 1, reconcileTries: 1 });
    expect(h.platform.timeline('fb-B1')).toMatchObject([{ caption: expect.stringContaining('Bài tiếp theo có nội dung riêng') }]);
  });

  it('scheduler running twice for the same hour creates no duplicate slots or posts', async () => {
    await readyPostForB1();
    h.setTime(TEN);
    await h.workerHeartbeat();
    await Promise.all([ensureSlots(h.core), ensureSlots(h.core)]);
    await Promise.all([dispatchDueSlots(h.core), dispatchDueSlots(h.core)]);
    await cycle(h);
    expect(await h.db.publicationSlot.count({ where: { slotAt: new Date('2026-11-20T03:00:00.000Z') } })).toBe(3);
    expect(await h.db.publication.count()).toBe(1);
    expect(h.platform.timeline('fb-B1')).toHaveLength(1);
  });

  it('caps scheduled assignments per target across hourly slots', async () => {
    h.core.scheduledPublishBatch = { limit: 1, from: new Date('2026-11-20T03:00:00.000Z') };
    await readyPostForB1();
    h.setTime(TEN);
    await cycle(h);
    h.platform.addSourcePost('A1', { text: 'Thông báo lịch làm việc mới', contentType: 'TEXT', media: [] });
    h.platform.addSourcePost('A2', { text: 'Lịch tổ chức hội thảo tháng tới', contentType: 'TEXT', media: [] });
    h.advance(5 * MIN);
    await cycle(h);
    h.setTime(ELEVEN);
    await cycle(h);

    const slot = await h.db.publicationSlot.findUniqueOrThrow({
      where: { targetId_slotAt: { targetId: h.ids.targets.B1, slotAt: new Date('2026-11-20T04:00:00.000Z') } },
    });
    expect(slot).toMatchObject({ status: 'DEFERRED', reason: 'SCHEDULED_PUBLISH_LIMIT_REACHED', publicationId: null });
    expect(h.platform.timeline('fb-B1')).toHaveLength(1);
    expect(h.platform.timeline('fb-B2')).toHaveLength(1);
  });

  it('creates five-minute slots and defers an account whose last commit was too recent', async () => {
    await readyPostForB1();
    h.core.scheduledPublishIntervalMin = 5;
    h.setTime('2026-11-20T03:03:00.000Z');
    await cycle(h);
    h.setTime('2026-11-20T03:05:10.000Z');
    await cycle(h);

    const slot = await h.db.publicationSlot.findUniqueOrThrow({
      where: { targetId_slotAt: { targetId: h.ids.targets.B1, slotAt: new Date('2026-11-20T03:05:00.000Z') } },
    });
    expect(slot).toMatchObject({ status: 'DEFERRED', reason: 'PUBLISH_INTERVAL_NOT_ELAPSED' });
    expect(h.platform.timeline('fb-B1')).toHaveLength(1);
  });

  it('runs scheduled scans and posts only inside each source window', async () => {
    await readyPostForB1();
    await h.db.source.update({
      where: { id: h.ids.sources.A1 },
      data: { runStartMinute: 11 * 60, runEndMinute: 12 * 60, lastPollAt: null },
    });
    h.setTime(TEN);
    await ensureSlots(h.core);
    await dispatchDuePolls(h.core);
    expect(await h.db.source.findUniqueOrThrow({ where: { id: h.ids.sources.A1 } })).toMatchObject({ lastPollAt: null });
    expect(await h.db.publicationSlot.count({ where: { targetId: h.ids.targets.B1 } })).toBe(0);

    h.setTime(ELEVEN);
    await cycle(h);
    expect(await h.db.source.findUniqueOrThrow({ where: { id: h.ids.sources.A1 } })).toMatchObject({ lastPollAt: new Date(ELEVEN) });
    expect(h.platform.timeline('fb-B1')).toHaveLength(1);
  });

  it('starts a selected batch outside the schedule without selecting other posts', async () => {
    await readyPostForB1();
    await h.db.source.update({ where: { id: h.ids.sources.A1 }, data: { runStartMinute: 11 * 60, runEndMinute: 12 * 60 } });
    const text = 'Bài số hai cần đăng trong đợt này';
    h.platform.addSourcePost('A1', { text, contentType: 'TEXT', media: [] });
    await handleSourcePoll(h.browser, { sourceId: h.ids.sources.A1 });
    await h.drain();
    const variants = await h.db.contentVariant.findMany({
      where: { targetId: h.ids.targets.B1 }, include: { revision: { select: { text: true } } },
    });
    expect(variants).toHaveLength(2);
    const selected = variants.find(variant => variant.revision.text === text)!;
    await h.db.source.update({ where: { id: h.ids.sources.A1 }, data: { enabled: false } });
    h.setTime('2026-11-20T03:07:00.000Z');
    const controller = new ConfigController(h.db, h.clock);
    await controller.startSourceRun({ variantIds: [selected.id], durationMinutes: 90, limit: 1 }, { role: 'admin', actor: 'test' });
    await cycle(h);
    const [published] = await pubsOf(h, 'B1');
    expect(await pubsOf(h, 'B1')).toHaveLength(1);
    expect(published).toMatchObject({ variantId: selected.id, status: 'PUBLISHED_VERIFIED' });
  });

  it('queues verified-post comments once, waiting for a confirmed parent before its reply', async () => {
    await readyPostForB1();
    h.setTime(TEN);
    await cycle(h);
    const [pub] = await pubsOf(h, 'B1');
    await h.db.targetAccount.updateMany({
      where: { id: { in: [pub.targetId, h.ids.targets.B2, h.ids.targets.B3] } }, data: { connector: 'fb-web', audience: 'PUBLIC' },
    });
    await setControl(h.db, 'TARGET', h.ids.targets.B3, true, 'test', 'paused comment profile');
    const variant = await h.db.contentVariant.findUniqueOrThrow({ where: { id: pub.variantId } });
    await h.db.contentVariant.update({ where: { id: variant.id }, data: {
      snapshot: { ...(variant.snapshot as object), audience: 'PUBLIC' },
    } });
    await h.db.publication.update({ where: { id: pub.id }, data: {
      autoReplayComments: true, permalink: 'https://www.facebook.com/123/posts/789',
    } });
    await h.db.sourcePost.update({ where: { id: pub.sourcePostId }, data: { permalink: 'https://www.facebook.com/123/posts/456' } });
    await h.db.source.update({ where: { id: h.ids.sources.A1 }, data: { collectComments: true, publishComments: true } });
    const scan = await h.db.commentScan.create({ data: { sourcePostId: pub.sourcePostId, requestedBy: 'test', status: 'PARTIAL', readCount: 2 } });
    for (const [position, externalId, parentExternalId] of [[0, '100', null], [1, '101', '100']] as const) {
      await h.db.sourceComment.create({ data: {
        sourcePostId: pub.sourcePostId, externalId, parentExternalId, text: 'Bình luận ' + position, position, lastSeenAt: h.clock.now(),
      } });
    }
    const assignments = () => h.db.publicationComment.findMany({
      where: { destinationId: pub.targetId },
      orderBy: { source: { position: 'asc' } },
      select: { authorTargetId: true, autoAuthor: true },
    });
    await tx(h.db, t => prepareCommentDrafts(t, pub.sourcePostId, [pub.targetId], h.clock.now()));
    const saved = await assignments();
    expect(saved.every(item => item.autoAuthor)).toBe(true);
    expect(new Set(saved.map(item => item.authorTargetId))).toEqual(new Set([pub.targetId, h.ids.targets.B2]));
    await tx(h.db, t => prepareCommentDrafts(t, pub.sourcePostId, [pub.targetId], h.clock.now()));
    expect(await assignments()).toEqual(saved);
    expect(await dispatchAutomaticComments(h.core)).toBe(0);
    await h.db.commentScan.update({ where: { id: scan.id }, data: { status: 'COMPLETE' } });
    expect(await dispatchAutomaticComments(h.core)).toBe(1);
    expect(await dispatchAutomaticComments(h.core)).toBe(0);
    const parent = await h.db.publicationComment.findFirstOrThrow({ where: { status: 'QUEUED' } });
    expect(parent.authorTargetId).toBe(saved[0].authorTargetId);
    await h.db.publicationComment.update({ where: { id: parent.id }, data: {
      status: 'POSTED', permalink: 'https://www.facebook.com/123/posts/789?comment_id=100',
    } });
    expect(await dispatchAutomaticComments(h.core)).toBe(1);
    expect(await h.db.outboxEvent.count({ where: { queue: Q.CommentPublish } })).toBe(2);
    const reply = await h.db.publicationComment.findFirstOrThrow({ where: { status: 'QUEUED' } });
    expect(reply.authorTargetId).toBe(saved[1].authorTargetId);
  });

  it('album with a missing image never posts partially', async () => {
    await cycle(h);
    h.platform.inject({ stage: 'fetchMedia', action: { kind: 'throw', errorKind: 'TRANSIENT' }, match: 'A2-img-2', times: 10 });
    h.platform.addSourcePost('A2', { text: 'Album 3 ảnh', contentType: 'MULTI_PHOTO', media: [1, 2, 3].map((i) => ({ kind: 'image' as const, ref: `A2-img-${i}` })) });
    h.advance(5 * MIN);
    await cycle(h);
    h.advance(31_000);
    await h.drain();
    const v = await h.db.contentVariant.findFirstOrThrow({ where: { targetId: h.ids.targets.B2 } });
    expect(v.status).toBe('NEEDS_REVIEW');
    expect(v.reviewReasons).toContain('MEDIA_FETCH_FAILED');
    h.setTime(TEN);
    await cycle(h);
    expect(h.platform.timeline('fb-B2')).toHaveLength(0);
    const slot = await h.db.publicationSlot.findFirstOrThrow({ where: { targetId: h.ids.targets.B2 } });
    expect(slot.status).toBe('SKIPPED_NO_CONTENT');
  });

  it.each([
    ['checkpoint', (hh: Harness) => hh.platform.setSession('fb-B1', 'CHECKPOINT'), 'SESSION_CHECKPOINT'],
    ['logged out', (hh: Harness) => hh.platform.setSession('fb-B1', 'LOGGED_OUT'), 'SESSION_LOGGED_OUT'],
    ['wrong identity', (hh: Harness) => hh.platform.setLoggedInAs('fb-B1', 'fb-someone-else'), 'WRONG_IDENTITY'],
    ['audience mismatch', (hh: Harness) => hh.platform.inject({ stage: 'preview', action: { kind: 'audienceMismatch' } }), 'AUDIENCE_MISMATCH'],
  ])('%s → stop before commit, pause the account, hand over to an operator', async (_name, arrange, reason) => {
    await readyPostForB1();
    arrange(h);
    h.setTime(TEN);
    await cycle(h);
    const [p] = await pubsOf(h, 'B1');
    expect(p.status).toBe('CANCELLED');
    expect(p.lastReason).toContain(reason);
    expect(h.platform.timeline('fb-B1')).toHaveLength(0);
    const ctl = await h.db.control.findFirst({ where: { scope: 'TARGET', scopeKey: h.ids.targets.B1, paused: true } });
    expect(ctl).not.toBeNull();
    expect(await h.db.operatorTask.count({ where: { kind: 'TAKEOVER_ACCOUNT', targetId: h.ids.targets.B1, status: 'OPEN' } })).toBe(1);

    // next hour: account stays paused
    h.setTime(ELEVEN);
    await cycle(h);
    const slot = await h.db.publicationSlot.findFirstOrThrow({ where: { targetId: h.ids.targets.B1, slotAt: new Date('2026-11-20T04:00:00.000Z') } });
    expect(slot.status).toBe('DEFERRED');
    expect(slot.reason).toBe('KILL_SWITCH_TARGET');
  });

  it('long outage: missed hours are not replayed as a burst', async () => {
    await cycle(h);
    for (const n of [1, 2, 3]) h.platform.addSourcePost('A1', { text: `Tin ${n}`, contentType: 'TEXT', media: [] });
    h.advance(5 * MIN);
    await cycle(h);
    // no scheduler from 10:00 to 15:05
    h.setTime('2026-11-20T08:05:00.000Z');
    await cycle(h);
    expect(h.platform.timeline('fb-B1')).toHaveLength(1);
    expect(await h.db.publicationSlot.count({ where: { targetId: h.ids.targets.B1 } })).toBe(1);
  });

  it('dispatched job that starts after the launch window is MISSED and the content returns to backlog', async () => {
    await readyPostForB1();
    h.setTime(TEN);
    await h.tick(); // dispatch, but no worker picks it up
    h.setTime('2026-11-20T03:16:00.000Z');
    await h.tick();
    const [p] = await pubsOf(h, 'B1');
    expect(p.status).toBe('CANCELLED');
    expect((await h.db.publicationSlot.findFirstOrThrow({ where: { targetId: h.ids.targets.B1 } })).status).toBe('MISSED');
    await h.drain(); // the late job is now stale
    expect(h.platform.timeline('fb-B1')).toHaveLength(0);
    h.setTime(ELEVEN);
    await cycle(h);
    expect(h.platform.timeline('fb-B1')).toHaveLength(1);
  });

  it('global kill switch defers every slot; nothing is posted', async () => {
    await readyPostForB1();
    await setControl(h.db, 'GLOBAL', '*', true, 'test', 'drill');
    h.setTime(TEN);
    await cycle(h);
    expect(h.platform.timeline('fb-B1')).toHaveLength(0);
    const slots = await h.db.publicationSlot.findMany();
    expect(new Set(slots.map((s) => s.status))).toEqual(new Set(['DEFERRED']));
  });

  it('unreadable source is reported as an error, not as "no new posts"', async () => {
    await cycle(h);
    const before = await h.db.source.findUniqueOrThrow({ where: { id: h.ids.sources.A1 } });
    h.platform.ensureSource('A1', false);
    h.advance(5 * MIN);
    await cycle(h);
    const after = await h.db.source.findUniqueOrThrow({ where: { id: h.ids.sources.A1 } });
    expect(after.lastError).toContain('SOURCE_UNREADABLE');
    expect(after.watermark).toEqual(before.watermark);
    expect(after.lastSuccessAt?.getTime()).toBe(before.lastSuccessAt?.getTime());
  });

  it('LLM failures end in NEEDS_REVIEW instead of looping', async () => {
    await cycle(h);
    h.platform.addSourcePost('A3', { text: 'Bài lỗi [[llm:fail]]', contentType: 'TEXT', media: [] });
    h.advance(5 * MIN);
    await cycle(h);
    h.advance(31_000);
    await h.drain();
    const v = await h.db.contentVariant.findFirstOrThrow({ where: { targetId: h.ids.targets.B3 } });
    expect(v.status).toBe('NEEDS_REVIEW');
    expect(v.rewriteTries).toBe(2);
  });
});
