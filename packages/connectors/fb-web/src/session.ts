/// <reference lib="dom" />
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { BrowserContext, Locator, Page } from 'playwright-core';
import {
  ConnectorError,
  type CommitSignal,
  type DraftHandle,
  type MediaFile,
  type PreviewExpectation,
  type PublishSession,
  type VerifyHint,
  type VerifyResult,
} from '@seedingsys/connectors-core';
import { COMMENT_POST_IMAGE_BYTES, COMMENT_POST_IMAGE_MIME, COMMENT_POST_IMAGES,
  type CommentPostImage, type HotPostQuery, type PublishSnapshot } from '@seedingsys/contracts';
import { facebookPostId, facebookScriptPost } from '@seedingsys/domain';
import { confirmedCommentPostIds, confirmedThreadComments } from './comments';
import { readPostCaption, readPostImageSources } from './comment-post';
import { typeComposerText } from './composer';
import type { FbWebOptions } from './config';
import { AUDIENCE_LABEL, audienceName, CHECKPOINT_TEXT, PROCESSING_TEXT, URLS, sel } from './selectors';
import { scanFriends, type FriendProfile } from './friends';
import { postToGroup } from './group-post';
import { findPublishedGroupPost } from './group-post-receipt';
import { findPublicGroups } from './group-search';
import { findHotPosts } from './hot-posts';
import { parseViTime } from './vi-time';
import { readArtworkHeader, readOwnedPhoto, uploadProfilePhoto } from './profile-artwork';
import { prepareProfileBio, readProfileIntro } from './profile-details';

const norm = (s: string) => s.normalize('NFC').replace(/\s+/g, ' ').trim().toLowerCase();
const normalizedComment = (text: string) => text.normalize('NFC').replace(/\s+/g, ' ').trim();
const composerComment = (text: string) => text.normalize('NFC').replace(/\r\n?/g, '\n').replace(/\u00a0/g, ' ').trim();
const storyCard = 'article,[role="article"],[data-pagelet^="FeedUnit"],[data-post]';
const postMessage = '[data-ad-preview="message"],[data-ad-comet-preview="message"],[data-ad-rendering-role="story_message"],[data-testid="post_message"]';
const expandCaptionAttr = 'data-sb-expand-caption';
const commentCard = 'article,[role="article"],[data-comment-id],[data-commentid],[aria-label^="Bình luận dưới "],[aria-label^="Phản hồi bình luận "],[aria-label^="Comment by "],[aria-label^="Reply by "]';
const commentAncestor = 'xpath=ancestor::*[self::article or @role="article" or @data-comment-id or @data-commentid or starts-with(@aria-label, "Bình luận dưới ") or starts-with(@aria-label, "Phản hồi bình luận ") or starts-with(@aria-label, "Comment by ") or starts-with(@aria-label, "Reply by ")][1]';

// Facebook may render an emoji as <img alt="…"> inside a caption. innerText omits it.
const TIMELINE_CAPTION = String.raw`(expected, selector) => {
  const clean = text => (text || '').normalize('NFC').replace(/\s+/g, ' ').trim().toLowerCase();
  const compact = text => clean(text).replace(/\s+/g, '');
  const emoji = /[\p{Extended_Pictographic}\p{Regional_Indicator}]/u;
  const hasEmoji = emoji.test(expected);
  const compactExpected = compact(expected);
  const collapsedPrefix = shown => {
    const visible = clean(shown);
    return /(?:…|[.]{3}|xem thêm|see more)$/.test(visible)
      ? visible.replace(/ *(?:…|[.]{3})? *(?:xem thêm|see more)?$/, '').trimEnd() : null;
  };
  const matches = (shown, want, key) => {
    if (key(shown) === want) return true;
    const visible = collapsedPrefix(shown);
    if (expected.length <= 160 || !visible) return false;
    const prefix = key(visible);
    return prefix.length >= key(expected.slice(0, 160)).length && want.startsWith(prefix);
  };
  const recoveredEmoji = el => {
    if (!hasEmoji || !el.matches(selector) || !el.querySelector('img[alt]')) return null;
    const copy = el.cloneNode(true);
    let recovered = false;
    for (const image of copy.querySelectorAll('img[alt]')) {
      if (!emoji.test(image.alt)) continue;
      image.replaceWith(image.alt);
      recovered = true;
    }
    return recovered ? copy.textContent : null;
  };
  const withoutCollapseButton = (el, text) => {
    const cleanText = clean(text);
    const button = Array.from(el.querySelectorAll('button,[role="button"]'))
      .find(b => /^(?:ẩn bớt|thu gọn|hiển thị ít hơn|see less|show less)$/i.test(clean(b.innerText)));
    const label = button && clean(button.innerText);
    return label && cleanText.endsWith(label) ? cleanText.slice(0, -label.length).trimEnd() : text;
  };
  const match = el => {
    if (matches(el.innerText, expected, clean)) return 'text';
    if (!el.matches(selector)) return null;
    if (matches(withoutCollapseButton(el, el.innerText), expected, clean)) return 'text';
    // An exact permalink read confirms matches reconstructed from detached text nodes.
    const recovered = recoveredEmoji(el);
    return recovered && matches(withoutCollapseButton(el, recovered), compactExpected, compact) ? 'emoji' : null;
  };
  const isShortPrefix = (shown, want, key) => {
    const prefix = key(collapsedPrefix(shown));
    return prefix.length >= 32 && prefix.length < want.length && want.startsWith(prefix);
  };
  const canExpand = el => isShortPrefix(el.innerText, expected, clean) || isShortPrefix(recoveredEmoji(el), compactExpected, compact);
  return { clean, compact, hasEmoji, match, canExpand };
}`;

function commentKey(value: string | null) {
  if (!value || /^\d+$/.test(value)) return value;
  return /^comment:\d+_(\d+)$/.exec(Buffer.from(value, 'base64url').toString('utf8'))?.[1] ?? value;
}

/** base64 "comment:<post>_<comment>" → its two ids; null for any other form. */
function encodedComment(value: string | null) {
  if (!value || /^\d+$/.test(value)) return null;
  const match = /^comment:([A-Za-z0-9]+)_([A-Za-z0-9]+)$/.exec(Buffer.from(value, 'base64url').toString('utf8'));
  return match ? { post: match[1], comment: match[2] } : null;
}

function profileIdentity(url: URL) {
  const path = url.pathname.replace(/\/$/, '');
  if (path === '/profile.php') return url.searchParams.get('id');
  return path.match(/^\/people\/[^/]+\/(\d+)$/)?.[1] ?? path.match(/^\/([\w.]+)$/)?.[1];
}
/** Facebook truncates long captions on the timeline ("Xem thêm"): compare a prefix. */
interface LinkInfo {
  href: string;
  text: string;
  label: string | null;
}
interface Hit {
  time: LinkInfo;
  imgs: number;
  videos: number;
  text: string;
}
interface ScanResult {
  dated: LinkInfo[];
  hits: Hit[];
  /** Copies of the caption visible outside the composer (independent of finding a timestamp). */
  occ: number;
  emojiMatch: boolean;
  /** Text of the post card around each copy (filled even when the timestamp link is not usable yet). */
  cards: string[];
}

/**
 * One Playwright persistent-context session for one target account.
 *
 * Safety rules baked in here:
 *  - prepare()/previewCheck() never press "Đăng". Only commit() does.
 *  - Checkpoints / login walls are only reported (CHECKPOINT / LOGGED_OUT); nothing tries to
 *    pass them. No stealth, fingerprint spoofing, or timing tricks.
 *  - Anything unexpected before commit → UI_UNEXPECTED (safe to retry or hand to a person).
 *  - "Not found" on the timeline is only `conclusive` when we provably scanned past the commit
 *    time with every timestamp readable; otherwise it stays inconclusive (→ reconcile/operator).
 */
export class FbWebSession implements PublishSession {
  private page!: Page;
  private shotN = 0;
  private verifyDumped = false;
  private lastCaption: string | null = null;
  private checkedIdentity: string | null = null;

  constructor(
    private readonly ctx: BrowserContext,
    private readonly opts: FbWebOptions,
    private readonly who: string,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async init() {
    this.page = this.ctx.pages()[0] ?? (await this.ctx.newPage());
    this.page.setDefaultTimeout(this.opts.stepTimeoutMs);
    this.page.setDefaultNavigationTimeout(this.opts.stepTimeoutMs * 2);
    return this;
  }

  // ───────────── helpers ─────────────
  private async shot(tag: string): Promise<string | undefined> {
    if (!this.opts.screenshotDir) return undefined;
    try {
      await mkdir(this.opts.screenshotDir, { recursive: true });
      const base = join(this.opts.screenshotDir, `${this.who}-${Date.now()}-${++this.shotN}-${tag}`);
      await this.page.screenshot({ path: `${base}.png`, fullPage: false });
      await this.dumpUi(`${base}.ui.json`);
      return `${base}.png`;
    } catch {
      return undefined;
    }
  }

  /**
   * Number of media attached in the open composer. Counts only large <img>/<video> (≥ 60×60 px),
   * so toolbar icons ("Ảnh/video", emoji…) and the 40px avatar are ignored; a video counts once;
   * a "+N" overflow tile (Facebook shows at most 5 thumbnails) adds N.
   * Passed as a string on purpose: the transpiler must not inject helpers into the page context.
   */
  private async countMedia(_dlg: Locator): Promise<number> {
    const n = await this.page
      .evaluate(
        `(() => {
          const dialogs = Array.from(document.querySelectorAll('[role=dialog]')).filter((d) => /Tạo bài viết|Create post/i.test((d.innerText || '') + ' ' + (d.getAttribute('aria-label') || '')));
          const root = dialogs[0];
          if (!root) return 0;
          const big = (e) => { const r = e.getBoundingClientRect(); return r.width >= 60 && r.height >= 60; };
          const imgs = Array.from(root.querySelectorAll('img')).filter(big).length;
          const videos = Array.from(root.querySelectorAll('video')).filter(big).length;
          let plus = 0;
          for (const el of Array.from(root.querySelectorAll('div,span'))) {
            if (el.children.length === 0) { const m = (el.textContent || '').trim().match(/^\\+(\\d{1,3})$/); if (m) plus = Number(m[1]); }
          }
          // Real UI (2026-11): with more than 5 photos Facebook shows 5 tiles and puts "+N" over the 5th,
          // where N counts that 5th photo too (6 photos → "+2"). So total = the 4 plain tiles + N.
          return videos > 0 ? videos : plus > 0 ? imgs - 1 + plus : imgs;
        })()`,
      )
      .catch(() => 0);
    return Number(n) || 0;
  }

  /**
   * Write the interface's own labels (roles + accessible names of buttons, textboxes, radios,
   * links, file inputs) to a JSON file next to the screenshot, so selectors can be fixed from text
   * instead of pictures. Posts/articles are skipped; open dialogs are listed first.
   */
  private async dumpUi(file: string) {
    const data = await this.page.evaluate(`(() => {
      const visible = (e) => { const r = e.getBoundingClientRect(); const s = getComputedStyle(e); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
      const SEL = '[role=button],button,[role=textbox],[contenteditable=true],[role=radio],[role=checkbox],[role=menuitem],[role=tab],a[role=link],input[type=file],img,video';
      const describe = (e) => { const r = e.getBoundingClientRect(); return {
        tag: e.tagName.toLowerCase(), role: e.getAttribute('role'), label: e.getAttribute('aria-label'),
        text: (e.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 60), type: e.getAttribute('type'), accept: e.getAttribute('accept'),
        disabled: e.getAttribute('aria-disabled'), w: Math.round(r.width), h: Math.round(r.height) }; };
      const list = (root) => Array.from(root.querySelectorAll(SEL))
        .filter((e) => (e.tagName === 'INPUT' || visible(e)) && !e.closest('[role=article]')).slice(0, 120).map(describe);
      const dialogs = Array.from(document.querySelectorAll('[role=dialog]')).filter(visible).map((d) => ({
        label: d.getAttribute('aria-label'), heading: (d.querySelector('h1,h2,h3,[role=heading]') || {}).innerText || null, items: list(d) }));
      return { url: location.pathname, title: document.title, dialogs, page: dialogs.length ? [] : list(document) };
    })()`);
    await writeFile(file, JSON.stringify(data, null, 2), 'utf8');
  }

  /** Run a UI step; Playwright timeouts/misses become UI_UNEXPECTED with a screenshot. */
  private async step<T>(name: string, fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (e) {
      if (e instanceof ConnectorError) throw e;
      const shot = await this.shot(name);
      const firstLine = (e as Error).message.split('\n')[0];
      throw new ConnectorError('UI_UNEXPECTED', `${name}: ${firstLine}`, false, { step: name, url: this.page.url(), screenshot: shot });
    }
  }

  private async go(path: string) {
    await this.page.goto(`${this.opts.baseUrl}${path}`, { waitUntil: 'domcontentloaded' });
    await this.page.waitForLoadState('load').catch(() => undefined);
  }

  private async classify(): Promise<'OK' | 'LOGGED_OUT' | 'CHECKPOINT'> {
    const url = this.page.url();
    if (URLS.checkpoint.test(url)) return 'CHECKPOINT';
    if (URLS.login.test(url)) return 'LOGGED_OUT';
    if ((await sel.loginForm(this.page).count()) > 0) return 'LOGGED_OUT';
    const body = (await this.page.locator('body').innerText({ timeout: 3000 }).catch(() => '')) ?? '';
    if (CHECKPOINT_TEXT.test(body.slice(0, 4000))) return 'CHECKPOINT';
    return 'OK';
  }

  // ───────────── session & identity ─────────────
  async scanFriends(source: string, limit: number, progress: (rows: FriendProfile[]) => Promise<void>) {
    return scanFriends(this.page, this.opts.baseUrl, source, limit, async () => {
      if (await this.classify() !== 'OK') throw new Error('Phiên Facebook cần đăng nhập hoặc xác minh lại.');
    }, progress);
  }

  async sessionState() {
    await this.step('open-home', () => this.go('/'));
    return this.classify();
  }

  /**
   * `/me` redirects to the logged-in profile: /profile.php?id=<numeric> or /<vanity>.
   * `expectedExternalId` may be the numeric id or the vanity name; we accept either form.
   */
  async checkIdentity(expectedExternalId: string) {
    this.checkedIdentity = null;
    await this.step('open-me', () => this.go('/me'));
    const state = await this.classify();
    if (state !== 'OK') return { ok: false, observed: state.toLowerCase() };
    const url = new URL(this.page.url());
    const observed = profileIdentity(url) ?? '';
    const expected = expectedExternalId.trim().toLowerCase();
    const ok = url.origin === new URL(this.opts.baseUrl).origin && observed !== '' && observed.toLowerCase() === expected;
    if (ok) this.checkedIdentity = observed.toLowerCase();
    return { ok, observed };
  }

  private async requireFacebookSession() {
    const state = await this.classify();
    if (state !== 'OK') throw new ConnectorError(state === 'CHECKPOINT' ? 'CHECKPOINT' : 'SESSION_LOGGED_OUT',
      'Phiên Facebook cần đăng nhập hoặc xác minh lại.');
  }

  async findPublicGroups(keyword: string) {
    if (!this.checkedIdentity) throw new ConnectorError('WRONG_IDENTITY', 'Cần xác minh hồ sơ Facebook trước khi tìm group.');
    return findPublicGroups(this.page, this.opts.baseUrl, keyword, () => this.requireFacebookSession());
  }

  async findHotPosts(query: HotPostQuery, now: Date) {
    if (!this.checkedIdentity) throw new ConnectorError('WRONG_IDENTITY', 'Cần xác minh hồ sơ Facebook trước khi tìm bài.');
    return findHotPosts(this.page, this.opts.baseUrl, query, now, () => this.requireFacebookSession());
  }

  async postToGroup({ group, text, images }: Parameters<NonNullable<PublishSession['postToGroup']>>[0], beforeSubmit: () => Promise<void>) {
    const identity = this.checkedIdentity;
    if (!identity) throw new ConnectorError('WRONG_IDENTITY', 'Cần xác minh hồ sơ Facebook trước khi đăng vào group.');
    return postToGroup(this.page, this.opts.baseUrl, group, text, identity, () => this.requireFacebookSession(), beforeSubmit, images ?? []);
  }

  async findPublishedGroupPost({ group, text, from, to, exclude }: Parameters<NonNullable<PublishSession['findPublishedGroupPost']>>[0]) {
    const identity = this.checkedIdentity;
    if (!identity) throw new ConnectorError('WRONG_IDENTITY', 'Cần xác minh hồ sơ Facebook trước khi kiểm tra bài đã đăng.');
    return findPublishedGroupPost(this.page, this.opts.baseUrl, group, text, identity, { from, to }, () => this.requireFacebookSession(),
      undefined, new Set(exclude ?? []));
  }

  async replaceProfilePhoto({ kind, externalId, file, beforeSave }: Parameters<NonNullable<PublishSession['replaceProfilePhoto']>>[0]) {
    const { ok } = await this.checkIdentity(externalId);
    const identity = this.checkedIdentity;
    if (!ok || !identity) throw new ConnectorError('WRONG_IDENTITY', 'Không xác nhận được đúng tài khoản Facebook đích.');
    const before = await readArtworkHeader(this.page, identity, false);
    if (!before) throw new ConnectorError('UI_UNEXPECTED', 'Không xác nhận được ảnh hiện tại của hồ sơ đích.');
    const save = await this.step('prepare-profile-photo', () => uploadProfilePhoto(this.page, kind, file));
    const location = new URL(this.page.url());
    if (location.origin !== new URL(this.opts.baseUrl).origin || profileIdentity(location)?.toLowerCase() !== identity
      || await this.classify() !== 'OK') {
      throw new ConnectorError('WRONG_IDENTITY', 'Trang hoặc phiên Facebook thay đổi trước khi lưu ảnh.');
    }
    await beforeSave(before[kind]);
    await save.click({ timeout: this.opts.stepTimeoutMs });

    const verify = await this.ctx.newPage();
    try {
      const deadline = Date.now() + 45_000;
      while (Date.now() < deadline) {
        const response = await verify.goto(new URL('/me', this.opts.baseUrl).href, {
          waitUntil: 'domcontentloaded', timeout: 10_000,
        }).catch(() => null);
        const current = new URL(verify.url());
        if (response?.ok() && current.origin === location.origin && profileIdentity(current)?.toLowerCase() === identity) {
          const after = await readArtworkHeader(verify, identity, false);
          const id = after?.[kind];
          if (after?.owner === before.owner && id && id !== before[kind]) {
            const photo = new URL('/photo/', this.opts.baseUrl);
            photo.searchParams.set('fbid', id);
            const loaded = await verify.goto(photo.href, { waitUntil: 'domcontentloaded', timeout: 10_000 }).catch(() => null);
            const url = new URL(verify.url());
            if (loaded?.ok() && url.origin === location.origin && facebookPostId(url) === id && await readOwnedPhoto(verify, id, before.owner)) {
              return { photoId: id };
            }
          }
        }
        await verify.waitForTimeout(1500);
      }
    } finally {
      await verify.close().catch(() => undefined);
    }
    throw new ConnectorError('UI_UNEXPECTED', 'Đã bấm lưu nhưng chưa xác minh được ảnh mới trên Facebook.');
  }

  async replaceProfileBio({ externalId, bio, beforeSave }: Parameters<NonNullable<PublishSession['replaceProfileBio']>>[0]) {
    if (!(await this.checkIdentity(externalId)).ok) throw new ConnectorError('WRONG_IDENTITY', 'Không xác nhận được hồ sơ Facebook B.');
    const location = this.page.url();
    const normalize = (value?: string) => value?.normalize('NFC').replace(/\r\n?/g, '\n').trim();
    if (normalize((await readProfileIntro(this.page)).bio) === normalize(bio)) return;
    const save = await prepareProfileBio(this.page, bio);
    if (this.page.url() !== location || await this.classify() !== 'OK') {
      throw new ConnectorError('WRONG_IDENTITY', 'Trang hoặc phiên Facebook đã thay đổi trước khi lưu.');
    }
    await beforeSave();
    await save.click({ timeout: Math.min(12_000, this.opts.stepTimeoutMs) });
    const verified = await this.ctx.newPage();
    try {
      const deadline = Date.now() + 30_000;
      do {
        const response = await verified.goto(new URL('/me', this.opts.baseUrl).href,
          { waitUntil: 'domcontentloaded', timeout: 7000 }).catch(() => null);
        const observed = new URL(verified.url());
        if (response?.ok() && observed.origin === new URL(location).origin && profileIdentity(observed)?.toLowerCase() === this.checkedIdentity
          && normalize((await readProfileIntro(verified)).bio) === normalize(bio)) return;
        await verified.waitForTimeout(1000);
      } while (Date.now() < deadline);
    } finally {
      await verified.close().catch(() => undefined);
    }
    throw new ConnectorError('UI_UNEXPECTED', 'Đã bấm lưu nhưng chưa đọc lại được đúng tiểu sử trên Facebook.');
  }

  async resolveCommentPost(share: URL) {
    if (!this.checkedIdentity) throw new ConnectorError('WRONG_IDENTITY', 'Cần xác nhận phiên Facebook trước khi mở liên kết.');
    const given = facebookScriptPost(share.href);
    if (!given || given.id) throw new ConnectorError('PERMANENT', 'Liên kết chia sẻ bài Facebook không hợp lệ.');
    await this.go(given.url.pathname);
    const observed = new URL(this.page.url());
    const post = observed.origin === new URL(this.opts.baseUrl).origin && facebookScriptPost(new URL(observed.pathname + observed.search, given.url.origin).href);
    if (!post || !post.id || await this.classify() !== 'OK') {
      throw new ConnectorError('UI_UNEXPECTED', 'Liên kết chưa mở ra đúng bài Facebook. Hãy dùng liên kết trực tiếp của bài.');
    }
    return post.url;
  }

  async readCommentPost(link: URL) {
    if (!this.checkedIdentity) throw new ConnectorError('WRONG_IDENTITY', 'Cần xác nhận phiên Facebook trước khi lấy bài viết.');
    let post = facebookScriptPost(link.href);
    if (post && !post.id) post = facebookScriptPost((await this.resolveCommentPost(post.url)).href);
    if (!post?.id) throw new ConnectorError('PERMANENT', 'Không xác định được liên kết bài viết.');
    const response = await this.page.goto(new URL(post.url.pathname + post.url.search, this.opts.baseUrl).href,
      { waitUntil: 'domcontentloaded', timeout: Math.min(25_000, this.opts.stepTimeoutMs) });
    const observed = new URL(this.page.url());
    if (!response?.ok() || observed.origin !== new URL(this.opts.baseUrl).origin ||
      facebookPostId(observed) !== post.id || await this.classify() !== 'OK') {
      throw new ConnectorError('UI_UNEXPECTED', 'Không mở được đúng bài. Kiểm tra quyền xem của tài khoản B đã chọn.');
    }
    const content = await readPostCaption(this.page, post.id, Math.min(12_000, this.opts.stepTimeoutMs));
    if (!content || this.page.url() !== observed.href || await this.classify() !== 'OK') {
      throw new ConnectorError('UI_UNEXPECTED', 'Chưa lấy được nội dung đúng bài. Hãy kiểm tra liên kết hoặc thử bằng tài khoản B khác.');
    }
    const images = await this.readPostImages(COMMENT_POST_IMAGES);
    return { url: post.url.href, caption: content.caption, author: content.author?.slice(0, 250) || null,
      images, capturedAt: this.now().toISOString() };
  }

  /**
   * Ảnh của bài được tải bằng chính phiên Facebook đang mở (có cookie, đúng referer), rồi đổi sang
   * base64 để gửi kèm caption cho LLM. Ảnh nào quá nặng, sai kiểu hoặc tải lỗi thì bỏ qua.
   */
  private async readPostImages(limit: number): Promise<Array<{ mime: CommentPostImage['mime']; data: string }>> {
    const sources = await readPostImageSources(this.page, limit);
    const allowed: readonly string[] = COMMENT_POST_IMAGE_MIME;
    const images: Array<{ mime: CommentPostImage['mime']; data: string }> = [];
    for (const src of sources) {
      const response = await this.ctx.request.get(src, { timeout: 15_000, failOnStatusCode: false }).catch(() => null);
      if (!response?.ok()) continue;
      const mime = (response.headers()['content-type'] ?? '').split(';')[0].trim().toLowerCase();
      if (!allowed.includes(mime)) continue;
      const body = await response.body().catch(() => null);
      if (!body?.byteLength || body.byteLength > COMMENT_POST_IMAGE_BYTES) continue;
      images.push({ mime: mime as CommentPostImage['mime'], data: body.toString('base64') });
    }
    return images;
  }

  async postComment({ post, parentId, text }: { post: URL; parentId?: string; text: string }, beforeSubmit: () => Promise<void>) {
    const postId = facebookPostId(post);
    if (!postId || (parentId && !/^[A-Za-z0-9_:-]{1,150}$/.test(parentId))) throw new ConnectorError('PERMANENT', 'Liên kết bài hoặc bình luận cha không hợp lệ.');
    if (!this.checkedIdentity) throw new ConnectorError('WRONG_IDENTITY', 'Cần xác nhận tài khoản Facebook trước khi gửi bình luận.');
    const page = this.page;
    await this.go(post.pathname + post.search);
    const current = new URL(page.url());
    if (current.origin !== new URL(this.opts.baseUrl).origin || facebookPostId(current) !== postId || await this.classify() !== 'OK') {
      throw new ConnectorError('UI_UNEXPECTED', 'Không mở được đúng bài đích bằng hồ sơ đã chọn.');
    }
    const postIds = new Set(await confirmedCommentPostIds(page, postId));
    const rootId = commentKey(post.searchParams.get('comment_id'));
    const parentKey = commentKey(parentId ?? null);
    const belongsToPost = (url: URL) => url.origin === current.origin && postIds.has(facebookPostId(url) ?? '');
    const isPhoto = /^\/photo(?:\.php)?\/?$/.test(post.pathname) && /^\d+$/.test(postId);
    const photos = (tab: Page) => tab.locator('a[href*="/photo"][href*="fbid="]:visible').evaluateAll(nodes => nodes.flatMap(node => {
        const link = new URL((node as HTMLAnchorElement).href);
        const id = link.searchParams.get('fbid');
        return link.origin === location.origin && /^\/photo(?:\.php)?\/?$/.test(link.pathname) && id && /^\d+$/.test(id)
          ? [{ id, group: link.searchParams.get('set') }] : [];
    }));
    const photoIds = (items: Awaited<ReturnType<typeof photos>>, group?: string) =>
      [...new Set(items.filter(image => !group || image.group === 'pcb.' + group).map(image => image.id))];
    const albumImages = post.pathname === '/permalink.php' && /^\d+$/.test(post.searchParams.get('id') ?? '') ? await photos(page) : [];
    const albumPhotos = photoIds(albumImages);
    const sameAlbum = (expected: string[], observed: string[]) => expected.length >= 2 &&
      expected.length === observed.length && expected.every(id => observed.includes(id));
    // Comment links on a photo point at the photo's story, by numeric or pfbid id, under the post owner's id
    // (not the commenter's). The story is only accepted after it is opened and shows the same photo(s).
    const possiblePhotoStory = (url: URL) => (isPhoto || albumPhotos.length >= 2) && url.origin === current.origin && url.pathname === '/permalink.php' &&
      /^\d+$/.test(url.searchParams.get('id') ?? '') && /^(?:\d+|pfbid[A-Za-z0-9]+)$/.test(url.searchParams.get('story_fbid') ?? '');
    const confirmReceiptPost = async (url: URL) => {
      if (belongsToPost(url)) return true;
      if (!possiblePhotoStory(url)) return false;
      const storyId = facebookPostId(url)!;
      const story = new URL('/permalink.php', current.origin);
      story.searchParams.set('story_fbid', storyId);
      story.searchParams.set('id', url.searchParams.get('id')!);
      const tab = await page.context().newPage();
      try {
        const response = await tab.goto(story.href, { waitUntil: 'domcontentloaded', timeout: Math.min(8000, this.opts.stepTimeoutMs) });
        const opened = new URL(tab.url());
        if (!response?.ok() || opened.origin !== current.origin || facebookPostId(opened) !== storyId) return false;
        // A pfbid story opens as a dialog over the feed; its photo link renders a few seconds later.
        const readyAt = Date.now() + Math.min(8000, this.opts.stepTimeoutMs);
        let attached = false;
        do {
          const observed = await photos(tab);
          attached = isPhoto ? photoIds(observed).includes(postId) : sameAlbum(albumPhotos, photoIds(observed)) ||
            [postId, storyId].some(group => sameAlbum(photoIds(albumImages, group), photoIds(observed, group)));
          if (!attached) await tab.waitForTimeout(250);
        } while (!attached && Date.now() < readyAt);
        if (attached) postIds.add(storyId);
        return attached;
      } catch {
        return false;
      } finally {
        await tab.close();
      }
    };
    const links = page.locator('a[href*="comment_id="]:visible');
    const rootBox = page.getByRole('textbox', {
      name: /viết bình luận|write (a )?comment|bình luận dưới tên|^hãy gửi bình luận đầu tiên của bạn/i,
    }).filter({ visible: true });
    const commentBox = rootBox.or(page.getByRole('textbox', {
      name: /viết (?:phản hồi|câu trả lời)|write (?:a )?reply|^(?:trả lời|reply to)(?:\s|$)/i,
    }).filter({ visible: true }));
    const photoRail = page.locator('aside,[role="complementary"]').filter({ visible: true, has: commentBox });
    const commentAnchor = (href: string) => `a[href=${JSON.stringify(href)}]:visible:not([aria-hidden="true"],[aria-hidden="true"] *,[inert] *)`;
    let photoThreadId: string | undefined;
    let parentHrefs: string[] = [];
    const replyCardLabel = /^(?:phản hồi bình luận|reply by)\b/iu;
    // The photo rail can render comment links on profile.php. Their encoded ids name the photo's story.
    const photoProfileComment = async (href: string, url: URL) => {
      if (!isPhoto || url.origin !== current.origin || url.pathname !== '/profile.php' ||
        !/^\d+$/.test(url.searchParams.get('id') ?? '')) return;
      const root = encodedComment(url.searchParams.get('comment_id'));
      const reply = encodedComment(url.searchParams.get('reply_comment_id'));
      const threadId = reply?.post ?? root?.post;
      if (!threadId || (root && reply && root.post !== reply.post) || await photoRail.count() !== 1) return;
      const card = photoRail.locator(commentAnchor(href)).locator(commentAncestor);
      if (await card.count() === 1) return { threadId, card };
    };
    const boundPhotoComment = async (href: string, url: URL) => {
      const candidate = await photoProfileComment(href, url);
      return candidate && (candidate.threadId === photoThreadId || postIds.has(candidate.threadId)) ? candidate : undefined;
    };
    const isPhotoRailReply = (card: Locator) => card.evaluate((item, { selector, parentLinks, parentKey, label }) => {
      if (!item.getClientRects().length) return false;
      const parentAttribute = item.getAttribute('data-parent-comment-id');
      if (parentAttribute) return parentAttribute === parentKey;
      if (!label.test(item.getAttribute('aria-label') ?? '')) return false;
      const ownsParent = (el: Element) => el.matches(selector) && !!el.getClientRects().length &&
        Array.from(el.querySelectorAll('a[href]')).some(a => a.closest(selector) === el && parentLinks.includes(a.getAttribute('href')!));
      // Photo comments put the reply list after its parent card inside a dedicated wrapper.
      // Stop at a different comment card or branch so an equal body elsewhere cannot be a receipt.
      for (let node: Element | null = item; node && !node.matches('aside,[role="complementary"]'); node = node.parentElement) {
        if (node !== item && node.matches(selector)) return ownsParent(node);
        const previous = node.previousElementSibling;
        if (previous?.matches(selector)) return ownsParent(previous);
        if (previous && Array.from(previous.querySelectorAll(selector)).some(card =>
          !label.test(card.getAttribute('aria-label') ?? ''))) return false;
      }
      return false;
    }, { selector: commentCard, parentLinks: parentHrefs, parentKey, label: replyCardLabel });
    /**
     * Comment cards also carry a link whose comment_id is base64 "comment:<post>_<comment>". It names the numeric
     * post id, which does not rotate the way pfbid ids do. When a card's pfbid link and its encoded link name the
     * same comment and the encoded post is this post, that pfbid is another id of this post.
     */
    const learnAliases = async () => {
      const cards = await page.locator(commentCard).evaluateAll((nodes, selector) => nodes.map(card =>
        Array.from(card.querySelectorAll('a[href*="comment_id="]')).filter(a => a.closest(selector) === card)
          .map(a => a.getAttribute('href')!)), commentCard);
      for (const hrefs of cards) {
        const urls = hrefs.flatMap(href => { try { return [new URL(href, current)]; } catch { return []; } });
        const owners = new Map<string, string>();
        for (const url of urls) {
          const pair = encodedComment(url.searchParams.get('comment_id'));
          if (pair) owners.set(pair.comment, pair.post);
        }
        for (const url of urls) {
          const story = facebookPostId(url);
          if (!story || url.origin !== current.origin || postIds.has(story)) continue;
          const ids = [commentKey(url.searchParams.get('reply_comment_id')), commentKey(url.searchParams.get('comment_id'))];
          if (ids.some(id => id && postIds.has(owners.get(id) ?? ''))) postIds.add(story);
        }
      }
    };
    const permalinkFor = (root: string, reply?: string | null) => {
      const permalink = new URL(post.href);
      permalink.searchParams.delete('comment_id');
      permalink.searchParams.delete('reply_comment_id');
      permalink.searchParams.set('comment_id', root);
      if (reply) permalink.searchParams.set('reply_comment_id', reply);
      return permalink.href;
    };
    const findReceipts = async (baseline = false) => {
      await learnAliases();
      const found: Array<{ externalId: string; permalink: string; href: string }> = [];
      for (const href of await links.evaluateAll(nodes => nodes.map(el => el.getAttribute('href')!))) {
        const url = new URL(href, current);
        let root = commentKey(url.searchParams.get('comment_id'));
        let reply = commentKey(url.searchParams.get('reply_comment_id'));
        const railComment = baseline && !parentId ? await photoProfileComment(href, url) : await boundPhotoComment(href, url);
        if (parentId && railComment && root && !reply && root !== rootId && root !== parentKey && await isPhotoRailReply(railComment.card)) {
          reply = root;
          root = rootId;
        }
        if (!parentId && railComment && await railComment.card.evaluate((card, { selector, label }) =>
          label.test(card.getAttribute('aria-label') ?? '') || card.hasAttribute('data-parent-comment-id') ||
          !!card.parentElement?.closest(selector), { selector: commentCard, label: replyCardLabel })) continue;
        const externalId = parentId ? (root === rootId ? reply : null) : (reply ? null : root);
        if (!externalId || externalId === parentKey || !/^[A-Za-z0-9_:-]{1,150}$/.test(externalId)) continue;
        if (!belongsToPost(url) && !possiblePhotoStory(url) && !railComment) continue;
        // Store the link on the destination post's own URL so later checks compare like with like.
        found.push({ externalId, permalink: permalinkFor(root!, reply), href });
      }
      return found;
    };
    let editor = rootBox;
    if (parentId) {
      let parent: Locator | undefined;
      const parentDeadline = Date.now() + Math.min(9000, this.opts.stepTimeoutMs);
      do {
        await learnAliases();
        const hrefs = new Set(await links.evaluateAll(nodes => nodes.map(el => el.getAttribute('href')!)));
        const rootThreads = new Set<string>();
        if (isPhoto && rootId && rootId !== parentKey) {
          for (const href of hrefs) {
            const url = new URL(href, current);
            if (commentKey(url.searchParams.get('comment_id')) !== rootId || url.searchParams.has('reply_comment_id')) continue;
            const photoComment = await photoProfileComment(href, url);
            if (photoComment) rootThreads.add(photoComment.threadId);
          }
        }
        parentHrefs = [];
        const threads = new Set<string>();
        for (const href of hrefs) {
          const url = new URL(href, current);
          const linkRoot = commentKey(url.searchParams.get('comment_id'));
          const linkReply = commentKey(url.searchParams.get('reply_comment_id'));
          const regular = linkRoot === rootId && (linkReply ?? rootId) === parentKey;
          const compact = !linkReply && linkRoot === parentKey && rootThreads.size === 1;
          if (!regular && !compact) continue;
          let card = page.locator(commentAnchor(href)).locator(commentAncestor);
          if (!regular || !await confirmReceiptPost(url)) {
            const photoComment = await photoProfileComment(href, url);
            if (!photoComment || (!regular && (!rootThreads.has(photoComment.threadId) ||
              !await photoComment.card.evaluate((item, label) => label.test(item.getAttribute('aria-label') ?? ''), replyCardLabel)))) continue;
            threads.add(photoComment.threadId);
            card = photoComment.card;
          }
          parent = parent ? parent.or(card) : card;
          parentHrefs.push(href);
        }
        if (parent && threads.size <= 1 && await parent.count() === 1) {
          photoThreadId = threads.values().next().value;
          break;
        }
        parent = undefined;
        await page.waitForTimeout(300);
      } while (Date.now() < parentDeadline);
      if (!parent) throw new ConnectorError('UI_UNEXPECTED', 'Không tìm thấy đúng bình luận cha.');
      // Replies can render inside the parent's card, each with its own Reply button: take the parent's.
      const replies = parent.getByRole('button', { name: /^(Phản hồi|Trả lời|Reply)$/i }).filter({ visible: true });
      const owned = await replies.evaluateAll((buttons, { selector, hrefs }) => buttons.map(button => {
        const card = button.closest(selector);
        return !!card && Array.from(card.querySelectorAll('a[href]')).some(a => a.closest(selector) === card && hrefs.includes(a.getAttribute('href')!));
      }), { selector: commentCard, hrefs: parentHrefs });
      const own = owned.indexOf(true);
      if (own < 0 || owned.lastIndexOf(true) !== own) throw new ConnectorError('UI_UNEXPECTED', 'Không tìm thấy nút phản hồi của bình luận cha.');
      await replies.nth(own).click();
      editor = commentBox.and(page.locator(':focus'));
    } else if (!await rootBox.first().waitFor({ state: 'visible', timeout: 10_000 }).then(() => true, () => false)) {
      // The comment box renders a moment after the page; only then fall back to the "Bình luận" button.
      // Reels label it with the count ("Bình luận, 1 bình luận") and also render the next reel's
      // button further down the page: the first one belongs to the reel that is open.
      await page.getByRole('button', { name: /^(?:Bình luận|Comment)(?:, [\d.,]+[KkMTr]* (?:bình luận|comments?))?$/i }).filter({ visible: true }).click();
      await rootBox.waitFor({ state: 'visible', timeout: 10_000 });
    }
    if (isPhoto) for (const id of await confirmedCommentPostIds(page, postId)) postIds.add(id);
    const existing = new Set((await findReceipts(true)).map(c => c.externalId));
    for (const comment of await confirmedThreadComments(page, postId, [...postIds])) existing.add(comment.externalId);
    if (parentId || text.includes('\n')) {
      // Enter sends the comment: write line by line with Shift+Enter, as the post composer does.
      // Select-all + Delete also clears the "@Tên" mention Facebook pre-fills in a reply box.
      if (parentId) await editor.waitFor({ state: 'visible', timeout: Math.min(8000, this.opts.stepTimeoutMs) });
      else await editor.click();
      await page.keyboard.press('ControlOrMeta+A');
      await page.keyboard.press('Delete');
      const lines = text.replace(/\r\n?/g, '\n').split('\n');
      for (const [i, line] of lines.entries()) {
        if (line) await page.keyboard.insertText(line);
        if (i < lines.length - 1) await page.keyboard.press('Shift+Enter');
      }
    } else {
      await editor.fill(text);
    }
    const focused = await editor.and(page.locator(':focus')).elementHandle();
    const written = await focused.evaluate(el => el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement ? el.value : (el as HTMLElement).innerText);
    const expectedText = normalizedComment(text);
    if (composerComment(written) !== composerComment(text)) throw new ConnectorError('UI_UNEXPECTED', 'Nội dung bình luận xem trước không khớp.');
    const submitDeadline = Date.now() + 15_000;
    await beforeSubmit();
    const submitTime = submitDeadline - Date.now();
    if (submitTime <= 0) throw new ConnectorError('TRANSIENT', 'Lượt gửi bình luận đã hết hiệu lực.');
    const submittedAt = Date.now();
    await focused.press('Enter', { timeout: submitTime });
    const photoStory = isPhoto || albumPhotos.length >= 2;
    // A photo receipt may need its story opened in another tab (up to 8 s) before it counts.
    const deadline = Date.now() + this.opts.stepTimeoutMs + (photoStory ? 8000 : 5000);
    const readbackAt = Date.now() + Math.min(photoStory ? 3500 : 5000, this.opts.stepTimeoutMs / 2);
    const groupPost = /^\/groups\/[\w.-]+\/(?:posts|permalink)\//.test(post.pathname);
    const isCommentAuthor = (href: string) => {
      if (!URL.canParse(href, current)) return false;
      const url = new URL(href, current);
      if (url.origin !== current.origin) return false;
      // In a group, Facebook links the author to their member page.
      const memberId = groupPost ? /^\/groups\/[\w.-]+\/user\/(\d+)\/?$/.exec(url.pathname)?.[1] : undefined;
      return (memberId ?? profileIdentity(url))?.toLowerCase() === this.checkedIdentity;
    };
    let refreshed = false;
    while (Date.now() < deadline) {
      const matches = new Map<string, { externalId: string; permalink: string }>();
      const visibleReceipts = refreshed && !photoStory ? [] : await findReceipts();
      for (const candidate of visibleReceipts.filter(c => !existing.has(c.externalId))) {
        const url = new URL(candidate.href, current);
        const verifiedPhotoComment = await boundPhotoComment(candidate.href, url);
        const receipt = verifiedPhotoComment?.card ?? page.locator(commentAnchor(candidate.href)).locator(commentAncestor);
        if (await receipt.count() !== 1) continue;
        const expand = receipt.getByText(/^(?:Xem thêm|See more)$/i).filter({ visible: true });
        if (await expand.count() === 1) await expand.first().click({ timeout: 1000 }).catch(() => undefined);
        const details = await receipt.evaluate((card, selector) => {
          const bodies = Array.from(card.querySelectorAll<HTMLElement>('[data-comment-text],[data-ad-preview="message"],[dir="auto"]'))
            .filter(el => el.closest(selector) === card && el.getClientRects().length && !el.closest('a,button,[role="button"],h2,h3,h4,[role="heading"]'));
          const explicit = bodies.filter(el => el.matches('[data-comment-text],[data-ad-preview="message"]'));
          const prose = bodies.filter(el => el.hasAttribute('lang'));
          const messages = explicit.length ? explicit : prose.length ? prose : bodies;
          const text = messages.filter(el => !messages.some(other => other !== el && other.contains(el))).map(el => el.innerText.trim()).join('\n');
          const namedAuthor = '[data-comment-author] a,a[data-comment-author],h2 a,h3 a,h4 a,[role="heading"] a';
          const firstBody = messages[0];
          const authors = Array.from(card.querySelectorAll<HTMLAnchorElement>(`${namedAuthor},a[role="link"]`))
            .filter(el => el.closest(selector) === card && el.getClientRects().length && (el.matches(namedAuthor) ||
              (el.innerText.trim() && firstBody && (el.compareDocumentPosition(firstBody) & Node.DOCUMENT_POSITION_FOLLOWING))))
            .map(el => el.href);
          return { text, authors };
        }, commentCard);
        if (normalizedComment(details.text) !== expectedText || !details.authors.some(isCommentAuthor)) continue;
        if (verifiedPhotoComment || await confirmReceiptPost(url)) {
          matches.set(candidate.externalId, { externalId: candidate.externalId, permalink: candidate.permalink });
        }
      }
      if (refreshed && !matches.size) {
        // Read the exact thread after reload. An older matching comment can appear only after reload,
        // so require its server timestamp as well as the original author, body and parent.
        for (const comment of await confirmedThreadComments(page, postId, [...postIds])) {
          const { externalId, authorProfileUrl, authorExternalId, date, parentExternalId } = comment;
          const createdAt = Date.parse(date ?? '');
          if (!/^\d+$/.test(externalId) || externalId === parentKey || existing.has(externalId) ||
            !(createdAt >= Math.floor(submittedAt / 1000) * 1000 && createdAt <= Date.now() + 5000) ||
            (commentKey(parentExternalId ?? null) ?? undefined) !== (parentKey ?? undefined) ||
            normalizedComment(comment.text) !== expectedText ||
            (authorExternalId !== this.checkedIdentity && !(authorProfileUrl && isCommentAuthor(authorProfileUrl)))) continue;
          matches.set(externalId, { externalId, permalink: parentKey ? permalinkFor(rootId!, externalId) : permalinkFor(externalId) });
        }
      }
      if (matches.size > 1) return null;
      if (matches.size === 1) return matches.values().next().value ?? null;
      if (!refreshed && Date.now() >= readbackAt && deadline - Date.now() > 2000) {
        refreshed = true;
        // A comment may appear on the server before Facebook renders a permanent link in the composer.
        const response = await page.reload({ waitUntil: 'domcontentloaded', timeout: deadline - Date.now() }).catch(() => null);
        const opened = new URL(page.url());
        if (!response?.ok() || opened.origin !== current.origin || facebookPostId(opened) !== postId) return null;
        if (isPhoto) for (const id of await confirmedCommentPostIds(page, postId)) postIds.add(id);
      }
      await page.waitForTimeout(500);
    }
    return null;
  }

  // ───────────── draft (no side effect) ─────────────
  async prepare(snapshot: PublishSnapshot, media: MediaFile[]): Promise<DraftHandle> {
    if (snapshot.contentType === 'NAMED_ALBUM' || snapshot.contentType === 'UNSUPPORTED') {
      throw new ConnectorError('UNSUPPORTED', `fb-web has no flow for ${snapshot.contentType}`);
    }
    const reel = snapshot.contentType === 'REEL';
    const isVideo = reel || snapshot.contentType === 'VIDEO';
    if (isVideo && (media.length !== 1 || media[0].kind !== 'video')) throw new ConnectorError('UNSUPPORTED', 'video post needs exactly one video file');

    await this.step('open-home', () => this.go('/'));
    const state = await this.classify();
    if (state !== 'OK') throw new ConnectorError(state === 'CHECKPOINT' ? 'CHECKPOINT' : 'SESSION_LOGGED_OUT', `session is ${state}`);
    if (reel) return this.prepareReel(snapshot, media[0]);

    const dlg = sel.dialog(this.page);
    await this.step('open-composer', async () => {
      await sel.composerOpen(this.page).click();
      await dlg.waitFor({ state: 'visible' });
    });

    this.lastCaption = snapshot.caption;
    await this.step('type-caption', () => typeComposerText(this.page, sel.textbox(dlg), snapshot.caption));

    if (media.length) {
      await this.step('attach-media', async () => {
        const input = sel.fileInput(dlg);
        if ((await input.count()) === 0) await sel.addMedia(dlg).click();
        // One call, in manifest order: this is what guarantees photo order.
        await sel.fileInput(dlg).setInputFiles(media.map((m) => m.location));
        const want = media.length;
        const deadline = Date.now() + (isVideo ? this.opts.uploadTimeoutMs : this.opts.stepTimeoutMs * 3);
        while (Date.now() < deadline) {
          if ((await this.countMedia(dlg)) >= want) return;
          await this.page.waitForTimeout(300);
        }
        // Do not guess: previewCheck will report the real count.
      });
    }

    await this.step('set-audience', () => this.ensureAudience(dlg, snapshot.audience));
    return { id: `fbweb-${Date.now()}` };
  }

  private async prepareReel(snapshot: PublishSnapshot, file: MediaFile): Promise<DraftHandle> {
    const root = sel.reelComposer(this.page);
    await this.step('open-reel-composer', async () => {
      const home = sel.reelOpen(this.page);
      if (await home.isVisible()) {
        await home.click();
      } else {
        const navigationMenu = sel.createMenu(this.page);
        const menu = await navigationMenu.count() ? navigationMenu : sel.genericCreateMenu(this.page);
        await menu.click();
        await sel.menuReel(this.page).click();
      }
      await root.waitFor({ state: 'visible' });
    });
    await this.step('upload-reel-video', async () => {
      await sel.fileInput(root).setInputFiles(file.location);
      const caption = sel.reelCaption(root);
      if (!await caption.isVisible()) {
        await sel.reelNext(root).click({ timeout: this.opts.uploadTimeoutMs });
        const edit = sel.reelEditHeading(this.page);
        await caption.or(edit).first().waitFor({ state: 'visible' });
        if (await edit.isVisible()) await sel.reelNext(root).click({ timeout: this.opts.uploadTimeoutMs });
      }
      await caption.fill(snapshot.caption);
    });
    await this.step('set-reel-audience', () => this.ensureAudience(root, snapshot.audience, true));
    this.lastCaption = snapshot.caption;
    return { id: `fbweb-reel-${Date.now()}`, reel: true };
  }

  /** Text of the audience chip (aria-label + visible text). Short timeouts: a missing chip must not stall 20s. */
  private audienceButton(dlg: Locator, reel: boolean) {
    return reel ? sel.reelAudienceButton(dlg).or(sel.audienceButton(dlg)).first() : sel.audienceButton(dlg);
  }

  private async audienceText(dlg: Locator, reel = false): Promise<string> {
    const b = this.audienceButton(dlg, reel);
    const label = (await b.getAttribute('aria-label', { timeout: 1500 }).catch(() => null)) ?? '';
    const text = (await b.innerText({ timeout: 1500 }).catch(() => '')) ?? '';
    return `${label} ${text}`.trim();
  }

  /** Poll until the chip shows the wanted audience (Facebook re-renders it a moment after a change). */
  private async waitAudience(dlg: Locator, want: RegExp, ms: number, reel = false): Promise<string> {
    const deadline = Date.now() + ms;
    for (;;) {
      const t = await this.audienceText(dlg, reel);
      if (want.test(norm(t)) || Date.now() > deadline) return t;
      await this.page.waitForTimeout(300);
    }
  }

  /** Switch the composer audience if needed. Never widens silently: previewCheck re-verifies. */
  private async ensureAudience(dlg: Locator, audience: string, reel = false) {
    const want = audienceName(audience);
    if (!want) throw new ConnectorError('AUDIENCE_MISMATCH', `unknown audience ${audience}`);
    if (want.test(norm(await this.audienceText(dlg, reel)))) return;
    await this.audienceButton(dlg, reel).click();
    const radio = sel.audienceOption(this.page, want);
    const choice = reel ? radio.or(sel.reelAudienceChoice(this.page, audience)).first() : radio;
    await choice.click();
    await sel.audienceDone(this.page).click();
    await this.waitAudience(dlg, want, 6000, reel); // previewCheck decides whether it took effect
  }

  async previewCheck(draft: DraftHandle, exp: PreviewExpectation) {
    const reel = draft.reel === true;
    const dlg = reel ? sel.reelComposer(this.page) : sel.dialog(this.page);
    const problems: string[] = [];
    const want = audienceName(exp.audience);
    const got = await this.step('read-preview', async () => ({
      text: reel ? await sel.reelCaption(dlg).evaluate(el => el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement ? el.value : (el as HTMLElement).innerText) : await sel.textbox(dlg).innerText(),
      thumbs: reel ? await this.countReelPreview(dlg) : await this.countMedia(dlg),
      audience: want ? await this.waitAudience(dlg, want, 4000, reel) : await this.audienceText(dlg, reel),
      postEnabled: await (reel ? sel.reelPublish(dlg) : sel.postButton(dlg)).isEnabled(),
    }));
    if (norm(got.text) !== norm(exp.caption)) problems.push('caption mismatch');
    if (got.thumbs !== exp.mediaCount) problems.push(`media count ${got.thumbs} ≠ ${exp.mediaCount}`);
    const audienceOk = !!want && want.test(norm(got.audience));
    if (!audienceOk) problems.push(`audience read: "${got.audience.slice(0, 120)}" (expected "${AUDIENCE_LABEL[exp.audience] ?? exp.audience}")`);
    if (!got.postEnabled) {
      // The Reel settings appear before Facebook finishes preparing the upload.
      // A trial click only waits for actionability and does not submit the draft.
      const ready = reel && problems.length === 0 &&
        await sel.reelPublish(dlg).click({ trial: true, timeout: Math.min(this.opts.uploadTimeoutMs, 75_000) })
          .then(() => true, () => false);
      if (!ready) problems.push('post button disabled');
    }
    const ok = problems.length === 0;
    if (!ok) await this.shot('preview-mismatch'); // screenshot + UI label dump for selector fixes
    return { ok, problems, audienceOk };
  }

  private async countReelPreview(root: Locator): Promise<number> {
    const videos = await root.locator('video:visible').count();
    if (videos) return videos;
    return await sel.reelPreviewPlayback(root).filter({ visible: true }).count() === 1 &&
      await root.locator('canvas:visible').count() === 1 ? 1 : 0;
  }

  // ───────────── THE side effect ─────────────
  async commit(draft: DraftHandle): Promise<CommitSignal> {
    const reel = draft.reel === true;
    const dlg = reel ? sel.reelComposer(this.page) : sel.dialog(this.page);
    try {
      await (reel ? sel.reelPublish(dlg) : sel.postButton(dlg)).click();
    } catch (e) {
      throw new ConnectorError('TRANSIENT', `post click failed: ${(e as Error).message.split('\n')[0]}`, true);
    }
    try {
      await dlg.waitFor({ state: 'hidden', timeout: this.opts.uploadTimeoutMs });
    } catch {
      throw new ConnectorError('TRANSIENT', 'composer did not close after Post', true, { screenshot: await this.shot('post-not-closed') });
    }
    const signal: CommitSignal = reel ? { raw: { reel: true } } : {};
    try {
      const link = reel ? this.page.getByRole('link', { name: /^(Xem thước phim|Watch reel|View reel)$/i }) : sel.toastPermalink(this.page);
      await link.waitFor({ state: 'visible', timeout: 4000 });
      const href = await link.getAttribute('href');
      if (href) signal.permalink = new URL(href, this.opts.baseUrl).toString();
    } catch {
      /* no toast: verify() will find the post on the timeline */
    }
    if (reel && !signal.permalink && this.reelId(this.page.url())) signal.permalink = this.page.url();
    return signal;
  }

  async waitProcessing(signal: CommitSignal, heartbeat: () => Promise<void>) {
    // Video: Facebook may keep processing after submit. Keep the lease alive while our post says so.
    if (this.lastCaption === null || (!this.lastCaption && signal.raw?.reel !== true)) return;
    const deadline = Date.now() + this.opts.uploadTimeoutMs;
    while (Date.now() < deadline) {
      await heartbeat();
      if (signal.raw?.reel === true) {
        if (!signal.permalink) return;
        const result = await this.verifyReel({ captionFingerprint: '', caption: this.lastCaption, mediaCount: 1, committedAt: this.now(), windowMs: 0, commitSignal: signal });
        if (result.kind !== 'PROCESSING') return;
        await this.page.waitForTimeout(15_000);
        continue;
      }
      // A new post's timestamp link has no usable href yet, so it yields copies but no hits: the caption
      // being on the profile without a "processing" notice is enough to move on to verify().
      const scan = await this.scanProfile(this.lastCaption, null, 6);
      if (scan.copies > 0 && !this.processingSeen(scan)) return;
      await this.page.waitForTimeout(15_000);
    }
  }

  /** First miss of a session: screenshot + what we read, so selectors can be fixed from the real UI. */
  private async dumpMiss(tag: string, data: unknown) {
    if (!this.opts.screenshotDir || this.verifyDumped) return;
    this.verifyDumped = true;
    const base = await this.shot(tag);
    if (base) {
      await writeFile(base.replace(/\.png$/, '.timeline.json'), JSON.stringify({ url: new URL(this.page.url()).pathname, ...(data as object) }, null, 2), 'utf8')
        .catch(() => undefined);
    }
  }

  /** Every link (href + short text) in the post card that shows this caption — diagnostics only. */
  private async postLinksNear(caption: string): Promise<Array<{ href: string; text: string }>> {
    const prefix = norm(caption).slice(0, 60);
    const script = `(() => {
      const WS = new RegExp('[' + String.fromCharCode(32, 9, 10, 13, 160) + ']+', 'g');
      const norm = (s) => (s || '').normalize('NFC').replace(WS, ' ').trim().toLowerCase();
      const PREFIX = ${JSON.stringify(prefix)};
      const el = Array.from(document.querySelectorAll('div,span,p')).reverse().find((e) => norm(e.innerText).startsWith(PREFIX) && !e.closest('[role=dialog],[contenteditable=true]'));
      if (!el) return [];
      let box = el.closest(${JSON.stringify(storyCard)});
      if (!box) { box = el; for (let i = 0; i < 12 && box.parentElement && box.parentElement !== document.body; i++) box = box.parentElement; }
      return Array.from(box.querySelectorAll('a')).slice(0, 60).map((a) => ({ href: (a.getAttribute('href') || '').slice(0, 200), text: (a.innerText || a.getAttribute('aria-label') || '').trim().slice(0, 60) }));
    })()`;
    return ((await this.page.evaluate(script).catch(() => null)) as Array<{ href: string; text: string }> | null) ?? [];
  }

  private processingSeen(scan: { hits: Hit[]; cards: string[] }) {
    return scan.hits.some((h) => PROCESSING_TEXT.test(h.text)) || scan.cards.some((c) => PROCESSING_TEXT.test(c));
  }

  async discardDraft(draft: DraftHandle) {
    try {
      const dlg = draft.reel ? sel.reelComposer(this.page) : sel.dialog(this.page);
      if (!(await dlg.isVisible())) return;
      await sel.closeDialog(dlg).click({ timeout: 3000 });
      const confirm = sel.discardConfirm(this.page);
      if (await confirm.isVisible({ timeout: 1500 }).catch(() => false)) await confirm.click({ timeout: 3000 });
    } catch {
      /* best effort: an abandoned draft is not a published post */
    }
  }

  // ───────────── verification ─────────────

  /**
   * One pass over what is currently rendered. Profile pages do not mark posts with role=article,
   * so posts are located by their CAPTION TEXT: from the deepest element containing the caption
   * we climb to the first ancestor that holds a short link to a post (the timestamp, e.g.
   * /permalink.php?story_fbid=…, /<user>/posts/…). Also returns every timestamp-like post link on the
   * page, used to prove we scrolled past the commit time. Page code is a string with no
   * backslashes (the transpiler and template literals would otherwise corrupt escapes).
   */
  private async scanOnce(want: string): Promise<ScanResult> {
    const script = `(() => {
      const WANT = ${JSON.stringify(want)};
      const message = ${JSON.stringify(postMessage)};
      const { clean: norm, compact, hasEmoji, match } = (${TIMELINE_CAPTION})(WANT, message);
      const isPost = (h) => !!h && (h.indexOf('permalink.php') >= 0 || h.indexOf('/posts/') >= 0 || h.indexOf('/reel/') >= 0 || h.indexOf('story_fbid') >= 0 || h.indexOf('pfbid') >= 0);
      const big = (e) => { const r = e.getBoundingClientRect(); return r.width >= 60 && r.height >= 60; };
      const short = (a) => { const t = (a.innerText || '').trim(); return t.length > 0 && t.length <= 25; };
      const info = (a) => ({ href: a.getAttribute('href') || '', text: (a.innerText || '').trim().slice(0, 40), label: a.getAttribute('aria-label') });
      const dated = Array.from(document.querySelectorAll('a')).filter((a) => isPost(a.getAttribute('href')) && short(a) && !a.closest('[role=dialog]')).map(info);
      const hits = [];
      const cards = [];
      let occ = 0;
      let emojiMatch = false;
      const PREFIX = WANT.slice(0, 160);
      const probe = compact(PREFIX).slice(0, 10);
      const story = ${JSON.stringify(storyCard)};
      if (WANT) {
        const candidates = norm(document.body.innerText).includes(PREFIX) ? 'div,span,p' : hasEmoji ? message : null;
        for (const el of candidates ? document.querySelectorAll(candidates) : []) {
          if (!compact(el.textContent).includes(probe) && !(hasEmoji && el.matches(message))) continue;
          const matched = match(el);
          if (!matched) continue;
          const ownMessage = el.closest(message);
          if (ownMessage && ownMessage !== el && !match(ownMessage)) continue;
          if (Array.from(el.children).some(match)) continue;
          if (el.closest('[role=dialog],nav,[role=navigation],[role=banner],[contenteditable=true]')) continue;
          if (el.closest('[data-commentid],[data-comment-id],[role=article][aria-label^="Bình luận"],[role=article][aria-label^="Phản hồi"],[role=article][aria-label^="Comment by"],[role=article][aria-label^="Reply by"]')) continue;
          occ++;
          if (matched === 'emoji') emojiMatch = true;
          const card = el.closest(story);
          // Text around this copy even when it has no usable timestamp link yet (new posts: href="?__cft__…"),
          // so "video is being processed" notices can still be seen.
          let around = card;
          if (!around) { around = el; for (let i = 0; i < 6 && around.parentElement && around.parentElement !== document.body; i++) around = around.parentElement; }
          // Without the caption itself: a caption may say "video đang…" and is not a Facebook notice.
          const withoutCaption = (node) => [WANT, norm(el.innerText)].reduce((t, c) => c ? t.split(c).join(' ') : t, norm(node.innerText));
          cards.push(withoutCaption(around).slice(0, 1500));
          let box = el;
          let timeA = null;
          for (let i = 0; i < 30 && box && box !== document.body; i++) {
            box = box.parentElement;
            if (!box || box === document.body || (card && !card.contains(box))) break;
            if (ownMessage && Array.from(box.querySelectorAll(message)).some(node => !ownMessage.contains(node) && !node.contains(ownMessage))) break;
            timeA = Array.from(box.querySelectorAll('a')).find((a) => isPost(a.getAttribute('href')) && short(a)
              && !a.closest(message) && !a.href.includes('comment_id=')) || null;
            if (timeA) break;
          }
          if (!timeA || !box) continue;
          hits.push({ time: info(timeA), imgs: Array.from(box.querySelectorAll('img')).filter(big).length, videos: Array.from(box.querySelectorAll('video')).filter(big).length, text: withoutCaption(box).slice(0, 300) });
        }
      }
      return { dated, hits, occ, cards, emojiMatch };
    })()`;
    const r = (await this.page.evaluate(script).catch(() => null)) as ScanResult | null;
    return r ?? { dated: [], hits: [], occ: 0, cards: [], emojiMatch: false };
  }

  /** Parse a post-link timestamp from its text, falling back to its aria-label. */
  private dateOf(l: LinkInfo) {
    return parseViTime(l.text, this.now()) ?? (l.label ? parseViTime(l.label, this.now()) : null);
  }

  /** Open a few likely captions to read their full text. A short prefix only identifies a button to expand. */
  private async expandTimelineCaptions(want: string, limit: number) {
    const count = await this.page.evaluate<number>(`(() => {
      const message = ${JSON.stringify(postMessage)};
      const attr = ${JSON.stringify(expandCaptionAttr)};
      const { clean, canExpand } = (${TIMELINE_CAPTION})(${JSON.stringify(want)}, message);
      document.querySelectorAll('[' + attr + ']').forEach(el => el.removeAttribute(attr));
      const buttons = new Set();
      for (const el of document.querySelectorAll(message)) {
        if (el.closest('[role=dialog],nav,[role=navigation],[contenteditable=true],[data-comment-id],[data-commentid]') ||
          !el.getClientRects().length || !canExpand(el)) continue;
        const button = Array.from(el.querySelectorAll('button,[role="button"]'))
          .find(b => /^(?:xem thêm|see more)$/.test(clean(b.innerText)) && b.getClientRects().length);
        if (button) buttons.add(button);
        if (buttons.size >= ${limit}) break;
      }
      [...buttons].forEach((button, i) => button.setAttribute(attr, String(i)));
      return buttons.size;
    })()`).catch(() => 0);
    for (let i = 0; i < count; i++) {
      const button = this.page.locator(`[${expandCaptionAttr}="${i}"]`);
      if (await button.click({ timeout: 1500 }).then(() => true, () => false)) {
        await button.waitFor({ state: 'hidden', timeout: 650 }).catch(() => undefined);
      }
    }
    return count;
  }

  /**
   * Open the profile and look for the post while scrolling down (Facebook renders posts lazily
   * and may unmount the ones scrolled past, so results are accumulated across scroll steps).
   */
  private async scanProfile(caption: string, olderThan: number | null, maxSteps = 10) {
    await this.step('open-timeline', () => this.go('/me'));
    const state = await this.classify();
    if (state !== 'OK') throw new ConnectorError(state === 'CHECKPOINT' ? 'CHECKPOINT' : 'SESSION_LOGGED_OUT', `session is ${state}`);
    const want = norm(caption);
    const hits = new Map<string, Hit>();
    const dated = new Map<string, LinkInfo>();
    const cards = new Set<string>();
    let steps = 0;
    let copies = 0;
    let emojiMatch = false;
    let expansions = 0;
    for (; steps < maxSteps; steps++) {
      let r = await this.scanOnce(want);
      if (!r.occ && want.length > 32 && expansions < 3) {
        const found = await this.expandTimelineCaptions(want, 3 - expansions);
        if (found) {
          expansions += found;
          r = await this.scanOnce(want);
        }
      }
      for (const h of r.hits) hits.set(h.time.href, h);
      for (const c of r.cards) cards.add(c);
      copies = Math.max(copies, r.occ);
      emojiMatch ||= r.emojiMatch;
      for (const d of r.dated) dated.set(d.href, d);
      const passedWindow = olderThan !== null && [...dated.values()].some((d) => {
        const w = this.dateOf(d);
        return !!w && w.at.getTime() + w.tolMs < olderThan;
      });
      if (passedWindow || (copies > 0 && steps >= 1)) break;
      await this.page.mouse.wheel(0, 700);
      await this.page.waitForTimeout(900);
    }
    return { hits: [...hits.values()], dated: [...dated.values()], steps, copies, cards: [...cards],
      needsCaptionReadback: emojiMatch || expansions > 0 };
  }

  /**
   * Facebook renders a new post's timestamp link as href="#" and only fills in the real URL when the
   * pointer reaches it. Starting from the rendered caption, climb to the nearest ancestor that holds
   * short links without a usable href, hover each and read the href it gets. Returns an absolute post
   * URL on the same origin, or null. Never clicks.
   */
  private async revealPermalink(caption: string): Promise<string | null> {
    const want = norm(caption);
    const found = (await this.page.evaluate(`(() => {
      const WANT = ${JSON.stringify(want)};
      const isPost = (h) => !!h && (h.indexOf('permalink.php') >= 0 || h.indexOf('/posts/') >= 0 || h.indexOf('/reel/') >= 0 || h.indexOf('story_fbid') >= 0 || h.indexOf('pfbid') >= 0);
      const message = ${JSON.stringify(postMessage)};
      const { match } = (${TIMELINE_CAPTION})(WANT, message);
      const story = ${JSON.stringify(storyCard)};
      document.querySelectorAll('[data-sb-probe]').forEach((a) => a.removeAttribute('data-sb-probe'));
      const els = Array.from(document.querySelectorAll('div,span,p')).filter((el) => {
        return match(el) && !Array.from(el.children).some(match)
          && !el.closest('[role=dialog],[contenteditable=true],[data-commentid],[data-comment-id]');
      });
      // Facebook may render the caption twice (collapsed + full); use the visible one.
      const shown = els.filter((el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; });
      if (!shown.length) return { marked: 0, pcb: null, photo: null, video: null };
      // Video posts: the player links to /reel/<id>, /<user>/videos/<id> or /watch/?v=<id>. Take the
      // nearest level (inside this post only) that links to exactly one video.
      const videoOf = (h) => {
        try {
          const u = new URL(h, location.href);
          if (u.origin !== location.origin) return null;
          const m = u.pathname.match(/[/](?:reel|videos)[/]([0-9]+)[/]?$/);
          if (m) return { id: m[1], href: u.origin + u.pathname };
          const v = u.searchParams.get('v') || '';
          return u.pathname.replace(/[/]$/, '') === '/watch' && /^[0-9]+$/.test(v) ? { id: v, href: u.origin + '/watch/?v=' + v } : null;
        } catch (e) { return null; }
      };
      let video = null;
      {
        let v = shown[0];
        const vCard = v.closest(story);
        const vMessage = v.closest(message);
        // Without a post container or message boundary we cannot tell where this post ends: do not guess.
        for (let i = 0; (vCard || vMessage) && i < 30 && v && v !== document.body; i++) {
          v = v.parentElement;
          if (!v || v === document.body || (vCard && !vCard.contains(v))) break;
          if (vMessage && Array.from(v.querySelectorAll(message)).some(node => !vMessage.contains(node) && !node.contains(vMessage))) break;
          const links = Array.from(v.querySelectorAll('a[href]')).filter((a) => !(a.getAttribute('href') || '').includes('comment_id=')).map((a) => videoOf(a.getAttribute('href'))).filter(Boolean);
          const ids = Array.from(new Set(links.map((l) => l.id)));
          if (ids.length === 1) video = links[0].href;
          if (ids.length) break; // nearest level only; two different videos = cannot tell
        }
      }
      const candidate = (a) => {
        const h = a.getAttribute('href');
        const t = (a.innerText || '').trim();
        // Real UI (2026-11): href="?__cft__[0]=…" (query only) and an obfuscated, long timestamp text.
        const pending = !h || h === '#' || h.charAt(0) === '?';
        return (pending || (isPost(h) && t.length > 0)) && t.length <= 200 && !a.closest(message) && !(h || '').includes('comment_id=');
      };
      let box = shown[0];
      const card = box.closest(story);
      const ownMessage = box.closest(message);
      for (let i = 0; i < 30 && box && box !== document.body; i++) {
        box = box.parentElement;
        if (!box || box === document.body || (card && !card.contains(box))) break;
        if (ownMessage && Array.from(box.querySelectorAll(message)).some(node => !ownMessage.contains(node) && !node.contains(ownMessage))) break;
        const found = Array.from(box.querySelectorAll('a')).filter(candidate).slice(0, 6);
        if (found.length) {
          found.forEach((a, n) => a.setAttribute('data-sb-probe', String(n)));
          // Photos of a multi-photo post link to /photo/?fbid=…&set=pcb.<post id>.
          const pcb = Array.from(box.querySelectorAll('a[href*="set=pcb."]')).map((a) => (a.getAttribute('href').split('set=pcb.')[1] || '').split('&')[0]).filter((v) => /^[0-9]+$/.test(v));
          const photos = Array.from(new Set(Array.from(box.querySelectorAll('a[href*="/photo"]')).map((a) => { try { return new URL(a.getAttribute('href'), location.href).searchParams.get('fbid'); } catch (e) { return null; } }).filter((v) => v && /^[0-9]+$/.test(v))));
          return { marked: found.length, pcb: pcb.length && pcb.every((v) => v === pcb[0]) ? pcb[0] : null, photo: photos.length === 1 ? photos[0] : null, video };
        }
      }
      return { marked: 0, pcb: null, photo: null, video };
    })()`).catch(() => null)) as { marked: number; pcb: string | null; photo: string | null; video: string | null } | null;
    const marked = found?.marked ?? 0;
    const origin = new URL(this.page.url()).origin;
    for (let i = 0; i < marked; i++) {
      const a = this.page.locator(`[data-sb-probe="${i}"]`);
      await a.scrollIntoViewIfNeeded({ timeout: 2000 }).catch(() => undefined);
      await a.hover({ timeout: 2000 }).catch(() => undefined);
      await this.page.waitForTimeout(500);
      const href = await a.getAttribute('href', { timeout: 1000 }).catch(() => null);
      if (!href || href === '#' || href.includes('comment_id=')) continue;
      const url = new URL(href, this.page.url());
      if (url.origin === origin && facebookPostId(url)) return url.href;
    }
    const owner = new URL(this.page.url()).searchParams.get('id');
    if (found?.pcb && owner) return `${origin}/permalink.php?story_fbid=${found.pcb}&id=${owner}`;
    // Single-photo post: the photo page carries the same comment thread as the post.
    if (found?.photo && !found.pcb) return `${origin}/photo/?fbid=${found.photo}`;
    // Video post: the player link of this post (its timestamp link may never get a usable href).
    if (found?.video && !found.pcb && !found.photo) return found.video;
    return null;
  }

  /** Find the direct link of an already-published post on the own profile (read-only). */
  async findPermalink(caption: string): Promise<string | null> {
    const scan = await this.scanProfile(caption, null, 12);
    if (scan.copies === 0 || scan.hits.length > 1) return null;
    const url = this.postPermalink(scan.hits.length ? scan.hits[0].time.href : await this.revealPermalink(caption) ?? undefined);
    return url && (!scan.needsCaptionReadback || await this.matchesPermalinkCaption(url, caption)) ? url.href : null;
  }

  private postPermalink(value?: string): URL | null {
    if (!value || !URL.canParse(value, this.opts.baseUrl)) return null;
    const url = new URL(value, this.opts.baseUrl);
    if (url.origin !== new URL(this.opts.baseUrl).origin || !facebookPostId(url)) return null;
    // Drop tracking (__cft__, __tn__, …): keep only what identifies the post.
    for (const key of [...url.searchParams.keys()]) if (!['id', 'story_fbid', 'fbid', 'v', 'set'].includes(key)) url.searchParams.delete(key);
    url.hash = '';
    return url;
  }

  private async matchesPermalinkCaption(permalink: URL, caption: string) {
    const id = facebookPostId(permalink);
    if (!id) return false;
    const tab = await this.ctx.newPage();
    try {
      const response = await tab.goto(permalink.href, { waitUntil: 'domcontentloaded', timeout: 8000 });
      const current = new URL(tab.url());
      if (!response?.ok() || current.origin !== permalink.origin || facebookPostId(current) !== id) return false;
      const content = await readPostCaption(tab, id, 4500);
      return !!content && norm(content.caption) === norm(caption);
    } catch {
      return false;
    } finally {
      await tab.close().catch(() => undefined);
    }
  }

  async verify(hint: VerifyHint): Promise<VerifyResult> {
    const mode = this.opts.verifyMode ?? 'caption';
    if (mode === 'off') {
      return { kind: 'NOT_FOUND', conclusive: false, evidence: { mode, checked: false } };
    }
    if (hint.contentType === 'REEL') return this.verifyReel(hint);
    if (!hint.caption) throw new ConnectorError('PERMANENT', 'fb-web verify needs the caption text');
    const from = hint.committedAt.getTime() - hint.windowMs;
    const to = hint.committedAt.getTime() + hint.windowMs;
    const scan = await this.scanProfile(hint.caption, from);

    if (mode === 'caption' && scan.copies > 0) {
      // The caption is on the profile (outside the composer). Facebook hides new posts' timestamp links,
      // so time and photo count are not required here. Two copies at once = possible duplicate.
      const evidence = { mode, copies: scan.copies, steps: scan.steps };
      // Text-only: a second copy is a real duplicate. Posts with photos/video can show their caption more than once
      // (post + media viewer), so one-or-more copies counts as posted there.
      if (scan.hits.length > 1 || (scan.copies > 1 && hint.mediaCount === 0)) {
        return { kind: 'AMBIGUOUS', matches: Math.max(scan.copies, scan.hits.length), evidence };
      }
      if (this.processingSeen(scan)) return { kind: 'PROCESSING', evidence };
      const hit = scan.hits[0];
      const when = hit && this.dateOf(hit.time);
      if (when && (+when.at + when.tolMs < from || +when.at - when.tolMs > to)) {
        return { kind: 'NOT_FOUND', conclusive: false, evidence: { ...evidence, outsideWindow: true } };
      }
      const permalink = this.postPermalink(hit?.time.href) ?? this.postPermalink(hint.commitSignal?.permalink)
        ?? this.postPermalink(await this.revealPermalink(hint.caption) ?? undefined);
      if (!permalink) {
        if (hint.contentType === 'VIDEO') {
          const reel = await this.verifyReelNotification(hint);
          if (reel) return reel;
        }
        await this.dumpMiss('verify-nolink', { evidence, hits: scan.hits, cards: scan.cards.map((c) => c.slice(0, 400)), postLinks: await this.postLinksNear(hint.caption) });
        return { kind: 'NOT_FOUND', conclusive: false, evidence: { ...evidence, missingPermalink: true } };
      }
      if (scan.needsCaptionReadback && !await this.matchesPermalinkCaption(permalink, hint.caption)) {
        return { kind: 'NOT_FOUND', conclusive: false, evidence: { ...evidence, permalinkCaptionUnconfirmed: true } };
      }
      return { kind: 'VERIFIED', permalink: permalink.href, externalPostId: facebookPostId(permalink) ?? undefined, evidence };
    }

    const matches: Array<{ permalink: string; at: string; processing: boolean }> = [];
    for (const h of scan.hits) {
      const when = this.dateOf(h.time);
      if (!when) continue;
      const inWindow = when.at.getTime() + when.tolMs >= from && when.at.getTime() - when.tolMs <= to;
      if (!inWindow) continue;
      const media = h.videos > 0 ? h.videos : h.imgs;
      if (media !== hint.mediaCount) continue;
      const permalink = this.postPermalink(h.time.href);
      if (permalink && (!scan.needsCaptionReadback || await this.matchesPermalinkCaption(permalink, hint.caption))) {
        matches.push({ permalink: permalink.href, at: when.at.toISOString(), processing: PROCESSING_TEXT.test(h.text) });
      }
    }

    let unreadable = 0;
    let sawOlder = false;
    for (const d of scan.dated) {
      const w = this.dateOf(d);
      if (!w) unreadable++;
      else if (w.at.getTime() + w.tolMs < from) sawOlder = true;
    }
    const evidence = { scanned: scan.dated.length, unreadable, hits: scan.hits.length, matches: matches.length, steps: scan.steps };
    if (matches.length > 1) return { kind: 'AMBIGUOUS', matches: matches.length, evidence };
    if (matches.length === 1) {
      if (matches[0].processing) return { kind: 'PROCESSING', evidence };
      return { kind: 'VERIFIED', permalink: matches[0].permalink, externalPostId: facebookPostId(new URL(matches[0].permalink)) ?? undefined, evidence };
    }
    // Absence is only conclusive if we scrolled past the commit time and could date every post link we saw.
    const conclusive = sawOlder && unreadable === 0 && scan.hits.length === 0 && scan.copies === 0 && !scan.needsCaptionReadback;
    if (this.opts.screenshotDir && !this.verifyDumped) {
      // First miss of a session: record what the profile really looks like so selectors can be fixed.
      this.verifyDumped = true;
      const base = await this.shot('verify-notfound');
      if (base) {
        await writeFile(
          base.replace(/\.png$/, '.timeline.json'),
          JSON.stringify({ url: new URL(this.page.url()).pathname, evidence, hits: scan.hits, dated: scan.dated.slice(0, 40) }, null, 2),
          'utf8',
        ).catch(() => undefined);
      }
    }
    return { kind: 'NOT_FOUND', conclusive, evidence };
  }

  private reelId(value: string): string | undefined {
    const url = this.postPermalink(value);
    if (url) return /^\/reel\/([A-Za-z0-9_]+)\/?$/.exec(url.pathname)?.[1];
  }

  private async verifyReel(hint: VerifyHint): Promise<VerifyResult> {
    const permalink = hint.commitSignal?.permalink;
    const id = permalink && this.reelId(permalink);
    if (id) {
      const observed = await this.readReel(id, hint.caption);
      if (observed) return observed;
    }
    if (!norm(hint.caption ?? '')) return { kind: 'NOT_FOUND', conclusive: false };
    const notice = await this.verifyReelNotification(hint);
    if (notice) return notice;
    const from = +hint.committedAt - hint.windowMs;
    const scan = await this.scanProfile(hint.caption ?? '', from);
    const timeline = scan.hits.filter(hit => {
      const time = this.dateOf(hit.time);
      return this.reelId(hit.time.href) && time && +time.at + time.tolMs >= from && +time.at - time.tolMs <= +hint.committedAt + hint.windowMs;
    });
    if (timeline.length > 1) return { kind: 'AMBIGUOUS', matches: timeline.length };
    const hit = timeline[0];
    if (!hit) return { kind: 'NOT_FOUND', conclusive: false };
    if (PROCESSING_TEXT.test(hit.text)) return { kind: 'PROCESSING' };
    const link = new URL(hit.time.href, this.opts.baseUrl);
    if (scan.needsCaptionReadback && !await this.matchesPermalinkCaption(link, hint.caption ?? '')) {
      return { kind: 'NOT_FOUND', conclusive: false, evidence: { permalinkCaptionUnconfirmed: true } };
    }
    return { kind: 'VERIFIED', permalink: link.href, externalPostId: this.reelId(hit.time.href) };
  }

  private async verifyReelNotification(hint: VerifyHint): Promise<VerifyResult | null> {
    const from = +hint.committedAt - hint.windowMs;
    const to = +hint.committedAt + hint.windowMs;
    const matches: VerifyResult[] = [];
    for (const [candidate, at] of await this.reelNotifications()) {
      if (+at.at + at.tolMs < from || +at.at - at.tolMs > to) continue;
      const observed = await this.readReel(candidate, hint.caption);
      if (observed?.kind === 'VERIFIED') matches.push({ ...observed, evidence: { method: 'reel_notification' } });
    }
    return matches.length > 1 ? { kind: 'AMBIGUOUS', matches: matches.length } : matches[0] ?? null;
  }

  private async readReel(id: string, expectedCaption?: string): Promise<VerifyResult | null> {
    await this.go(`/reel/${id}`);
    if (this.reelId(this.page.url()) !== id || await this.classify() !== 'OK') return null;
    const video = this.page.locator('video:visible').first();
    if (!await video.isVisible()) await video.waitFor({ state: 'visible', timeout: 3500 }).catch(() => undefined);
    const text = await this.page.locator('body').innerText();
    if (!await video.isVisible()) return PROCESSING_TEXT.test(text) ? { kind: 'PROCESSING' } : null;
    const caption = norm(expectedCaption ?? '');
    if (caption.length > 0 && caption.length < 10 &&
      await this.page.getByText(expectedCaption!, { exact: true }).filter({ visible: true }).count() === 0) return null;
    const firstLine = norm((expectedCaption ?? '').split('\n')[0] ?? '');
    if (caption && !norm(text).includes(caption) && !this.truncatedCaption(norm(text), caption, firstLine)) return null;
    return { kind: 'VERIFIED', permalink: this.page.url(), externalPostId: id };
  }

  /**
   * Reel pages show a long caption cut short: "<first part> … Xem thêm". Accept when a prefix of at
   * least 30 characters (never shorter than the whole caption would be) is shown followed by "Xem thêm".
   */
  private truncatedCaption(page: string, caption: string, firstLine = caption): boolean {
    // Facebook also cuts at the end of the first line ("!!! CẢNH BÁO LỪA ĐẢO… Xem thêm"), so the whole
    // first line (≥10 chars) is enough; otherwise at least 30 characters must be shown.
    const min = Math.min(30, Math.max(10, firstLine.length));
    if (caption.length <= min || !/(xem thêm|see more)/.test(page)) return false;
    for (let k = caption.length - 1; k >= min; k--) {
      const at = page.indexOf(caption.slice(0, k));
      if (at >= 0 && /^\s*(?:…|\.\.\.)?\s*(?:xem thêm|see more)/.test(page.slice(at + k))) return true;
    }
    return false;
  }

  private async reelNotifications() {
    // The "reel is ready" notices live on the notifications page; the profile only shows them sometimes.
    await this.go('/notifications');
    if (await this.classify() !== 'OK') return new Map<string, NonNullable<ReturnType<typeof parseViTime>>>();
    const recent = this.page.locator('a[href*="/reel/"]').filter({ hasText: /Bạn có thể xem thước phim rồi|Your reel is ready|You can now (?:view|watch) your reel/i });
    await recent.first().waitFor({ state: 'attached', timeout: 8000 }).catch(() => undefined);
    const receipts = await recent.evaluateAll(nodes => nodes.slice(0, 6).map(el => ({
      href: el.getAttribute('href') ?? '', text: el.textContent?.trim() ?? '',
    })));
    const byId = new Map<string, NonNullable<ReturnType<typeof parseViTime>>>();
    for (const receipt of receipts) {
      const id = this.reelId(receipt.href);
      const relative = /(?:vừa xong|just now|\d+\s*(?:giây|phút|giờ|ngày|s|m|h|d|seconds?|mins?|minutes?|hours?|days?)(?:\s+ago)?)$/i.exec(receipt.text);
      const time = relative && parseViTime(relative[0], this.now());
      if (id && time) byId.set(id, time);
    }
    return byId;
  }

  async close() {
    await this.ctx.close().catch(() => undefined);
  }
}
