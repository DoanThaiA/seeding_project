import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FbPublicReadConnector } from '@seedingsys/connectors-fb-web';
import { Fb1Archive, SOURCE_POLL_BUSY_RETRIES } from '@seedingsys/contracts';
import { accountResource, acquireLease, dispatchBacklogItem, editBacklogCaption, freezeSnapshot, ingestPost, releaseLease } from '@seedingsys/db';
import { handleSourcePoll } from '../../apps/worker-browser/src/handlers/source-poll';
import { handleCommentScan } from '../../apps/worker-browser/src/handlers/comment-scan';
import { LibraryController } from '../../apps/api/src/library.controller';
import { ProfileArtworkController } from '../../apps/api/src/profile-artwork.controller';
import { SourceProfileScanController } from '../../apps/api/src/source-profile-scan.controller';
import { handleProfileArtwork } from '../../apps/worker-browser/src/handlers/profile-artwork';
import { handleApplyProfileArtwork } from '../../apps/worker-browser/src/handlers/apply-profile-artwork';
import { createHarness, cycle, MIN, pubsOf, type Harness } from '../helpers/harness';
import { MockProfile } from '../helpers/mock-profile';

const browser = ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', '/usr/bin/google-chrome', '/usr/bin/chromium'].find(existsSync);

describe.skipIf(!browser)('guest Facebook source → B1', () => {
  let h: Harness;
  let mock: MockProfile;

  beforeEach(async () => {
    h = await createHarness({ codes: [1] });
    mock = new MockProfile();
    mock.guestMode = true;
    await mock.start();
    h.browser.registry.addReader(new FbPublicReadConnector({
      baseUrl: mock.baseUrl, executablePath: browser, profilesRoot: 'unused', headless: true,
      enabledFormats: [], stepTimeoutMs: 6000, uploadTimeoutMs: 10_000, now: () => h.clock.now(),
    }));
    await h.db.source.update({
      where: { id: h.ids.sources.A1 },
      data: { connector: 'fb-public', externalRef: 'https://www.facebook.com/profile.php?id=' + mock.userId },
    });
  });

  afterEach(async () => {
    await mock.stop();
    await h.close();
  });

  it.each(['complete', 'blocked', 'rotated'] as const)('opens every comment page and nested reply in a %s thread', async mode => {
    const archived = mode === 'rotated';
    const text = 'Bài có nhiều trang bình luận';
    mock.posts = [{ id: 'pfbidPAGINATED', text, commentPagination: mode === 'blocked' ? 'blocked' : 'complete', archivedCommentThread: archived }];
    const reader = h.browser.registry.reader('fb-public');
    const result = await reader.readComments!(
      { id: h.ids.sources.A1, code: 'A1', externalRef: 'https://www.facebook.com/profile.php?id=' + mock.userId },
      { externalId: 'pfbidPAGINATED', permalink: 'https://www.facebook.com/' + mock.userId + '/posts/pfbidPAGINATED',
        identity: archived ? { text, mediaRefs: ['fb-public:pfbidPAGINATED:image:234567'] } : undefined },
      async () => {},
    );
    expect(result.comments.map(c => [c.externalId, c.parentExternalId ?? null]).sort()).toEqual([
      ['201', null], ['202', null], ['203', null], ['204', '201'], ['205', '201'], ['206', '204'], ['207', null],
      ...(archived ? [] : [['208', null]]),
    ]);
    expect(result).toMatchObject({ expectedCount: archived ? 7 : 8, complete: mode !== 'blocked' });
    if (mode === 'blocked') expect(result.detail).toContain('còn nút tải thêm');
  }, 65_000);

  it.each([2, 3])('checks coverage using a total of %s from the exact post’s comment connection', async total => {
    const id = 'pfbidSTRUCTURED';
    mock.posts = [{ id, text: 'Bài chỉ có tổng trong dữ liệu bình luận', comments: true, structuredComments: true, structuredCommentTotal: total }];
    const result = await h.browser.registry.reader('fb-public').readComments!(
      { id: h.ids.sources.A1, code: 'A1', externalRef: 'https://www.facebook.com/profile.php?id=' + mock.userId },
      { externalId: id, permalink: 'https://www.facebook.com/' + mock.userId + '/posts/' + id, knownCommentIds: ['101'] },
      async () => {},
    );
    expect(result).toMatchObject({ expectedCount: total, complete: total === 2 });
    expect(result.comments).toMatchObject([{ externalId: '101' }, { externalId: '102', parentExternalId: '101' }]);
    if (total === 2) expect(result.comments[1].text).toBe('Phản hồi từ dữ liệu bài');
    if (total === 3) expect(result.detail).toContain('Facebook báo 3 bình luận. Phiên đọc lấy được 2');
  }, 40_000);

  it('follows the archived video’s comment panel outside the player and skips the suggested video', async () => {
    mock.posts = [{ id: 'pfbidVIDEO', playbackVideoId: '6600', text: 'Video cũ', comments: true, archivedCommentThread: true }];
    const result = await h.browser.registry.reader('fb-public').readComments!(
      { id: h.ids.sources.A1, code: 'A1', externalRef: 'https://www.facebook.com/profile.php?id=' + mock.userId },
      { externalId: '6600', permalink: 'https://www.facebook.com/reel/6600/', contentType: 'VIDEO' },
      async () => {},
    );
    expect(result).toMatchObject({ expectedCount: 4, complete: true });
    expect(result.comments.map(c => [c.externalId, c.parentExternalId ?? null]).sort()).toEqual([
      ['105', null], ['106', '105'], ['107', null], ['108', null],
    ]);
  }, 40_000);

  it('caps a timeline poll, its comment tasks and the profile history read', async () => {
    const sourceId = h.ids.sources.A1;
    await h.db.source.update({ where: { id: sourceId }, data: { pollPostLimit: 2 } });
    mock.posts = ['ONE', 'TWO', 'THREE', 'FOUR'].map(word => ({ id: `pfbid${word}`, text: `Bài số ${word}` }));
    expect(await handleSourcePoll(h.browser, { sourceId, collectComments: true })).toMatchObject({ outcome: 'OK', counts: { NEW_POST: 2 } });
    expect(await h.db.source.findUniqueOrThrow({ where: { id: sourceId } })).toMatchObject({
      watermark: { lastReadCount: 2 }, lastIncomplete: [],
    });
    expect(await h.db.commentScan.count()).toBe(2);
    // Lượt đọc lịch sử cũng dừng ở giới hạn 2 bài, nên không kéo thêm bài cũ về.
    expect(await handleSourcePoll(h.browser, { sourceId, history: { targetId: h.ids.targets.B1 } })).toMatchObject({ outcome: 'OK' });
    expect(await h.db.sourcePost.count({ where: { sourceId } })).toBe(2);
    expect(await h.db.commentScan.count()).toBe(2);
    // Bỏ giới hạn thì lịch sử lấy hết phần còn lại.
    await h.db.source.update({ where: { id: sourceId }, data: { pollPostLimit: null } });
    expect(await handleSourcePoll(h.browser, { sourceId, history: { targetId: h.ids.targets.B1 } })).toMatchObject({ outcome: 'OK' });
    expect(await h.db.sourcePost.count({ where: { sourceId } })).toBe(4);
  }, 45_000);

  it('limits a one-post poll to that post’s comments while leaving comment catch-up to uncapped polls', async () => {
    const sourceId = h.ids.sources.A1;
    await h.db.$transaction(t => ingestPost(t, {
      sourceId, connector: 'fb-public', baseline: false, archiveOnly: true, actor: 'test', now: h.clock.now(),
      post: { externalId: 'pfbidOLDER', permalink: `https://www.facebook.com/${mock.userId}/posts/pfbidOLDER`,
        text: 'Bài cũ chưa quét bình luận', identityConfidence: 'HIGH', contentType: 'TEXT',
        isPinned: false, isShared: false, incomplete: [], media: [] },
    }));
    await h.db.source.update({ where: { id: sourceId }, data: { pollPostLimit: 1, collectComments: true } });
    mock.posts = [{ id: 'pfbidNEWEST', text: 'Bài thuộc lượt quét này' }];

    expect(await handleSourcePoll(h.browser, { sourceId, collectComments: true })).toMatchObject({ outcome: 'OK', counts: { NEW_POST: 1 } });
    const scans = () => h.db.commentScan.findMany({ select: { post: { select: { externalId: true } } } });
    expect(await scans()).toEqual([{ post: { externalId: 'pfbidNEWEST' } }]);

    await h.db.source.update({ where: { id: sourceId }, data: { pollPostLimit: null } });
    await handleSourcePoll(h.browser, { sourceId, scheduled: true });
    expect((await scans()).map(x => x.post.externalId).sort()).toEqual(['pfbidNEWEST', 'pfbidOLDER']);
  }, 45_000);

  it('archives one profile with its artwork, full album, video and threaded comments under the chosen A', async () => {
    const sourceId = h.ids.sources.A1;
    await h.db.source.update({ where: { id: sourceId }, data: { enabled: false, collectComments: false, pollPostLimit: 1 } });
    const other = await h.db.source.create({ data: { code: 'A2', name: 'Nguồn khác', connector: 'manual', externalRef: 'other' } });
    mock.archiveFixture = true;
    mock.directoryAbout = true;
    mock.profileArtwork = { avatar: '111', cover: '222' };
    mock.latePostsStart = 1;
    mock.posts = [
      { id: 'pfbidALBUM', text: 'Album của A1', photos: 2, more: 2, gallery: true, emptyComments: true },
      { id: 'pfbidVIDEO', text: 'Video của A1', video: true, playable: true, emptyComments: true },
      { id: 'pfbidTHREAD', text: 'Bài có nhiều cấp phản hồi', comments: true, structuredComments: true, nestedReply: true, lazyCommentPage: true },
      { id: 'pfbidREEL', text: 'Reel của A1', playbackVideoId: '6600', video: true, comments: true },
      { id: 'pfbidOTHER', text: 'Bài người khác đăng trên tường', author: 'Người khác' },
    ];
    const controller = new SourceProfileScanController(h.db, h.clock, h.media.store);
    const actor = { actor: 'fixture', role: 'admin' as const };
    expect(await controller.get(sourceId)).toEqual({ scan: null });
    const [first, duplicate] = await Promise.all([controller.start(sourceId, actor), controller.start(sourceId, actor)]);
    expect(first.scanId).toBe(duplicate.scanId);
    expect([first.queued, duplicate.queued].sort()).toEqual([false, true]);
    expect(await controller.get(sourceId)).toMatchObject({ scan: { active: true, status: 'PROFILE', snapshot: null } });
    await h.drain();
    expect(h.failures).toEqual([]);
    const { scan } = await controller.get(sourceId);
    expect(scan).toMatchObject({ status: 'PARTIAL', active: false, snapshot: { name: mock.owner, facebookId: mock.userId },
      artwork: { avatar: expect.any(String), cover: expect.any(String) },
      stats: { posts: 4, comments: 6, commentsComplete: 4, commentsPending: 0, mediaPending: 0, mediaMissing: 0, captionsMissing: 0 } });
    expect(scan?.snapshot?.sections.find(section => section.key === 'contact_and_basic_info')).toEqual({
      key: 'contact_and_basic_info', status: 'VISIBLE', categories: [
        { label: 'Giới tính', values: ['Giá trị hiển thị', 'Chi tiết mở rộng'] }, { label: 'Nơi từng sống', values: [] },
      ],
    });
    expect(await h.db.sourceProfileScan.findUniqueOrThrow({ where: { id: first.scanId } })).toMatchObject({ historyComplete: true });
    expect(await controller.get(other.id)).toEqual({ scan: null });
    expect(await h.db.sourcePost.count({ where: { sourceId: other.id } })).toBe(0);
    expect(await h.db.targetAccount.findUniqueOrThrow({ where: { id: h.ids.targets.B1 } })).toMatchObject({ profileDetails: null });
    expect(await h.db.contentVariant.count()).toBe(0);
    expect(await h.db.publication.count()).toBe(0);
    expect(await h.db.publicationComment.count()).toBe(0);
    const assets = await h.db.asset.findMany();
    expect(assets.filter(asset => asset.mime === 'image/png')).toHaveLength(6);
    expect(assets.filter(asset => asset.mime === 'video/mp4')).toHaveLength(2);
    for (const a of assets) expect((await h.media.store.get(a.objectKey!)).length).toBeGreaterThan(0);
    const comments = await h.db.sourceComment.findMany({ orderBy: { externalId: 'asc' } });
    expect(comments.map(c => [c.externalId, c.parentExternalId])).toEqual(
      [['101', null], ['102', '101'], ['103', '102'], ['104', null], ['105', null], ['106', '105']]);
    expect(comments.every(c => c.archiveOnly)).toBe(true);
    const selected = await h.db.sourcePost.findMany({ where: { sourceId, externalId: { in: ['pfbidTHREAD', 'pfbidVIDEO'] } } });
    const download = await controller.download(sourceId, selected.map(post => post.id));
    const parts: Buffer[] = [];
    for await (const chunk of download.getStream()) parts.push(Buffer.from(chunk));
    const fromApi = createRequire(join(process.cwd(), 'apps/api/package.json'));
    const { unzipSync } = fromApi('fflate') as typeof import('../../apps/api/node_modules/fflate');
    const files = unzipSync(Buffer.concat(parts));
    const manifest = Fb1Archive.parse(JSON.parse(Buffer.from(files['manifest.json']).toString('utf8')));
    expect(manifest.profile.details?.name).toBe(mock.owner);
    expect(files[manifest.profile.avatar!.path].length).toBeGreaterThan(0);
    expect(manifest.posts.map(post => post.id).sort()).toEqual(['pfbidTHREAD', 'pfbidVIDEO']);
    const video = manifest.posts.find(post => post.id === 'pfbidVIDEO')!.media[0];
    expect(video).toMatchObject({ kind: 'video', mime: 'video/mp4', position: 0 });
    expect(files[video.path].length).toBeGreaterThan(0);
    expect(manifest.posts.find(post => post.id === 'pfbidTHREAD')!.comments.map(comment => [comment.id, comment.parentId]).sort()).toEqual(
      [['101', null], ['102', '101'], ['103', '102'], ['104', null]]);

    // A rerun that loses access to portions of the profile keeps the archive already stored.
    h.advance(MIN);
    await controller.start(sourceId, actor);
    expect(await controller.get(sourceId)).toMatchObject({ scan: { active: true, snapshot: { name: mock.owner }, artwork: scan!.artwork } });
    mock.session = 'LOGGED_OUT';
    await h.drain();
    expect(await controller.get(sourceId)).toMatchObject({ scan: { active: false, status: 'FAILED', snapshot: { name: mock.owner }, artwork: scan!.artwork } });
    expect(await h.db.sourcePost.count({ where: { sourceId } })).toBe(4);
  }, 90_000);

  it('continues from the last Facebook post without returning previous posts again', async () => {
    const source = await h.db.source.findUniqueOrThrow({ where: { id: h.ids.sources.A1 } });
    mock.archiveFixture = true;
    mock.posts = Array.from({ length: 51 }, (_, i) => ({ id: 'pfbidARCHIVE' + i, text: 'Bài mẫu ' + i }));
    const reader = h.browser.registry.reader(source.connector);
    const first = await reader.readSince({ ...source, history: { archive: true } }, null, 10);
    expect(first.posts).toHaveLength(50);
    expect(first.history?.nextCursor).toBe('pfbidARCHIVE49');
    const second = await reader.readSince({ ...source, history: { archive: true, cursor: first.history?.nextCursor } }, null, 10);
    expect(second.posts.map(post => post.externalId)).toEqual(['pfbidARCHIVE50']);
    expect(second.history).toMatchObject({ complete: true });
  }, 90_000);

  it('keeps scrolling to reach the configured limit after a card without a permalink pulls the page back', async () => {
    const sourceId = h.ids.sources.A1;
    await h.db.source.update({ where: { id: sourceId }, data: { pollPostLimit: 10 } });
    mock.latePostsStart = 7;
    mock.posts = [
      { id: 'pfbidBROKEN', text: 'Bài Facebook chưa có liên kết nhận diện', missingPermalink: true },
      ...Array.from({ length: 11 }, (_, i) => ({ id: `pfbidPAGE${i}`, text: `Bài đọc được số ${i}` })),
    ];
    expect(await handleSourcePoll(h.browser, { sourceId })).toMatchObject({ outcome: 'OK', counts: { NEW_POST: 10 } });
    expect(await h.db.source.findUniqueOrThrow({ where: { id: sourceId } })).toMatchObject({ watermark: { lastReadCount: 10 }, lastIncomplete: [] });
  }, 40_000);

  it('queues every guest post from the first scan, restores album photos and video, and publishes the selected item once', async () => {
    const caption = 'Khai trương chi nhánh mới ngày 5/12, giảm 20% cho các sản phẩm trong chương trình tại cửa hàng. Đội ngũ tại cửa hàng sẽ hướng dẫn khách chọn đúng sản phẩm cần dùng, kiểm tra thông tin và hỗ trợ nhận hàng trong ngày.';
    mock.posts = [
      { id: 'pfbidOLD', text: 'Bài cũ sẽ được đưa vào hàng đăng sau khi quét lại' },
      { id: 'pfbidNEW', text: caption, photos: 2, more: 2, gallery: true },
      { id: 'pfbidVIDEO', text: 'Video giới thiệu cửa hàng và quy trình cung cấp dịch vụ', video: true,
        detailCaption: 'Video giới thiệu cửa hàng và quy trình cung cấp dịch vụ\n\nHẹn gặp lại các bạn vào cuối tuần.' },
      { id: 'pfbidPARTIAL', text: 'Facebook chỉ hiển thị một phần bộ ảnh công khai', photos: 1, more: 2 },
      { id: 'pfbidOTHER', text: 'Bài người khác đăng trên tường', author: 'Người khác' },
      { id: 'pfbidSAMENAME', text: 'Bài của tài khoản khác có cùng tên hiển thị', author: mock.owner },
    ];
    await h.db.$transaction(t => ingestPost(t, {
      connector: 'fb-web', sourceId: h.ids.sources.A1, now: h.clock.now(), actor: 'fixture', baseline: true,
      post: { externalId: 'pfbidOLD', text: mock.posts[0].text, contentType: 'TEXT', identityConfidence: 'HIGH', isPinned: false, isShared: false, incomplete: [], media: [] },
    }));
    await cycle(h);
    expect(await h.db.sourcePost.count({ where: { isBaseline: false } })).toBe(4);
    expect(await h.db.contentVariant.count({ where: { status: 'READY' } })).toBe(3);
    const variant = await h.db.contentVariant.findFirstOrThrow({ where: { contentType: 'MULTI_PHOTO', status: 'READY' }, include: { revision: { include: { post: true } } } });
    expect(variant).toMatchObject({ status: 'READY', caption, contentType: 'MULTI_PHOTO', revision: { text: caption, post: { externalId: 'pfbidNEW' } } });
    expect(h.editor.calls).toBe(0);
    const assets = await h.db.asset.findMany();
    expect(assets).toHaveLength(6);
    expect(assets.filter(a => a.mime === 'video/mp4')).toHaveLength(1);
    expect((await h.db.contentVariant.findFirst({ where: { contentType: 'VIDEO' } }))?.caption).toBe(mock.posts[2].detailCaption);
    expect(assets.every(a => a.status === 'STORED' && a.checksum && a.objectKey)).toBe(true);
    for (const a of assets) expect((await h.media.store.get(a.objectKey!)).length).toBeGreaterThan(0);
    const partial = await h.db.contentVariant.findFirstOrThrow({ where: { status: 'NEEDS_REVIEW' } });
    // Thiếu ảnh vẫn duyệt được, miễn còn ảnh đã tải; bản chốt ghi lại là thiếu.
    expect(await h.db.$transaction(t => freezeSnapshot(t, { variantId: partial.id, from: 'NEEDS_REVIEW', now: h.clock.now(), actor: 'fixture', caption: 'Duyệt thử bài thiếu ảnh' }))).toBe(true);
    const frozen = await h.db.contentVariant.findUniqueOrThrow({ where: { id: partial.id } });
    expect(frozen.status).toBe('READY');
    expect(frozen.snapshot).toMatchObject({ mediaIncomplete: true });
    expect((frozen.snapshot as { media: unknown[] }).media.length).toBeGreaterThan(0);
    expect(mock.timelineRequests.every(r => !r.cookie && r.path !== '/me')).toBe(true);
    h.advance(MIN);
    await h.workerHeartbeat();
    const edited = 'Caption được sửa trong Backlog.';
    await expect(h.db.$transaction(t => editBacklogCaption(t, {
      variantId: variant.id, snapshotHash: variant.snapshotHash!, caption: edited, actor: 'fixture', now: h.clock.now(),
    }))).resolves.toBe(true);
    const requests = await Promise.allSettled([dispatchBacklogItem(h.core, variant.id), dispatchBacklogItem(h.core, variant.id)]);
    expect(requests.filter(r => r.status === 'fulfilled'), requests.map(r => r.status === 'rejected' ? String(r.reason) : 'accepted').join('\n')).toHaveLength(1);
    expect(await h.db.publicationSlot.count({ where: { manual: true } })).toBe(1);
    await h.drain();
    expect(h.platform.timeline('fb-B1')[0].mediaChecksums).toHaveLength(4);
    expect(h.platform.timeline('fb-B1')[0].caption).toBe(edited);
    h.advance(5 * MIN);
    await cycle(h);
    expect(await h.db.sourcePost.count()).toBe(4);
    expect(await h.db.contentVariant.count()).toBe(4);
    expect(await h.db.asset.count()).toBe(6);
    expect((await pubsOf(h, 'B1')).map(p => p.status)).toEqual(['PUBLISHED_VERIFIED']);
    expect(h.failures).toEqual([]);
  }, 90_000);

  it('recovers attached and nested Reel MP4 files without sending the shares to the upload queue', async () => {
    mock.posts = [
      { id: 'pfbidSHARE', text: 'Nội dung chia sẻ của A1', video: true },
      { id: 'pfbidSHORTS', text: '', video: true },
      { id: 'pfbidREJECTED', text: 'Video đã được loại', video: true },
    ];
    await cycle(h);
    expect(await h.db.contentVariant.count({ where: { status: 'NEEDS_REVIEW' } })).toBe(3);
    const edited = 'Caption đã chỉnh trước khi tải lại video.';
    const previous = await h.db.contentVariant.findFirstOrThrow({ where: { revision: { post: { externalId: 'pfbidSHARE' } } } });
    await h.db.contentVariant.update({ where: { id: previous.id }, data: { caption: edited } });
    const rejected = await h.db.contentVariant.findFirstOrThrow({ where: { revision: { post: { externalId: 'pfbidREJECTED' } } } });
    await h.db.contentVariant.update({ where: { id: rejected.id }, data: { status: 'REJECTED' } });
    mock.posts[0].sharedReel = 'attached';
    mock.posts[1].sharedReel = 'shorts';
    mock.posts[2].sharedReel = 'attached';
    h.advance(5 * MIN);
    await cycle(h);
    const recovered = await h.db.contentVariant.findMany({
      where: { status: 'NEEDS_REVIEW' },
      include: { revision: { include: { post: true, assets: { include: { asset: true } } } } },
    });
    expect(recovered).toHaveLength(2);
    expect(recovered.find(v => v.revision.post.externalId === 'pfbidSHARE')?.caption).toBe(edited);
    for (const v of recovered) {
      expect(v.revision).toMatchObject({
        mediaStatus: 'READY', incomplete: [], post: { isShared: true },
        raw: { sharedPermalink: 'https://www.facebook.com/reel/1234567' },
        assets: [{ asset: { status: 'STORED', mime: 'video/mp4', sourceUrl: mock.baseUrl + '/video.mp4' } }],
      });
      await expect(h.db.$transaction(t => freezeSnapshot(t, {
        variantId: v.id, from: 'NEEDS_REVIEW', now: h.clock.now(), actor: 'fixture', caption: edited,
      }))).rejects.toThrow('chia sẻ trực tiếp trên Facebook');
    }
    h.advance(5 * MIN);
    await cycle(h);
    expect(await h.db.sourcePostRevision.count()).toBe(6);
    expect(await h.db.asset.count()).toBe(3);
    expect(await h.db.contentVariant.findMany({
      where: { sourcePostId: rejected.sourcePostId }, select: { status: true },
    })).toEqual([{ status: 'REJECTED' }]);
    expect(await h.db.publication.count()).toBe(0);
    expect(h.failures).toEqual([]);
    const library = new LibraryController(h.db, h.clock);
    const sourcePostId = recovered[0].sourcePostId;
    const actor = { role: 'admin', actor: 'test-library' } as const;
    const target = h.ids.targets.B1;
    await expect(library.confirmShare(sourcePostId, target, { permalink: 'https://www.facebook.com/reel/1234567' }, actor)).rejects.toThrow('bài mới');
    const result = await library.confirmShare(sourcePostId, target, { permalink: 'https://www.facebook.com/test/posts/1200' }, actor);
    expect(await h.db.publication.findUnique({ where: { id: result.publicationId } })).toMatchObject({ status: 'OPERATOR_CONFIRMED' });
    await expect(library.confirmShare(sourcePostId, target, { permalink: 'https://www.facebook.com/test/posts/1200' }, actor)).rejects.toThrow('đã có lượt đăng');
  }, 90_000);

  it('records a login wall without completing the baseline', async () => {
    mock.session = 'LOGGED_OUT';
    await cycle(h);
    const source = await h.db.source.findUniqueOrThrow({ where: { id: h.ids.sources.A1 } });
    expect(source).toMatchObject({ baselineDone: false, watermark: null, lastSuccessAt: null });
    expect(source.lastError).toContain('SOURCE_UNREADABLE');
  }, 30_000);

  it('uses the exact album cycle when the feed estimates one extra photo and the viewer has no next button', async () => {
    const id = '1004410';
    mock.posts = [{ id, text: 'Album có đủ sáu ảnh', photos: 5, more: 2, gallery: true, galleryWrapCount: 6, galleryPayload: true }];
    await cycle(h);
    const source = await h.db.sourcePost.findFirstOrThrow({ where: { externalId: id } });
    const revision = await h.db.sourcePostRevision.findUniqueOrThrow({
      where: { id: source.latestRevisionId! }, include: { assets: { include: { asset: true }, orderBy: { position: 'asc' } } },
    });
    expect(revision).toMatchObject({ incomplete: [], mediaStatus: 'READY', raw: { expectedPhotoCount: 6 } });
    expect(revision.assets.map(({ asset }) => asset.sourceRef)).toEqual(
      Array.from({ length: 6 }, (_, i) => `fb-public:${id}:image:${id}${i}`),
    );
    expect(revision.assets.every(({ asset }) => asset.status === 'STORED')).toBe(true);
  }, 45_000);

  it('recovers photos from the exact story without taking unrelated photos', async () => {
    mock.posts = [
      { id: 'pfbidPHOTO', text: 'Ảnh của bài nguồn', detailPhotoIds: ['111'] },
      { id: 'pfbidGROUP', text: 'Hai ảnh của bài nguồn', detailPhotoIds: ['222', '333'] },
    ];
    const reader = h.browser.registry.reader('fb-public');
    const result = await reader.readSince({
      id: h.ids.sources.A1, code: 'A1', externalRef: 'https://www.facebook.com/profile.php?id=' + mock.userId,
      exactPermalinks: mock.posts.map(post => mock.baseUrl + '/profile/posts/' + post.id),
    }, null, 5);
    expect(result.posts.map(post => [post.contentType, post.incomplete, post.media.map(media => media.ref)])).toEqual([
      ['SINGLE_PHOTO', [], ['fb-public:pfbidPHOTO:image:111']],
      ['MULTI_PHOTO', [], ['fb-public:pfbidGROUP:image:222', 'fb-public:pfbidGROUP:image:333']],
    ]);
  }, 30_000);

  it('saves both original profile photos for a mapping and rejects a photo from another owner', async () => {
    mock.profileArtwork = { avatar: '111', cover: '222' };
    await h.db.targetAccount.update({ where: { id: h.ids.targets.B1 }, data: { connector: 'fb-web' } });
    const mapping = await h.db.sourceTargetMapping.findFirstOrThrow({ where: { targetId: h.ids.targets.B1 } });
    const controller = new ProfileArtworkController(h.db, h.clock, h.browser.store);
    const read = async () => {
      expect(await controller.read(mapping.id, { role: 'admin', actor: 'test' })).toEqual({ queued: true });
      const record = await h.db.profileArtwork.findUniqueOrThrow({ where: { mappingId: mapping.id } });
      await handleProfileArtwork(h.browser, { mappingId: mapping.id, requestId: record.requestId });
      return (await controller.list())[0];
    };
    const artwork = await read();
    expect(artwork).toMatchObject({ status: 'READY', images: { avatar: { photoId: '111' }, cover: { photoId: '222' } } });
    const download = await controller.media(mapping.id, 'cover', artwork.requestId, '1');
    expect(download.getHeaders()).toMatchObject({ type: 'image/png', disposition: 'attachment; filename="cover.png"' });
    const chunks: Buffer[] = [];
    for await (const chunk of download.getStream()) chunks.push(chunk);
    expect(Buffer.concat(chunks).byteLength).toBeGreaterThan(20);

    const fake = h.browser.registry.publisher('fake');
    let failBeforeCover = true;
    const saved: string[] = [];
    h.browser.registry.addPublisher({
      key: 'fb-web', version: fake.version, capabilities: target => fake.capabilities(target),
      async openSession(target) {
        const session = await fake.openSession(target);
        session.replaceProfilePhoto = async ({ kind, beforeSave }) => {
          if (kind === 'cover' && failBeforeCover) throw new Error('Chưa mở được hộp ảnh bìa');
          await beforeSave(kind === 'avatar' ? '100' : '200');
          saved.push(kind);
          return { photoId: kind === 'avatar' ? '901' : '902' };
        };
        return session;
      },
    });
    const apply = async () => {
      expect(await controller.apply(mapping.id, { requestId: artwork.requestId }, { actor: 'test', role: 'admin' })).toEqual({ queued: true });
      const { applyId } = await h.db.profileArtwork.findUniqueOrThrow({ where: { mappingId: mapping.id } });
      await handleApplyProfileArtwork({ ...h.browser, actor: 'browser:test' }, { mappingId: mapping.id, requestId: artwork.requestId, applyId: applyId! });
      return (await controller.list())[0].apply;
    };
    expect(await apply()).toMatchObject({ status: 'FAILED', avatarId: '901', coverId: null });
    failBeforeCover = false;
    expect(await apply()).toMatchObject({ status: 'DONE', avatarId: '901', coverId: '902' });
    expect(saved).toEqual(['avatar', 'cover']);

    mock.profileArtwork.avatarOwner = '999';
    expect(await read()).toMatchObject({ status: 'FAILED', images: null });
    expect(await h.db.publication.count()).toBe(0);
  }, 30_000);

  it('saves the Reel native MP4 when the HD link fails and queues comments for every post in a manual scan', async () => {
    const reelId = '1014939';
    mock.posts = [
      { id: 'pfbidREEL', playbackVideoId: reelId, video: true, text: 'Nội dung đầy đủ của thước phim' },
      { id: 'pfbidEMPTY', text: 'Bài chưa có bình luận', emptyComments: true },
      ...Array.from({ length: 8 }, (_, i) => ({ id: 'pfbidCOMMENTS' + i, text: 'Bài có bình luận số ' + i, comments: true })),
    ];
    const sourceId = h.ids.sources.A1;
    await h.db.source.update({ where: { id: sourceId }, data: { collectComments: false } });
    expect((await handleSourcePoll(h.browser, { sourceId, collectComments: true })).outcome).toBe('OK');
    expect(await h.db.commentScan.count()).toBe(0);
    await h.db.source.update({ where: { id: sourceId }, data: { collectComments: true } });
    expect((await handleSourcePoll(h.browser, { sourceId, collectComments: true })).outcome).toBe('OK');
    const reel = await h.db.sourcePost.findUniqueOrThrow({ where: { sourceId_resetGeneration_externalId: { sourceId, resetGeneration: 0, externalId: reelId } } });
    expect(await h.db.commentScan.count()).toBe(10);
    await h.drain();
    const revision = await h.db.sourcePostRevision.findUniqueOrThrow({ where: { id: reel.latestRevisionId! },
      include: { assets: { include: { asset: true } } } });
    expect(revision).toMatchObject({ text: mock.posts[0].text, incomplete: [], mediaStatus: 'READY',
      assets: [{ asset: { kind: 'video', status: 'STORED', sourceUrl: mock.baseUrl + '/video.mp4' } }] });
    expect(await h.db.commentScan.count({ where: { status: 'COMPLETE', readCount: 2 } })).toBe(8);
    expect(await h.db.commentScan.count({ where: { status: 'COMPLETE', readCount: 0, expectedCount: 0 } })).toBe(1);
    expect(await h.db.sourceComment.count()).toBe(16);
  }, 90_000);

  it('reads story_message-only posts and archives the rendered quote background as an image', async () => {
    mock.posts = [
      { id: 'pfbidTEXTROLE', text: 'Bài chỉ có chữ trên bảng tin', messageRoleOnly: true },
      { id: 'pfbidQUOTEROLE', text: 'Bài chữ với ảnh nền', messageRoleOnly: true, quoteBackground: true },
    ];
    await cycle(h);
    const text = await h.db.sourcePost.findFirstOrThrow({ where: { externalId: 'pfbidTEXTROLE' } });
    expect(text.contentType).toBe('TEXT');
    const quote = await h.db.sourcePost.findFirstOrThrow({ where: { externalId: 'pfbidQUOTEROLE' } });
    expect(quote.contentType).toBe('QUOTE_IMAGE');
    const revision = await h.db.sourcePostRevision.findUniqueOrThrow({
      where: { id: quote.latestRevisionId! }, include: { assets: { include: { asset: true } } },
    });
    expect(revision).toMatchObject({ text: 'Bài chữ với ảnh nền', incomplete: [], mediaStatus: 'READY',
      raw: { expectedPhotoCount: 1 }, assets: [{ asset: { kind: 'image', mime: 'image/jpeg', status: 'STORED' } }] });
    const bytes = await h.media.store.get(revision.assets[0].asset.objectKey!);
    expect(bytes.subarray(0, 3)).toEqual(Buffer.from([0xff, 0xd8, 0xff]));
  }, 30_000);

  it('reads a thread whose links use the post alias already verified in the archive', async () => {
    mock.posts = [{ id: 'pfbidCURRENT', comments: true, commentPermalinkId: 'pfbidKNOWN', text: 'Bình luận trên bài đã đổi mã' }];
    await cycle(h);
    const post = await h.db.sourcePost.findFirstOrThrow({ where: { externalId: 'pfbidCURRENT' } });
    await h.db.sourcePostAlias.create({ data: { sourceId: h.ids.sources.A1, sourcePostId: post.id, externalId: 'pfbidKNOWN' } });
    const library = new LibraryController(h.db, h.clock);
    await library.queueComments(post.id, { role: 'admin', actor: 'test-library' }, { archiveOnly: true });
    await h.drain();
    const detail = await library.detail(post.id);
    expect(detail.scan).toMatchObject({ status: 'COMPLETE', readCount: 2 });
    expect(detail.comments.map(c => c.externalId)).toEqual(['101', '102']);
    expect(await h.db.sourceComment.count({ where: { sourcePostId: post.id, archiveOnly: true } })).toBe(2);
    expect(await h.db.publicationComment.count({ where: { source: { sourcePostId: post.id } } })).toBe(0);
  });

  it('shows posts by profile, archives a deduplicated comment tree, and requires a parent on the destination', async () => {
    mock.posts = [{
      id: 'pfbidTHREAD', comments: true, structuredComments: true, commentDelayMs: 1800,
      text: 'Đây là caption gốc https://s.shopee.vn/an_redir?affiliate_id=17 https://example.org/tin',
    }];
    await cycle(h);
    const library = new LibraryController(h.db, h.clock);
    const actor = { role: 'admin', actor: 'test-library' } as const;
    const from = await library.posts('A1', '1', '');
    expect(from.posts).toHaveLength(1);
    expect(from.posts[0].snippet).toContain('https://example.org/tin');
    expect(from.posts[0].snippet).not.toContain('shopee');
    const post = from.posts[0].id;
    // The link from the latest Facebook scan can use an alias of the original stored id.
    await h.db.sourcePost.update({ where: { id: post }, data: { externalId: 'pfbidOLDTHREAD' } });
    await h.db.sourcePostAlias.create({ data: {
      sourceId: h.ids.sources.A1, sourcePostId: post, externalId: 'pfbidTHREAD',
    } });
    const to = await library.posts('B1', '1', '');
    expect(to.posts.map(p => p.id)).toEqual([post]);
    const request = await library.queueComments(post, actor);
    expect((await library.queueComments(post, actor)).scanId).toBe(request.scanId);
    await handleCommentScan(h.browser, request);
    await handleCommentScan(h.browser, await library.queueComments(post, actor));
    const detail = await library.detail(post);
    expect(detail.scan).toMatchObject({ status: 'COMPLETE', readCount: 2, expectedCount: 2 });
    expect(detail.comments.map(c => [c.externalId, c.parentExternalId, c.text])).toEqual([
      ['101', null, 'Bình luận chính'], ['102', '101', 'Phản hồi'],
    ]);
    const targetId = h.ids.targets.B1;
    await h.db.targetAccount.update({ where: { id: targetId }, data: { connector: 'fb-web' } });
    const otherAuthor = await h.db.targetAccount.create({ data: { code: 'B2', name: 'Profile B2', connector: 'fb-web', externalId: '222' } });
    const [root, reply] = detail.comments;
    await library.updateComment(post, targetId, root.id, { action: 'approve', authorTargetId: otherAuthor.id, text: root.text }, actor);
    await library.updateComment(post, targetId, reply.id, { action: 'approve', authorTargetId: targetId, text: reply.text }, actor);
    const variant = detail.destinations[0].variant!;
    const base = 'https://www.facebook.com/test/posts/1100';
    await h.db.publication.create({ data: {
      sourcePostId: post, targetId, variantId: variant.id, status: 'OPERATOR_CONFIRMED', workflow: 'STANDARD', contentType: 'TEXT', snapshotHash: 'test', permalink: base,
    } });
    const replyInput = { action: 'posted', permalink: base + '?comment_id=201&reply_comment_id=202' };
    await expect(library.updateComment(post, targetId, reply.id, replyInput, actor)).rejects.toThrow('bình luận cha');
    await library.updateComment(post, targetId, root.id, { action: 'posted', permalink: base + '?comment_id=201' }, actor);
    await library.updateComment(post, targetId, reply.id, replyInput, actor);
    expect((await library.detail(post)).comments.map(c => [c.replays[0]?.status, c.replays[0]?.author?.code])).toEqual([
      ['POSTED', 'B2'], ['POSTED', 'B1'],
    ]);
  }, 55_000);

  it('verifies B1 identity and reads A1 only while holding the publishing account lock', async () => {
    const requireConnector = createRequire(join(process.cwd(), 'packages/connectors/fb-web/package.json'));
    const { chromium } = requireConnector('playwright-core') as typeof import('../../packages/connectors/fb-web/node_modules/playwright-core');
    const root = mkdtempSync(join(tmpdir(), 'seedingsys-test-session-'));
    const targetId = h.ids.targets.B1;
    const sourceId = h.ids.sources.A1;
    mock.signedInAs = '999999';
    mock.posts = [{ id: 'pfbidOWNER', text: 'Nội dung của A1' }, { id: 'pfbidOTHER', text: 'Bài của tài khoản khác', author: 'Bên thứ ba' }];
    try {
      const context = await chromium.launchPersistentContext(join(root, 'B1'), { executablePath: browser, headless: true });
      try { await context.addCookies([{ name: 'fixture-session', value: 'ok', url: mock.baseUrl, expires: Math.floor(Date.now() / 1000) + 3600 }]); }
      finally { await context.close(); }
      h.browser.registry.addReader(new FbPublicReadConnector({
        baseUrl: mock.baseUrl, executablePath: browser, profilesRoot: root, headless: true,
        enabledFormats: [], stepTimeoutMs: 6000, uploadTimeoutMs: 10_000, now: () => h.clock.now(),
      }, 'fb-session'));
      await h.db.source.update({ where: { id: sourceId }, data: { connector: 'fb-session' } });
      await h.db.targetAccount.update({ where: { id: targetId }, data: { connector: 'fb-web', externalId: mock.signedInAs } });
      await h.db.browserProfile.update({ where: { targetId }, data: { workerNodeId: null } });
      const lock = await acquireLease(h.db, { resource: accountResource(targetId), holder: 'publishing', ttlMs: MIN, now: h.clock.now() });
      expect(lock).toBeTruthy();
      const requestedAt = h.clock.now();
      await h.db.source.update({ where: { id: sourceId }, data: { lastPollAt: requestedAt } });
      const job = { sourceId, scheduled: true, requestedAt: requestedAt.toISOString() };
      expect((await handleSourcePoll(h.browser, job)).outcome).toBe('WAITING_FOR_ACCOUNT');
      await expect(handleSourcePoll(h.browser, job, 0)).rejects.toThrow('Phiên B1 đang bận');
      expect(await h.db.source.findUniqueOrThrow({ where: { id: sourceId } })).toMatchObject({
        lastPollAt: requestedAt, lastError: null, lastErrorAt: null,
      });
      const newer = new Date(+requestedAt + 1);
      await h.db.source.update({ where: { id: sourceId }, data: { lastPollAt: newer } });
      await handleSourcePoll(h.browser, job, SOURCE_POLL_BUSY_RETRIES);
      expect((await h.db.source.findUniqueOrThrow({ where: { id: sourceId } })).lastPollAt).toEqual(newer);
      await handleSourcePoll(h.browser, { ...job, requestedAt: newer.toISOString() }, SOURCE_POLL_BUSY_RETRIES);
      expect((await h.db.source.findUniqueOrThrow({ where: { id: sourceId } })).lastPollAt).toBeNull();
      expect(mock.timelineRequests).toHaveLength(0);
      await releaseLease(h.db, lock!, h.clock.now());
      const scanned = await handleSourcePoll(h.browser, job, 1);
      expect(scanned.outcome, (await h.db.source.findUniqueOrThrow({ where: { id: sourceId } })).lastError ?? '').toBe('OK');
      await h.drain();
      expect(await h.db.sourcePost.findMany({ select: { externalId: true } })).toEqual([{ externalId: 'pfbidOWNER' }]);
      expect(await h.db.contentVariant.count({ where: { status: 'READY' } })).toBe(1);
      expect(mock.timelineRequests[0]).toMatchObject({ path: '/me', cookie: 'fixture-session=ok' });
      await h.db.targetAccount.update({ where: { id: targetId }, data: { externalId: '888888' } });
      const before = mock.timelineRequests.filter(req => req.path === '/profile.php').length;
      expect((await handleSourcePoll(h.browser, { sourceId })).outcome).toBe('READ_ERROR');
      // Only the /me redirect, no second visit to the source.
      expect(mock.timelineRequests.filter(req => req.path === '/profile.php')).toHaveLength(before + 1);
      expect((await h.db.source.findUniqueOrThrow({ where: { id: sourceId } })).lastError).toContain('WRONG_IDENTITY');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 70_000);

  it('waits for the verified avatar label when the source name has no heading', async () => {
    mock.profileNameOutsideHeading = true;
    mock.profileHeaderDelay = 3200;
    const source = await h.db.source.findUniqueOrThrow({ where: { id: h.ids.sources.A1 } });
    const result = await h.browser.registry.reader(source.connector).readProfileDetails!(source);
    expect(result).toMatchObject({ name: mock.owner, facebookId: mock.userId });
    expect((await h.db.targetBrowserRun.count())).toBe(0);
  }, 45_000);
});
