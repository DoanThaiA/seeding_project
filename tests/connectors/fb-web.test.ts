import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ConnectorError, type MediaFile, type PublishSession, type VerifyHint } from '@seedingsys/connectors-core';
import { FbPublicReadConnector, FbWebPublishConnector, fbWebOptionsFromEnv, parseViTime, runCapability, type FbWebOptions } from '@seedingsys/connectors-fb-web';
import { FB_WEB_PUBLISH_FORMATS, type ContentType, type PublishSnapshot } from '@seedingsys/contracts';
import { captionFingerprint } from '@seedingsys/domain';
import { MockFb } from '../helpers/mock-fb';

const BROWSER = ['C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Google/Chrome/Application/chrome.exe', '/usr/bin/google-chrome', '/usr/bin/chromium'].find(existsSync);
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');

describe('parseViTime', () => {
  const now = new Date('2026-11-20T05:00:00Z'); // 12:00 in Vietnam
  it('reads the common relative forms', () => {
    expect(parseViTime('Vừa xong', now)?.at.getTime()).toBe(now.getTime());
    expect(parseViTime('5 phút', now)?.at.toISOString()).toBe('2026-11-20T04:55:00.000Z');
    expect(parseViTime('2 giờ', now)).toMatchObject({ tolMs: 3600_000 });
    expect(parseViTime('Hôm qua lúc 21:04', now)?.at.toISOString()).toBe('2026-11-19T14:04:00.000Z');
    expect(parseViTime('18 tháng 11 lúc 09:15', now)?.at.toISOString()).toBe('2026-11-18T02:15:00.000Z');
  });
  it('reads the English forms', () => {
    const at = (text: string) => parseViTime(text, now)?.at.toISOString();
    expect(at('Just now')).toBe(now.toISOString());
    expect(at('5m')).toBe('2026-11-20T04:55:00.000Z');
    expect(at('5 minutes ago')).toBe('2026-11-20T04:55:00.000Z');
    expect(at('Yesterday at 9:04 PM')).toBe('2026-11-19T14:04:00.000Z');
    expect(at('Today at 12:05 AM')).toBe('2026-11-19T17:05:00.000Z');
    expect(at('November 18 at 9:15\u202fAM')).toBe('2026-11-18T02:15:00.000Z');
    expect(at('Wednesday, November 18, 2026 at 9:15 AM')).toBe('2026-11-18T02:15:00.000Z');
    expect(at('18 November at 09:15')).toBe('2026-11-18T02:15:00.000Z');
    expect(at('December 25')).toBe('2025-12-25T05:00:00.000Z');
    expect(parseViTime('Marketplace 5', now)).toBeNull();
    expect(parseViTime('Monday', now)).toBeNull();
  });
  it('returns null for anything it does not understand', () => {
    expect(parseViTime('Thứ Hai', now)).toBeNull();
    expect(parseViTime('', now)).toBeNull();
  });
});

describe.skipIf(!BROWSER)('fb-web connector against the mock Facebook UI', () => {
  let mock: MockFb;
  let dir: string;
  let files: string[];
  let opts: FbWebOptions;
  let connector: FbWebPublishConnector;
  const target = { id: 't1', code: 'B1', externalId: '100012345', audience: 'ONLY_ME', uiLocale: 'vi-VN', profileDir: '/profiles/B1' };

  beforeAll(async () => {
    mock = new MockFb();
    await mock.start();
    dir = mkdtempSync(join(tmpdir(), 'fbweb-test-'));
    files = [1, 2, 3].map((i) => {
      const f = join(dir, `img${i}.png`);
      writeFileSync(f, Buffer.concat([PNG, Buffer.from([i])]));
      return f;
    });
    opts = {
      baseUrl: mock.baseUrl,
      profilesRoot: join(dir, 'profiles'),
      headless: true,
      channel: BROWSER!.includes('msedge') ? 'msedge' : undefined,
      executablePath: BROWSER!.includes('msedge') ? undefined : BROWSER,
      enabledFormats: ['TEXT', 'SINGLE_PHOTO', 'MULTI_PHOTO'],
      stepTimeoutMs: 6000,
      uploadTimeoutMs: 15_000,
      verifyMode: 'strict',
    };
    connector = new FbWebPublishConnector(opts);
  });
  afterAll(async () => {
    await mock.stop();
    rmSync(dir, { recursive: true, force: true });
  });
  it('reads only displayed profile details and verifies a bio after saving it through the visible editor', async () => {
    mock.bio = 'Tiểu sử nguồn';
    try {
      const reader = new FbPublicReadConnector(opts);
      const snapshot = await reader.readProfileDetails({ id: 'source', code: 'A1', externalRef: 'https://www.facebook.com/profile.php?id=' + target.externalId });
      expect(snapshot).toMatchObject({ name: 'Hồ sơ thử nghiệm', facebookId: target.externalId, bio: 'Tiểu sử nguồn', intro: ['Sống tại Huế'] });
      expect(snapshot.sections.find(section => section.key === 'overview')).toMatchObject({ status: 'VISIBLE',
        categories: [{ label: 'Thông tin cá nhân', values: ['Thông tin hiển thị'] }] });
      expect(snapshot.sections.find(section => section.key === 'work_and_education')).toMatchObject({ status: 'VISIBLE',
        categories: [{ label: 'Công việc', values: ['Công việc hiển thị'] }] });
      expect(snapshot.sections.find(section => section.key === 'places')?.status).toBe('UNAVAILABLE');
      const session = await connector.openSession(target);
      try {
        let saves = 0;
        const input = { externalId: target.externalId, bio: 'Tiểu sử đã chỉnh', beforeSave: async () => { saves++; } };
        await session.replaceProfileBio!(input);
        await session.replaceProfileBio!(input);
        expect(saves).toBe(1);
        expect(mock.bio).toBe('Tiểu sử đã chỉnh');
      } finally { await session.close(); }
    } finally { mock.bio = undefined; }
  }, 45_000);
  beforeEach(() => {
    Object.assign(mock, { session: 'OK', vanity: null, defaultAudience: 'Chỉ mình tôi', audienceLocked: false, mangleCaption: false, reelViaMenu: false, english: false, pfbidCommentLinks: false, nestedReplies: false, directReplyLabel: 'Viết phản hồi', pfbidPhotoStory: false, photoProfileCommentLinks: false, rotatingPfbid: false, commentReceiptMode: 'normal', postMode: 'normal', toast: true, posts: [], comments: [] });
  });

  const withSession = async <T>(fn: (s: PublishSession) => Promise<T>): Promise<T> => {
    const s = await connector.openSession(target);
    try {
      return await fn(s);
    } finally {
      await s.close();
    }
  };
  const media = (n: number): MediaFile[] => files.slice(0, n).map((f, i) => ({ position: i, checksum: `sum${i}`, mime: 'image/png', kind: 'image', location: f }));
  const snap = (caption: string, n = 0, over: Partial<PublishSnapshot> = {}): PublishSnapshot => ({
    variantId: 'v1',
    targetId: 't1',
    contentType: (n === 0 ? 'TEXT' : n === 1 ? 'SINGLE_PHOTO' : 'MULTI_PHOTO') as ContentType,
    caption,
    audience: 'ONLY_ME',
    media: media(n).map((m) => ({ position: m.position, assetId: `a${m.position}`, checksum: m.checksum, objectKey: 'k', mime: m.mime, kind: m.kind })),
    ...over,
  });
  const hint = (caption: string, mediaCount = 0) => ({ captionFingerprint: captionFingerprint(caption), caption, mediaCount, committedAt: new Date(), windowMs: 30 * 60_000 });
  const expectation = (c: string, n = 0, audience = 'ONLY_ME') => ({ caption: c, mediaCount: n, mediaChecksums: media(n).map((m) => m.checksum), audience });

  it('advertises only the formats it was explicitly given (fail closed)', () => {
    expect(new FbWebPublishConnector({ ...opts, enabledFormats: [] }).capabilities(target)).toMatchObject({ TEXT: false, VIDEO: false, MULTI_PHOTO: false });
    expect(connector.capabilities(target)).toMatchObject({ TEXT: true, SINGLE_PHOTO: true, MULTI_PHOTO: true, VIDEO: false });
    expect(connector.capabilities(target)).not.toHaveProperty('NAMED_ALBUM');
    expect(fbWebOptionsFromEnv({}).enabledFormats).toEqual(FB_WEB_PUBLISH_FORMATS);
    expect(fbWebOptionsFromEnv({ FB_ENABLED_FORMATS: '' }).enabledFormats).toEqual(FB_WEB_PUBLISH_FORMATS);
    expect(fbWebOptionsFromEnv({ FB_ENABLED_FORMATS: 'VIDEO' }).enabledFormats).toEqual(['VIDEO']);
  });

  it('changes and verifies the avatar and cover only after authorization to save', async () => {
    mock.artwork = { avatar: '101', cover: null };
    mock.artworkSaves = [];
    try {
      await withSession(async session => {
        const file = { name: 'avatar.png', mimeType: 'image/png', buffer: PNG };
        await expect(session.replaceProfilePhoto!({
          kind: 'avatar', externalId: target.externalId, file,
          beforeSave: async () => { throw new Error('save authorization revoked'); },
        })).rejects.toThrow('save authorization revoked');
        expect(mock.artworkSaves).toHaveLength(0);
        for (const [kind, old, next] of [['avatar', '101', '901'], ['cover', null, '902']] as const) {
          expect(await session.replaceProfilePhoto!({
            kind, externalId: target.externalId, file: { ...file, name: kind + '.png' },
            beforeSave: async prior => {
              expect(prior).toBe(old);
              expect(mock.artwork![kind]).toBe(old);
            },
          })).toEqual({ photoId: next });
        }
      });
      expect(mock.artworkSaves).toEqual([
        { kind: 'avatar', name: 'avatar.png', size: PNG.length, share: false },
        { kind: 'cover', name: 'cover.png', size: PNG.length, share: false },
      ]);
      expect(mock.posts).toHaveLength(0);
    } finally {
      mock.artwork = undefined;
    }
  }, 30_000);

  it('reports logged-out and checkpoint states without trying to get past them', async () => {
    expect(await withSession((s) => s.sessionState())).toBe('OK');
    mock.session = 'LOGGED_OUT';
    expect(await withSession((s) => s.sessionState())).toBe('LOGGED_OUT');
    mock.session = 'CHECKPOINT';
    expect(await withSession((s) => s.sessionState())).toBe('CHECKPOINT');
    await expect(withSession((s) => s.prepare(snap('x'), []))).rejects.toMatchObject({ kind: 'CHECKPOINT' });
  });

  it('checks identity by numeric id or vanity name and rejects a different account', async () => {
    expect(await withSession((s) => s.checkIdentity(' 100012345 '))).toMatchObject({ ok: true, observed: '100012345' });
    expect(await withSession((s) => s.checkIdentity(' 999 '))).toMatchObject({ ok: false, observed: '100012345' });
    mock.vanity = 'tester.vn';
    expect(await withSession((s) => s.checkIdentity('Tester.VN'))).toMatchObject({ ok: true });
    mock.session = 'LOGGED_OUT';
    expect(await withSession((s) => s.checkIdentity('100012345'))).toMatchObject({ ok: false, observed: 'logged_out' });
  });

  it('prepare + preview never publish; commit publishes once; verify finds exactly that post', async () => {
    const caption = 'Giảm 30% đến 25/11.\nKhông áp dụng online.';
    await withSession(async (s) => {
      const d = await s.prepare(snap(caption), []);
      expect(mock.posts).toHaveLength(0); // nothing posted yet
      const pv = await s.previewCheck(d, expectation(caption));
      expect(pv).toMatchObject({ ok: true, audienceOk: true, problems: [] });
      expect(mock.posts).toHaveLength(0);
      const sig = await s.commit(d);
      expect(mock.posts).toHaveLength(1);
      expect(sig.permalink).toMatch(/\/posts\/p1$/);
      const v = await s.verify(hint(caption));
      expect(v).toMatchObject({ kind: 'VERIFIED' });
      if (v.kind === 'VERIFIED') expect(v.permalink).toMatch(/\/posts\/p1$/);
    });
    expect(mock.posts[0].caption.replace(/\s+/g, ' ')).toBe(caption.replace(/\s+/g, ' '));
  });

  it.each([true, false])('publishes photos publicly and verifies the post on an English Facebook (toast: %s)', async toast => {
    Object.assign(mock, { english: true, defaultAudience: 'Only me', toast });
    await withSession(async (s) => {
      const caption = 'Bài thử giao diện tiếng Anh';
      const draft = await s.prepare(snap(caption, 2, { audience: 'PUBLIC' }), media(2));
      expect(await s.previewCheck(draft, expectation(caption, 2, 'PUBLIC'))).toEqual({ ok: true, problems: [], audienceOk: true });
      const signal = await s.commit(draft);
      expect(!!signal.permalink).toBe(toast);
      expect(mock.posts).toMatchObject([{ caption, media: 2, audience: 'Public' }]);
      expect(await s.verify({ ...hint(caption, 2), commitSignal: signal })).toMatchObject({ kind: 'VERIFIED', externalPostId: mock.posts[0].id });
    });
  });

  it('refuses to publish on an English Facebook whose audience cannot be changed, and discards the draft', async () => {
    Object.assign(mock, { english: true, defaultAudience: 'Public', audienceLocked: true });
    await withSession(async (s) => {
      const draft = await s.prepare(snap('English audience'), []);
      expect(await s.previewCheck(draft, expectation('English audience'))).toMatchObject({ ok: false, audienceOk: false });
      await s.discardDraft(draft);
      expect(mock.posts).toHaveLength(0);
    });
  });

  it('does not take "Friends of friends" for "Friends"', async () => {
    Object.assign(mock, { english: true, defaultAudience: 'Friends of friends', audienceLocked: true });
    await withSession(async (s) => {
      const draft = await s.prepare(snap('Wider audience', 0, { audience: 'FRIENDS' }), []);
      expect(await s.previewCheck(draft, expectation('Wider audience', 0, 'FRIENDS'))).toMatchObject({ ok: false, audienceOk: false });
    });
  });

  it('works without a confirmation toast (verify finds the post on the timeline)', async () => {
    mock.toast = false;
    await withSession(async (s) => {
      const d = await s.prepare(snap('Không có toast'), []);
      expect((await s.commit(d)).permalink).toBeUndefined();
      expect(await s.verify(hint('Không có toast'))).toMatchObject({ kind: 'VERIFIED' });
    });
  });

  it.each([false, true])('opens the Reel composer (menu-only: %s), verifies audience and publishes a Reel', async reelViaMenu => {
    const path = join(dir, 'reel.mp4');
    writeFileSync(path, Buffer.from('mock video'));
    const video = { position: 0, checksum: 'reel', mime: 'video/mp4', kind: 'video', location: path };
    const caption = 'Một thước phim có mô tả';
    mock.defaultAudience = 'Công khai';
    mock.reelViaMenu = reelViaMenu;
    mock.toast = !reelViaMenu;
    await withSession(async s => {
      const draft = await s.prepare(snap(caption, 0, { contentType: 'REEL' }), [video]);
      expect(mock.posts).toHaveLength(0);
      expect(await s.previewCheck(draft, expectation(caption, 1))).toMatchObject({ ok: true, audienceOk: true });
      expect(mock.posts).toHaveLength(0);
      const signal = await s.commit(draft);
      expect(mock.posts).toMatchObject([{ reel: true, video: true, audience: 'Chỉ mình tôi' }]);
      if (reelViaMenu) expect(signal.permalink).toBeUndefined();
      else expect(signal.permalink).toContain('/reel/');
      mock.posts[0].hiddenTime = true;
      expect(await s.verify({ ...hint(caption, 1), contentType: 'REEL', commitSignal: signal })).toMatchObject({
        kind: 'VERIFIED', permalink: `${mock.baseUrl}/reel/${mock.posts[0].id}`,
      });
    });
  });

  it('publishes a public Reel on an English Facebook', async () => {
    Object.assign(mock, { english: true, reelViaMenu: true, defaultAudience: 'Only me' });
    const video = join(dir, 'reel-en.mp4');
    writeFileSync(video, 'mock-video');
    const caption = 'English reel for a full publish check';
    await withSession(async (s) => {
      const file: MediaFile = { position: 0, checksum: 'reel', mime: 'video/mp4', kind: 'video', location: video };
      const draft = await s.prepare(snap(caption, 0, { contentType: 'REEL', audience: 'PUBLIC' }), [file]);
      expect(await s.previewCheck(draft, { caption, mediaCount: 1, mediaChecksums: ['reel'], audience: 'PUBLIC' })).toMatchObject({ ok: true });
      const signal = await s.commit(draft);
      expect(signal.permalink).toContain('/reel/');
      expect(mock.posts).toMatchObject([{ caption, reel: true, audience: 'Public' }]);
    });
  });

  it.each(['Công khai', 'Chỉ mình tôi'])('publishes a public Reel when the settings chip carries a description (default: %s)', async start => {
    const path = join(dir, 'reel-public.mp4');
    writeFileSync(path, Buffer.from('mock video'));
    const video = { position: 0, checksum: 'reel', mime: 'video/mp4', kind: 'video', location: path };
    const caption = 'Thước phim công khai';
    mock.defaultAudience = start;
    mock.reelViaMenu = true;
    mock.toast = false;
    await withSession(async s => {
      const draft = await s.prepare(snap(caption, 0, { contentType: 'REEL', audience: 'PUBLIC' }), [video]);
      expect(await s.previewCheck(draft, expectation(caption, 1, 'PUBLIC'))).toMatchObject({ ok: true, audienceOk: true });
      await s.commit(draft);
      expect(mock.posts).toMatchObject([{ reel: true, video: true, audience: 'Công khai' }]);
    });
  });

  it('verifies a captionless Reel only by its direct post receipt', async () => {
    const location = join(dir, 'reel-without-caption.mp4');
    writeFileSync(location, Buffer.from('mock video'));
    const video = { position: 0, checksum: 'reel', mime: 'video/mp4', kind: 'video', location };
    await withSession(async s => {
      const draft = await s.prepare(snap('', 0, { contentType: 'REEL' }), [video]);
      expect(await s.previewCheck(draft, expectation('', 1))).toMatchObject({ ok: true, audienceOk: true });
      const commitSignal = await s.commit(draft);
      const verifyHint = { ...hint('', 1), contentType: 'REEL' as const };
      expect(await s.verify(verifyHint)).toMatchObject({ kind: 'NOT_FOUND', conclusive: false });
      expect(await s.verify({ ...verifyHint, commitSignal })).toMatchObject({
        kind: 'VERIFIED', permalink: `${mock.baseUrl}/reel/${mock.posts[0].id}`,
      });
    });
  });

  it('sends a comment and then replies to its verified permalink', async () => {
    const post = mock.addPost({ caption: 'Bài để thử bình luận' });
    const destination = new URL('/posts/' + post.id, mock.baseUrl);
    await withSession(async s => {
      expect(await s.checkIdentity(target.externalId)).toMatchObject({ ok: true });
      await expect(s.postComment!({ post: destination, text: 'Chưa được phép gửi' }, async () => { throw new Error('stopped'); })).rejects.toThrow('stopped');
      expect(mock.comments.filter(c => c.postId === post.id)).toHaveLength(0);
      const root = await s.postComment!({ post: destination, text: 'Bình luận gốc' }, async () => {});
      expect(root?.permalink).toContain('comment_id=' + root?.externalId);
      const reply = await s.postComment!({ post: new URL(root!.permalink), parentId: root!.externalId, text: 'Phản hồi đúng nhánh' }, async () => {});
      expect(reply?.permalink).toContain('comment_id=' + root?.externalId + '&reply_comment_id=');
      const nested = await s.postComment!({ post: new URL(reply!.permalink), parentId: reply!.externalId, text: 'Phản hồi tiếp' }, async () => {});
      expect(nested?.permalink).toContain('comment_id=' + root?.externalId + '&reply_comment_id=' + nested?.externalId);
      expect(mock.comments.filter(c => c.postId === post.id)).toMatchObject([
        { text: 'Bình luận gốc' }, { text: 'Phản hồi đúng nhánh', parentId: root?.externalId },
        { text: 'Phản hồi tiếp', parentId: reply?.externalId },
      ]);
    });
  });

  it.each(['12345', '12345:67890'])('reads only the verified caption for %s and a photo with an empty caption', async id => {
    const post = mock.addPost({ id, caption: 'Hội sách cuối tuần.\nVào cửa tự do.', previewFixture: true });
    const photo = mock.addPost({ caption: '', photoId: '346576', previewFixture: true });
    mock.comments.push({ postId: post.id, id: 'c1', text: 'Bình luận có sẵn' });
    await withSession(async session => {
      expect(await session.checkIdentity(target.externalId)).toMatchObject({ ok: true });
      const link = new URL('https://www.facebook.com/posts/' + post.id);
      expect(await session.readCommentPost!(link)).toMatchObject({ url: link.href, caption: post.caption, author: 'Hồ sơ thử nghiệm' });
      expect(await session.readCommentPost!(new URL('https://www.facebook.com/photo?fbid=' + photo.photoId))).toMatchObject({
        author: 'Hồ sơ thử nghiệm', caption: '',
      });
      expect(mock.comments).toMatchObject([{ text: 'Bình luận có sẵn' }]);
    });
  });

  it('reads the primary album story when its numeric permalink has a pfbid alias', async () => {
    const post = mock.addPost({ id: '54321', caption: 'Album có link số và pfbid ❤️', storyAlias: 'pfbidAlbumAlias', previewFixture: true });
    await withSession(async session => {
      expect(await session.checkIdentity(target.externalId)).toMatchObject({ ok: true });
      const link = new URL(`https://www.facebook.com/permalink.php?story_fbid=${post.id}&id=${target.externalId}`);
      expect(await session.readCommentPost!(link)).toMatchObject({ url: link.href, caption: post.caption });
    });
  });

  it('replies under the right parent when replies render inside their parent card', async () => {
    const post = mock.addPost({ caption: 'Bài có phản hồi lồng nhau' });
    mock.nestedReplies = true;
    mock.directReplyLabel = 'Trả lời Tác giả…';
    const destination = new URL('/posts/' + post.id, mock.baseUrl);
    await withSession(async s => {
      expect(await s.checkIdentity(target.externalId)).toMatchObject({ ok: true });
      const send = (parent: { externalId: string; permalink: string } | null, text: string) =>
        s.postComment!(parent ? { post: new URL(parent.permalink), parentId: parent.externalId, text } : { post: destination, text }, async () => {});
      const root = await send(null, 'Bình luận gốc');
      const first = await send(root, 'Phản hồi thứ nhất');
      // The root card now also holds the first reply's own Reply button.
      const second = await send(root, 'Phản hồi thứ hai');
      const nested = await send(first, 'Phản hồi cho phản hồi thứ nhất');
      expect(second?.permalink).toContain(`comment_id=${root?.externalId}&reply_comment_id=${second?.externalId}`);
      expect(nested?.permalink).toContain(`comment_id=${root?.externalId}&reply_comment_id=${nested?.externalId}`);
      expect(mock.comments.filter(c => c.postId === post.id)).toMatchObject([
        { text: 'Bình luận gốc' }, { text: 'Phản hồi thứ nhất', parentId: root?.externalId },
        { text: 'Phản hồi thứ hai', parentId: root?.externalId }, { text: 'Phản hồi cho phản hồi thứ nhất', parentId: first?.externalId },
      ]);
    });
  });

  it('confirms comments whose links use a pfbid post id, and stores them on the destination URL', async () => {
    const post = mock.addPost({ caption: 'Bài có link bình luận pfbid' });
    mock.pfbidCommentLinks = true;
    const destination = new URL('/posts/' + post.id, mock.baseUrl);
    await withSession(async s => {
      expect(await s.checkIdentity(target.externalId)).toMatchObject({ ok: true });
      const root = await s.postComment!({ post: destination, text: 'Trích bình luận gốc của A · https://x.test/a\n\nNội dung gốc' }, async () => {});
      expect(root?.permalink).toBe(`${mock.baseUrl}/posts/${post.id}?comment_id=${root?.externalId}`);
      const reply = await s.postComment!({ post: new URL(root!.permalink), parentId: root!.externalId, text: 'Phản hồi pfbid' }, async () => {});
      expect(reply?.permalink).toBe(`${mock.baseUrl}/posts/${post.id}?comment_id=${root?.externalId}&reply_comment_id=${reply?.externalId}`);
    });
  });

  it('confirms a comment with a plain profile link before the comment body', async () => {
    const post = mock.addPost({ caption: 'Bài có tác giả bình luận dạng liên kết hồ sơ' });
    mock.commentReceiptMode = 'profile-link';
    const destination = new URL('/posts/' + post.id, mock.baseUrl);
    await withSession(async s => {
      expect(await s.checkIdentity(target.externalId)).toMatchObject({ ok: true });
      const receipt = await s.postComment!({ post: destination, text: 'Nội dung đã duyệt' }, async () => {});
      expect(receipt?.permalink).toBe(`${destination.href}?comment_id=${mock.comments[0].id}`);
      expect(mock.comments).toHaveLength(1);
    });
  });

  it.each(['profile-link', 'wrong-author'] as const)('checks a group member permalink when verifying a comment (%s)', async mode => {
    const post = mock.addPost({ id: '701', group: 'cong-dong', caption: 'Bài trong nhóm' });
    mock.commentReceiptMode = mode;
    const destination = new URL(`/groups/cong-dong/posts/${post.id}`, mock.baseUrl);
    await withSession(async session => {
      expect(await session.checkIdentity(target.externalId)).toMatchObject({ ok: true });
      const receipt = await session.postComment!({ post: destination, text: 'Bình luận trong nhóm' }, async () => {});
      expect(mock.comments).toHaveLength(1);
      const commentId = mock.comments[0].id;
      expect(receipt).toEqual(mode === 'wrong-author' ? null : {
        externalId: commentId, permalink: `${destination.href}?comment_id=${commentId}`,
      });
    });
  });

  it.each([false, true])('confirms a photo comment only when the story links back to that photo (missing: %s)', async omitPhotoAttachment => {
    mock.addPost({ id: '801', photoId: '901', caption: 'Ảnh có bình luận', omitPhotoAttachment, photoReceiptAfterReload: !omitPhotoAttachment });
    const destination = new URL('/photo/?fbid=901', mock.baseUrl);
    await withSession(async s => {
      expect(await s.checkIdentity(target.externalId)).toMatchObject({ ok: true });
      const receipt = await s.postComment!({ post: destination, text: 'Bình luận của bài ảnh' }, async () => {});
      if (omitPhotoAttachment) expect(receipt).toBeNull();
      else {
        expect(receipt?.permalink).toBe(`${destination.href}&comment_id=${mock.comments[0].id}`);
        const reply = await s.postComment!({ post: new URL(receipt!.permalink), parentId: receipt!.externalId, text: 'Phản hồi bài ảnh' }, async () => {});
        expect(reply?.permalink).toBe(`${receipt!.permalink}&reply_comment_id=${mock.comments[1].id}`);
        expect(mock.comments[1].parentId).toBe(receipt!.externalId);
      }
      expect(mock.comments).toHaveLength(omitPhotoAttachment ? 1 : 2);
    });
  });

  it('keeps the line breaks of a multi-line comment and reply instead of sending at the first line', async () => {
    const post = mock.addPost({ caption: 'Bài có bình luận nhiều dòng' });
    const destination = new URL('/posts/' + post.id, mock.baseUrl);
    await withSession(async s => {
      expect(await s.checkIdentity(target.externalId)).toMatchObject({ ok: true });
      const root = await s.postComment!({ post: destination, text: 'Dòng một\nDòng hai\n\nDòng bốn' }, async () => {});
      expect(root).not.toBeNull();
      const reply = await s.postComment!({ post: new URL(root!.permalink), parentId: root!.externalId, text: 'Trả lời\nhai dòng' }, async () => {});
      expect(reply).not.toBeNull();
      expect(mock.comments).toMatchObject([{ text: 'Dòng một\nDòng hai\n\nDòng bốn' }, { text: 'Trả lời\nhai dòng', parentId: root!.externalId }]);
    });
  });

  it.each(['attached', 'unrelated', 'outside-rail'] as const)('verifies root comments using the exact photo story and visible rail (%s)', async mode => {
    const text = 'Bình luận trên đúng ảnh';
    mock.addPost({ id: '801', photoId: '901', caption: 'Ảnh có mã bài khác với mã ảnh',
      photoProfileReceipt: mode === 'outside-rail' ? 'attached' : mode });
    mock.photoProfileCommentLinks = mode === 'outside-rail' ? 'outside-rail' : 'single-id';
    mock.comments.push({ postId: '801', id: '501', text });
    const post = new URL('/photo/?fbid=901', mock.baseUrl);
    await withSession(async session => {
      expect(await session.checkIdentity(target.externalId)).toMatchObject({ ok: true });
      const receipt = await session.postComment!({ post, text }, async () => {});
      expect(mock.comments).toHaveLength(2);
      expect(receipt).toEqual(mode === 'attached'
        ? { externalId: '601', permalink: post.href + '&comment_id=601' } : null);
    });
  });

  it('verifies a comment without a visible permalink by reopening the exact thread without sending again', async () => {
    const post = mock.addPost({ id: '802', caption: 'Bài có bình luận chỉ hiện trong dữ liệu', structuredReceiptAfterReload: true });
    const text = 'Bình luận cần xác minh';
    mock.comments.push({ postId: post.id, id: '501', text, at: Date.now() - 120_000 });
    const destination = new URL(`/posts/${post.id}`, mock.baseUrl);
    await withSession(async session => {
      expect(await session.checkIdentity(target.externalId)).toMatchObject({ ok: true });
      const receipt = await session.postComment!({ post: destination, text }, async () => {});
      expect(receipt).toEqual({ externalId: '601', permalink: `${destination.href}?comment_id=601` });
      expect(mock.comments.map(comment => comment.id)).toEqual(['501', '601']);
    });
  });

  it('confirms comments and replies whose pfbid link is not in the page data, through the encoded comment link', async () => {
    const post = mock.addPost({ caption: 'Bài có pfbid đổi giữa các lần tải' });
    mock.rotatingPfbid = true;
    mock.nestedReplies = true;
    const destination = new URL('/posts/' + post.id, mock.baseUrl);
    await withSession(async s => {
      expect(await s.checkIdentity(target.externalId)).toMatchObject({ ok: true });
      const root = await s.postComment!({ post: destination, text: 'Bình luận pfbid đổi' }, async () => {});
      expect(root?.permalink).toBe(`${destination.href}?comment_id=${mock.comments[0].id}`);
      const reply = await s.postComment!({ post: new URL(root!.permalink), parentId: root!.externalId, text: 'Phản hồi pfbid đổi' }, async () => {});
      expect(reply?.permalink).toBe(`${root!.permalink}&reply_comment_id=${mock.comments[1].id}`);
      expect(mock.comments[1].parentId).toBe(root!.externalId);
    });
  });

  it('comments and replies on a photo whose comment links use a pfbid story id', async () => {
    mock.addPost({ id: '801', photoId: '901', caption: 'Ảnh có link pfbid' });
    mock.pfbidPhotoStory = true;
    mock.nestedReplies = true;
    const destination = new URL('/photo/?fbid=901', mock.baseUrl);
    await withSession(async s => {
      expect(await s.checkIdentity(target.externalId)).toMatchObject({ ok: true });
      const root = await s.postComment!({ post: destination, text: 'Bình luận ảnh pfbid' }, async () => {});
      expect(root?.permalink).toBe(`${destination.href}&comment_id=${mock.comments[0].id}`);
      const reply = await s.postComment!({ post: new URL(root!.permalink), parentId: root!.externalId, text: 'Phản hồi ảnh pfbid' }, async () => {});
      expect(reply?.permalink).toBe(`${root!.permalink}&reply_comment_id=${mock.comments[1].id}`);
      expect(mock.comments[1].parentId).toBe(root!.externalId);
    });
  });

  it.each(['rail', 'single-id', 'outside-rail'] as const)('only replies to an encoded profile link in the photo rail (%s)', async placement => {
    mock.addPost({ id: '801', photoId: '901', caption: 'Ảnh có liên kết bình luận dạng hồ sơ' });
    mock.comments.push({ postId: '801', id: '501', text: 'Bình luận cha đã xác nhận' });
    mock.photoProfileCommentLinks = placement;
    await withSession(async session => {
      expect(await session.checkIdentity(target.externalId)).toMatchObject({ ok: true });
      let submissions = 0;
      const reply = session.postComment!({
        post: new URL('/photo/?fbid=901&comment_id=501', mock.baseUrl), parentId: '501', text: 'Phản hồi đúng ảnh',
      }, async () => { submissions++; });
      if (placement === 'outside-rail') {
        await expect(reply).rejects.toThrow('Không tìm thấy đúng bình luận cha.');
        expect(submissions).toBe(0);
        expect(mock.comments).toHaveLength(1);
      } else {
        expect(await reply).toEqual({ externalId: '601',
          permalink: mock.baseUrl + '/photo/?fbid=901&comment_id=501&reply_comment_id=601' });
        expect(submissions).toBe(1);
        expect(mock.comments[1]).toMatchObject({ parentId: '501', text: 'Phản hồi đúng ảnh' });
        if (placement === 'single-id') {
          const nested = await session.postComment!({
            post: new URL(mock.baseUrl + '/photo/?fbid=901&comment_id=501&reply_comment_id=601'),
            parentId: '601', text: 'Phản hồi cấp hai\n\nCòn nguyên nội dung 🙂',
          }, async () => { submissions++; });
          expect(nested?.permalink).toBe(mock.baseUrl + '/photo/?fbid=901&comment_id=501&reply_comment_id=602');
          expect(mock.comments[2]).toMatchObject({ parentId: '601', text: 'Phản hồi cấp hai\n\nCòn nguyên nội dung 🙂' });
          const sibling = await session.postComment!({
            post: new URL(mock.baseUrl + '/photo/?fbid=901&comment_id=501'), parentId: '501', text: 'Một phản hồi khác',
          }, async () => { submissions++; });
          expect(sibling?.permalink).toBe(mock.baseUrl + '/photo/?fbid=901&comment_id=501&reply_comment_id=603');
          expect(mock.comments[3]).toMatchObject({ parentId: '501' });
        }
      }
    });
  });

  it('verifies an album comment when Facebook uses the other story ID for the same photos', async () => {
    mock.addPost({ id: '801', storyAlias: '802', albumPhotos: ['901','902'], caption: 'Album có hai ảnh' });
    const destination = new URL(`/permalink.php?story_fbid=801&id=${mock.userId}`, mock.baseUrl);
    await withSession(async s => {
      expect(await s.checkIdentity(target.externalId)).toMatchObject({ ok: true });
      const receipt = await s.postComment!({ post: destination, text: 'Bình luận album' }, async () => {});
      expect(receipt?.permalink).toBe(`${destination.href}&comment_id=${mock.comments[0].id}`);
      expect(mock.comments).toHaveLength(1);
    });
  });

  it.each(['related-post', 'wrong-author', 'wrong-text'] as const)('rejects a %s comment receipt after submit', async mode => {
    const post = mock.addPost({ caption: 'Bài có kết quả bình luận chưa xác minh' });
    mock.commentReceiptMode = mode;
    const destination = new URL('/posts/' + post.id, mock.baseUrl);
    await withSession(async s => {
      expect(await s.checkIdentity(target.externalId)).toMatchObject({ ok: true });
      const receipt = await s.postComment!({ post: destination, text: 'Nội dung đã duyệt' }, async () => {});
      expect(receipt).toBeNull();
      expect(mock.comments).toHaveLength(1);
    });
  });

  it('switches the composer audience when needed, and refuses to commit-ready if it cannot', async () => {
    mock.defaultAudience = 'Bạn bè';
    await withSession(async (s) => {
      const d = await s.prepare(snap('Đổi đối tượng'), []);
      expect(await s.previewCheck(d, expectation('Đổi đối tượng'))).toMatchObject({ ok: true, audienceOk: true });
      await s.discardDraft(d);
    });
    mock.audienceLocked = true;
    await withSession(async (s) => {
      const d = await s.prepare(snap('Khóa đối tượng'), []);
      const pv = await s.previewCheck(d, expectation('Khóa đối tượng'));
      expect(pv.audienceOk).toBe(false);
      expect(pv.ok).toBe(false);
      await s.discardDraft(d);
    });
    expect(mock.posts).toHaveLength(0);
  });

  it('preview catches a caption that the editor altered', async () => {
    mock.mangleCaption = false; // the editor is fine, but the expectation differs
    await withSession(async (s) => {
      const d = await s.prepare(snap('Nội dung A'), []);
      const pv = await s.previewCheck(d, expectation('Nội dung B'));
      expect(pv.ok).toBe(false);
      expect(pv.problems).toContain('caption mismatch');
      await s.discardDraft(d);
    });
  });

  it('posts several photos as ONE post and verifies the photo count', async () => {
    await withSession(async (s) => {
      const d = await s.prepare(snap('Album 3 ảnh', 3), media(3));
      expect(await s.previewCheck(d, expectation('Album 3 ảnh', 3))).toMatchObject({ ok: true });
      await s.commit(d);
      expect(mock.posts).toHaveLength(1);
      expect(mock.posts[0].media).toBe(3);
      expect(await s.verify(hint('Album 3 ảnh', 3))).toMatchObject({ kind: 'VERIFIED' });
      // a post with a different photo count must not be accepted as ours
      expect((await s.verify(hint('Album 3 ảnh', 2))).kind).toBe('NOT_FOUND');
    });
  });

  it('counts more than 5 photos the way Facebook shows them (5 tiles, "+N" on the 5th)', async () => {
    const six = [1, 2, 3, 4, 5, 6].map(i => {
      const f = join(dir, `six${i}.png`);
      writeFileSync(f, Buffer.concat([PNG, Buffer.from([40 + i])]));
      return { position: i - 1, checksum: `six${i}`, mime: 'image/png', kind: 'image', location: f } as MediaFile;
    });
    await withSession(async (s) => {
      const d = await s.prepare(snap('Album 6 ảnh', 2), six);
      expect(await s.previewCheck(d, expectation('Album 6 ảnh', 6))).toMatchObject({ ok: true });
      await s.discardDraft(d);
    });
  });

  it('preview reports a wrong photo count', async () => {
    await withSession(async (s) => {
      const d = await s.prepare(snap('Chỉ 2 ảnh', 2), media(2));
      const pv = await s.previewCheck(d, expectation('Chỉ 2 ảnh', 3));
      expect(pv.ok).toBe(false);
      expect(pv.problems.join()).toContain('media count');
      await s.discardDraft(d);
    });
  });

  it('absence is conclusive only after scanning past the commit time with readable timestamps', async () => {
    await withSession(async (s) => {
      // empty timeline: cannot conclude
      expect(await s.verify(hint('Bài chưa đăng'))).toMatchObject({ kind: 'NOT_FOUND', conclusive: false });
      // an old, readable post proves we looked far enough back
      mock.addPost({ caption: 'Bài cũ', at: Date.now() - 3 * 3600_000 });
      expect(await s.verify(hint('Bài chưa đăng'))).toMatchObject({ kind: 'NOT_FOUND', conclusive: true });
      // an unreadable timestamp → back to inconclusive
      mock.addPost({ caption: 'Lạ', timeText: 'Thứ Hai' });
      expect(await s.verify(hint('Bài chưa đăng'))).toMatchObject({ kind: 'NOT_FOUND', conclusive: false });
    });
  });

  it('two identical recent posts are ambiguous, never "verified"', async () => {
    mock.addPost({ caption: 'Trùng lặp' });
    mock.addPost({ caption: 'Trùng lặp' });
    expect(await withSession((s) => s.verify(hint('Trùng lặp')))).toMatchObject({ kind: 'AMBIGUOUS', matches: 2 });
  });

  it('a composer that never closes after Post is reported as a possible side effect', async () => {
    mock.postMode = 'noclose';
    await withSession(async (s) => {
      const d = await s.prepare(snap('Không đóng'), []);
      const err = await s.commit(d).then(
        () => null,
        (e) => e,
      );
      expect(err).toBeInstanceOf(ConnectorError);
      expect((err as ConnectorError).sideEffectPossible).toBe(true);
    });
  }, 40_000);

  it('rejects named albums and Reel drafts without a video file', async () => {
    for (const ct of ['NAMED_ALBUM', 'REEL'] as ContentType[]) {
      await expect(withSession((s) => s.prepare(snap('x', 0, { contentType: ct }), []))).rejects.toMatchObject({ kind: 'UNSUPPORTED' });
    }
  });

  it('a missing composer is a safe pre-commit UI error', async () => {
    const broken = new FbWebPublishConnector({ ...opts, baseUrl: `${mock.baseUrl}/profile.php` });
    const s = await broken.openSession(target);
    try {
      await expect(s.prepare(snap('x'), [])).rejects.toMatchObject({ kind: 'UI_UNEXPECTED', sideEffectPossible: false });
    } finally {
      await s.close();
    }
  }, 40_000);
});

describe.skipIf(!BROWSER)('verify modes (caption = default, off)', () => {
  let mock: MockFb;
  let dir: string;
  const target = { id: 't1', code: 'B1', externalId: '100012345', audience: 'ONLY_ME', uiLocale: 'vi-VN', profileDir: '/profiles/B1' };
  const mk = (verifyMode: 'caption' | 'off', over: Partial<FbWebOptions> = {}) =>
    new FbWebPublishConnector({
      baseUrl: mock.baseUrl,
      profilesRoot: join(dir, 'profiles-' + verifyMode),
      headless: true,
      channel: BROWSER!.includes('msedge') ? 'msedge' : undefined,
      executablePath: BROWSER!.includes('msedge') ? undefined : BROWSER,
      enabledFormats: ['TEXT'],
      stepTimeoutMs: 6000,
      uploadTimeoutMs: 10_000,
      verifyMode,
      ...over,
    });
  const hint = (caption: string, mediaCount = 0) => ({ captionFingerprint: captionFingerprint(caption), caption, mediaCount, committedAt: new Date(), windowMs: 30 * 60_000 });
  const verifyWith = async (c: FbWebPublishConnector, h: VerifyHint) => {
    const s = await c.openSession(target);
    try {
      return await s.verify(h);
    } finally {
      await s.close();
    }
  };

  beforeAll(async () => {
    mock = new MockFb();
    await mock.start();
    dir = mkdtempSync(join(tmpdir(), 'fbmode-test-'));
  });
  afterAll(async () => {
    await mock.stop();
    rmSync(dir, { recursive: true, force: true });
  });
  beforeEach(() => {
    mock.posts = [];
  });

  it('keeps a caption match unresolved when Facebook does not expose a post link', async () => {
    mock.addPost({ caption: 'Bài mới vừa đăng', hiddenTime: true }); // timestamp link href="#", empty
    expect(await verifyWith(mk('caption'), hint('Bài mới vừa đăng', 3))).toMatchObject({
      kind: 'NOT_FOUND', conclusive: false, evidence: { missingPermalink: true },
    });
  });

  it('does not verify a matching caption on a post older than the commit window', async () => {
    mock.addPost({ caption: 'Bài cũ có cùng caption', at: Date.now() - 4 * 3600_000 });
    expect(await verifyWith(mk('caption'), hint('Bài cũ có cùng caption'))).toMatchObject({
      kind: 'NOT_FOUND', conclusive: false, evidence: { outsideWindow: true },
    });
  });

  it('caption mode flags two copies of the same caption as a possible duplicate', async () => {
    mock.addPost({ caption: 'Bị đăng hai lần' });
    mock.addPost({ caption: 'Bị đăng hai lần' });
    expect(await verifyWith(mk('caption'), hint('Bị đăng hai lần'))).toMatchObject({ kind: 'AMBIGUOUS', matches: 2 });
  });

  it('caption mode does not find a caption that is not on the page', async () => {
    mock.addPost({ caption: 'Bài khác' });
    expect((await verifyWith(mk('caption'), hint('Không có bài này'))).kind).toBe('NOT_FOUND');
  });

  it('does not confirm a short caption that only occurs inside a different post', async () => {
    mock.addPost({ caption: 'Nội dung khác có chứa Cần tuyển người ở giữa bài' });
    expect((await verifyWith(mk('caption'), hint('Cần tuyển người'))).kind).toBe('NOT_FOUND');
  });

  it('uses the post permalink instead of the profile URL when the timeline exposes one', async () => {
    mock.addPost({ caption: 'Caption có đường dẫn riêng' });
    const result = await verifyWith(mk('caption'), hint('Caption có đường dẫn riêng'));
    expect(result).toMatchObject({ kind: 'VERIFIED', permalink: expect.stringMatching(/(?:\/posts\/|permalink\.php)/) });
  });

  it('hovers a timestamp whose link only appears on pointer-over to record the post permalink', async () => {
    mock.addPost({ caption: 'Bài cũ nằm bên dưới', at: Date.now() - 4 * 3600_000 });
    const post = mock.addPost({ caption: 'Bài mới có link ẩn', lazyHref: true });
    const result = await verifyWith(mk('caption'), hint('Bài mới có link ẩn'));
    expect(result).toMatchObject({ kind: 'VERIFIED', permalink: expect.stringContaining(`/posts/${post.id}`) });
  });

  it('keeps a post unresolved when only its neighbor has a permalink', async () => {
    mock.addPost({ caption: 'Bài cũ có đường dẫn', at: Date.now() - 4 * 3600_000 });
    mock.addPost({ caption: 'Bài mới chưa lộ đường dẫn', hiddenTime: true });
    const result = await verifyWith(mk('caption'), hint('Bài mới chưa lộ đường dẫn'));
    expect(result).toMatchObject({ kind: 'NOT_FOUND', conclusive: false, evidence: { missingPermalink: true } });
  });

  it('verifies a new video post through its player link when the timestamp never gets a link', async () => {
    mock.addPost({ caption: 'Video cũ bên dưới', video: true, videoHref: '/reel/111', at: Date.now() - 4 * 3600_000 });
    mock.addPost({ caption: 'Video mới đăng', video: true, hiddenTime: true, videoHref: '/reel/222' });
    expect(await verifyWith(mk('caption'), hint('Video mới đăng', 1))).toMatchObject({
      kind: 'VERIFIED', permalink: expect.stringMatching(/\/reel\/222$/), externalPostId: '222',
    });
  });

  it('uses a Reel notification when Facebook publishes a standard video as a Reel without a timeline link', async () => {
    const post = mock.addPost({ caption: 'ABC', reel: true, video: true, hiddenTime: true });
    expect(await verifyWith(mk('caption'), { ...hint('ABC', 1), contentType: 'VIDEO' })).toMatchObject({
      kind: 'VERIFIED', externalPostId: post.id, evidence: { method: 'reel_notification' },
    });
  });

  it('opens the permalink to confirm a long photo caption rendered with inline emoji', async () => {
    const opening = 'Hội sách cuối tuần ❤️ ' + 'Những câu chuyện đáng nhớ của bạn đọc ở Huế. '.repeat(4);
    const post = mock.addPost({ caption: opening + 'Đăng ký tại quầy.', media: 11, previewFixture: true, lazyHref: true,
      timelineCaptionHtml: opening.trimEnd().replace('❤️', '<img alt="❤️">') + '… <button>Xem thêm</button>' });
    const connector = mk('caption');
    expect(await verifyWith(connector, { ...hint(post.caption, 11), contentType: 'MULTI_PHOTO' })).toMatchObject({
      kind: 'VERIFIED', externalPostId: post.id,
    });
    expect(await verifyWith(connector, { ...hint(opening + 'Nhận sách tại thư viện.', 11), contentType: 'MULTI_PHOTO' })).toMatchObject({
      kind: 'NOT_FOUND', conclusive: false, evidence: { permalinkCaptionUnconfirmed: true },
    });
  });

  it('expands a photo caption cut at 100 characters before verifying its permalink', async () => {
    const opening = 'Mời mọi người cùng xem lại những khoảnh khắc đáng nhớ của buổi gặp mặt. '.repeat(4);
    const caption = opening + 'Xem ảnh ở cuối bài.';
    const post = mock.addPost({ caption, media: 16, previewFixture: true, lazyHref: true,
      timelineCaptionHtml: `<span>${caption.slice(0, 100)}…</span>
        <button onclick="this.previousElementSibling.hidden=true;this.nextElementSibling.hidden=false;this.hidden=true">Xem thêm</button>
        <span hidden>${caption} <button>Ẩn bớt</button></span>` });
    const connector = mk('caption');
    expect(await verifyWith(connector, { ...hint(caption, 16), contentType: 'MULTI_PHOTO' })).toMatchObject({
      kind: 'VERIFIED', externalPostId: post.id,
    });
    expect(await verifyWith(connector, { ...hint(opening + 'Xem album của người khác.', 16), contentType: 'MULTI_PHOTO' })).toMatchObject({
      kind: 'NOT_FOUND', conclusive: false,
    });
  });

  it('reports a new video post that Facebook is still processing, even without a timestamp link', async () => {
    mock.addPost({ caption: 'Clip khai trương', video: true, hiddenTime: true, processing: true });
    expect(await verifyWith(mk('caption'), hint('Clip khai trương', 1))).toMatchObject({ kind: 'PROCESSING' });
  });

  it('does not mistake words in the caption for a Facebook processing notice', async () => {
    mock.addPost({ caption: 'Video đang hot: đơn hàng đang xử lý', video: true, hiddenTime: true, videoHref: '/reel/333' });
    expect(await verifyWith(mk('caption'), hint('Video đang hot: đơn hàng đang xử lý', 1))).toMatchObject({ kind: 'VERIFIED', externalPostId: '333' });
  });

  it('stops waiting for video processing as soon as the new post shows without a processing notice', async () => {
    mock.addPost({ caption: 'Video xử lý xong', video: true, hiddenTime: true });
    const c = mk('caption', { uploadTimeoutMs: 60_000 });
    const s = await c.openSession(target);
    try {
      (s as unknown as { lastCaption: string }).lastCaption = 'Video xử lý xong';
      const started = Date.now();
      await s.waitProcessing!({}, async () => undefined);
      expect(Date.now() - started).toBeLessThan(20_000);
    } finally {
      await s.close();
    }
  }, 90_000);

  it('off mode does not look at the page and records that nothing was checked', async () => {
    const r = await verifyWith(mk('off'), hint('Không kiểm tra'));
    expect(r).toMatchObject({ kind: 'NOT_FOUND', conclusive: false, evidence: { mode: 'off', checked: false } });
  });
});

describe.skipIf(!BROWSER)('capability runner (against the mock Facebook UI)', () => {
  let mock: MockFb;
  let dir: string;
  let connector: FbWebPublishConnector;
  const target = { id: 't1', code: 'B1', externalId: '100012345', audience: 'ONLY_ME', uiLocale: 'vi-VN', profileDir: '/profiles/B1' };

  beforeAll(async () => {
    mock = new MockFb();
    await mock.start();
    dir = mkdtempSync(join(tmpdir(), 'fbcap-test-'));
    connector = new FbWebPublishConnector({
      baseUrl: mock.baseUrl,
      profilesRoot: join(dir, 'profiles'),
      headless: true,
      channel: BROWSER!.includes('msedge') ? 'msedge' : undefined,
      executablePath: BROWSER!.includes('msedge') ? undefined : BROWSER,
      enabledFormats: ['TEXT', 'SINGLE_PHOTO', 'MULTI_PHOTO'],
      stepTimeoutMs: 6000,
      uploadTimeoutMs: 10_000,
    });
  });
  afterAll(async () => {
    await mock.stop();
    rmSync(dir, { recursive: true, force: true });
  });
  beforeEach(() => {
    Object.assign(mock, { session: 'OK', userId: '100012345', postMode: 'normal', posts: [] });
  });

  const run = (over: Record<string, unknown> = {}) =>
    runCapability({ connector, target, formats: ['TEXT', 'MULTI_PHOTO'], casesPerFormat: 2, minCases: 2, pauseMs: 0, workDir: join(dir, 'work'), verifyTimeoutMs: 1500, verifyEveryMs: 200, ...over });

  it('certifies a format only with enough cases and a passing rate', async () => {
    const r = await run();
    expect(r.map((x) => [x.format, x.cases, x.failures, x.passed])).toEqual([['TEXT', 2, 0, true], ['MULTI_PHOTO', 2, 0, true]]);
    expect(mock.posts).toHaveLength(4);
    expect(mock.posts.filter((p) => p.media === 3)).toHaveLength(2);
    // with the real minimum (20) two cases can never certify
    mock.posts = [];
    const strict = await run({ minCases: 20, formats: ['TEXT'] });
    expect(strict[0]).toMatchObject({ cases: 2, failures: 0, passed: false });
  });

  it('refuses to run against an account whose audience is not "Chỉ mình tôi"', async () => {
    await expect(run({ target: { ...target, audience: 'PUBLIC' } })).rejects.toThrow(/ONLY_ME/);
    expect(mock.posts).toHaveLength(0);
  });

  it('stops the whole run at a checkpoint, a wrong identity, or an unclear result', async () => {
    mock.session = 'CHECKPOINT';
    let r = await run();
    expect(r[0].aborted).toMatch(/CHECKPOINT/);
    expect(r[1].aborted).toBeDefined();
    expect(mock.posts).toHaveLength(0);

    mock.session = 'OK';
    mock.userId = '777';
    r = await run();
    expect(r[0].aborted).toMatch(/identity|đang đăng nhập/);
    expect(mock.posts).toHaveLength(0);

    mock.userId = '100012345';
    mock.postMode = 'drop'; // UI says posted, nothing appears → must stop, not keep posting
    r = await run({ casesPerFormat: 5 });
    expect(r[0].aborted).toMatch(/chưa rõ|không thấy/);
    expect(r[0].cases).toBe(1);
  }, 60_000);

  it('VIDEO needs a real file', async () => {
    const r = await run({ formats: ['VIDEO'] });
    expect(r[0]).toMatchObject({ passed: false, cases: 0 });
    expect(r[0].aborted).toMatch(/--video/);
  });
});
