/// <reference lib="dom" />
import type { Page } from 'playwright-core';
import { ConnectorError, isConnectorError } from '@seedingsys/connectors-core';
import type { HotPost, HotPostQuery, HotPostResult, HotPostSource } from '@seedingsys/contracts';
import { facebookGroupUrl, facebookPostSearchSource, facebookScriptPost, facebookSourceUrl } from '@seedingsys/domain';
import { groupPostPermalink } from './group-post-receipt';
import { findPublicGroups } from './group-search';
import { parseViTime } from './vi-time';

// Real group and page feeds wrap each post in a plain div carrying aria-posinset.
const cards = 'article,[role="article"],[aria-posinset],[data-pagelet^="FeedUnit"]';
const message = '[data-ad-preview="message"],[data-ad-comet-preview="message"],[data-ad-rendering-role="story_message"],[data-testid="post_message"],[data-post-caption]';
const publicGroup = /^(?:nhóm công khai|public group)(?:\s*[·•].*)?$|^(?:công khai|public)\s*[·•].+$/i;
const privateGroup = /^(?:nhóm riêng tư|private group|riêng tư|private)(?:\s*[·•].*)?$/i;
const pageLabel = /^(?:trang|page)(?:\s*[·•].*)?$|^(?:tính minh bạch của trang|page transparency)$/i;
const emptySearch = /không (?:tìm thấy|có) kết quả|no results found|couldn.t find any results/i;
const emptyFeed = /^(?:(?:chưa|không) có bài viết(?: nào)?|no posts(?: to show| yet)?)[.!]?$/i;
const more = /^(?:xem thêm|see more)$/i;
// Facebook leaves a new post's timestamp link without a usable href until it is hovered, and scrambles its text:
// the real wording sits in the element named by aria-labelledby / aria-describedby.
const hiddenStamp = 'a[aria-describedby],a[aria-labelledby],a[href^="#?"],a[href^="?__cft__"]';
const day = 86_400_000;
const maxPosts = 50;
// About 2 screens of feed per pass; 10 passes keep 5 sources inside HOT_POSTS_WAIT_MS.
const scanPasses = 10;

function webLink(href: string, origin: string) {
  if (!URL.canParse(href)) return '';
  const url = new URL(href);
  return url.origin === origin && !url.username && !url.password
    ? new URL(url.pathname + url.search, 'https://www.facebook.com').href : href;
}

async function searchPages(page: Page, origin: string, keyword: string, checkSession: () => Promise<void>) {
  const search = new URL('/search/pages/', origin);
  search.searchParams.set('q', keyword);
  const response = await page.goto(search.href, { waitUntil: 'domcontentloaded', timeout: 12_000 });
  if (response?.status() === 429) throw new ConnectorError('RATE_LIMITED', 'Facebook đang giới hạn tìm fanpage.');
  await checkSession();
  const actual = new URL(page.url());
  if (actual.origin !== origin || actual.pathname.replace(/\/$/, '') !== '/search/pages') throw new Error('Facebook chưa mở trang tìm fanpage.');
  const main = page.getByRole('main');
  const links = main.locator('a[href]').filter({ visible: true });
  if (!await links.or(main.getByText(emptySearch)).first().waitFor({ state: 'visible', timeout: 7000 }).then(() => true, () => false)) {
    await checkSession();
    throw new Error('Facebook chưa hiển thị kết quả tìm fanpage.');
  }
  const results = new Map<string, HotPostSource>();
  for (let pass = 0; pass < 3; pass++) {
    await checkSession();
    const candidates = await links.evaluateAll(anchors => anchors.map(node => {
      const anchor = node as HTMLAnchorElement;
      return { href: anchor.href, name: anchor.innerText.replace(/\s+/g, ' ').trim() };
    }));
    for (const { href, name } of candidates) {
      if (!name || /^(?:xem trang|theo dõi|thích|visit page|view page|follow|like)$/i.test(name)) continue;
      const url = facebookSourceUrl(webLink(href, origin));
      if (url && !results.has(url.href)) results.set(url.href, { url: url.href, name: name.slice(0, 250), kind: 'page' });
      if (results.size === 25) return [...results.values()];
    }
    if (pass < 2 && await links.count()) {
      await links.last().scrollIntoViewIfNeeded({ timeout: 1500 }).catch(() => undefined);
      await page.waitForTimeout(600);
    }
  }
  return [...results.values()];
}

function reportIssue(error: unknown, fallback: string) {
  if (isConnectorError(error) && ['CHECKPOINT', 'SESSION_LOGGED_OUT', 'RATE_LIMITED', 'WRONG_IDENTITY'].includes(error.kind)) throw error;
  return isConnectorError(error) ? error.message : fallback;
}

function normalize(value: string) {
  return value.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/đ/g, 'd').replace(/\s+/g, ' ').trim();
}

function readCount(value: string) {
  const match = /^(\d+(?:[.,\s]\d+)*)(?:\s*(k|nghìn|ngàn|m|tr|triệu|b|tỷ))?$/iu.exec(value.trim());
  if (!match) return null;
  const raw = match[1].replace(/\s/g, '');
  const unit = normalize(match[2] ?? '');
  const scale = /^(?:k|nghin|ngan)$/.test(unit) ? 1000 : /^(?:m|tr|trieu)$/.test(unit) ? 1_000_000 : unit ? 1_000_000_000 : 1;
  const number = scale > 1 ? Number(raw.replace(/[.,](?=\d+[.,])/g, '').replace(',', '.')) : Number(raw.replace(/[.,]/g, ''));
  const result = Math.round(number * scale);
  return Number.isSafeInteger(result) && result <= 1_000_000_000 ? result : null;
}

function engagement(labels: string[], metric: string) {
  const number = '(\\d+(?:[.,\\s]\\d+)*(?:\\s*(?:k|nghìn|ngàn|m|tr|triệu|b|tỷ))?)';
  const after = new RegExp(`(?:^|[\\s,:·(])${number}\\s+(?:${metric})(?![\\p{L}])`, 'iu');
  const before = new RegExp(`^(?:${metric})\\s*:\\s*${number}(?:$|[\\s),])`, 'iu');
  for (const label of labels) {
    const value = after.exec(label)?.[1] ?? before.exec(label)?.[1];
    const count = value ? readCount(value) : null;
    if (count !== null) return count;
  }
  return null;
}

async function feedCards(page: Page) {
  // The worker runs through tsx, whose build wraps named inner functions in __name(); the page has no such helper.
  await page.evaluate('globalThis.__name ??= (fn) => fn');
  return page.getByRole('main').locator(message).filter({ visible: true }).evaluateAll((bodies, { cards, message, hiddenStamp }) => {
    const ignored = '[role="dialog"],[aria-hidden="true"],[inert],[data-comment-id],[data-commentid]';
    const postLinks = 'a[href*="/posts/"],a[href*="/permalink/"],a[href*="story_fbid"],a[href*="multi_permalinks"],a[href*="/videos/"],a[href*="/reel/"],a[href*="/watch"]';
    const linkSelector = postLinks + ',' + hiddenStamp;
    const named = (ids: string | null) => (ids ?? '').split(/\s+/).map(id => id && document.getElementById(id)?.textContent || '').join(' ').trim();
    let next = Number(document.body.dataset.ssHotNext ?? 0);
    const result = [];
    for (const body of bodies as HTMLElement[]) {
      if (body.parentElement?.closest(message) || body.closest(ignored)) continue;
      let card = body.closest(cards);
      if (card?.parentElement?.closest('article,[role="article"],[aria-posinset]')) continue;
      if (!card) {
        for (let box = body.parentElement; box && !box.matches('main,[role="main"],[role="feed"]'); box = box.parentElement) {
          if (Array.from(box.querySelectorAll(message)).some(other => other !== body && !body.contains(other))) break;
          if (box.querySelector(postLinks)) { card = box; break; }
        }
      }
      if (!card) continue;
      if (!(card as HTMLElement).dataset.ssHotCard) (card as HTMLElement).dataset.ssHotCard = String(next++);
      const id = (card as HTMLElement).dataset.ssHotCard!;
      const own = (node: Element) => !node.closest(ignored) && !body.contains(node) &&
        (!node.closest(cards) || node.closest(cards) === card);
      const links = Array.from(card.querySelectorAll<HTMLAnchorElement>(linkSelector)).filter(anchor =>
        own(anchor) && anchor.getClientRects().length && Boolean(anchor.compareDocumentPosition(body) & Node.DOCUMENT_POSITION_FOLLOWING));
      const stamps = links.map(anchor => {
        if (anchor.matches(hiddenStamp)) anchor.dataset.ssHotStamp = id;
        const time = anchor.querySelector('time,abbr,[data-utime]');
        return { href: anchor.href, date: time?.getAttribute('datetime') ?? time?.getAttribute('data-utime') ?? '',
          labels: [named(anchor.getAttribute('aria-labelledby')), named(anchor.getAttribute('aria-describedby')),
            anchor.getAttribute('aria-label') ?? '', anchor.title, time?.getAttribute('title') ?? '', anchor.innerText] };
      });
      const header = Array.from(card.querySelectorAll<HTMLAnchorElement>('h2 a[href],h3 a[href],h4 a[href],[role="heading"] a[href]')).find(own);
      const stats = Array.from(card.querySelectorAll<HTMLElement>('[aria-label],span,button')).flatMap(node => {
        if (!own(node) || !node.getClientRects().length || !(body.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING)) return [];
        const label = node.getAttribute('aria-label') ?? '';
        const text = node.childElementCount === 0 ? node.innerText : '';
        const reactions = /(?:see who reacted|xem ai đã bày tỏ cảm xúc)/i.test(label) ? `${node.innerText.trim()} cảm xúc` : '';
        return [label, text, reactions].filter(Boolean);
      });
      const caption = body.innerText.trim().replace(/\s*(?:ẩn bớt|thu gọn|see less|show less)$/i, '');
      result.push({ id, caption, stamps, stats, author: header?.href });
    }
    document.body.dataset.ssHotNext = String(next);
    return result;
  }, { cards, message, hiddenStamp });
}

/** Opens truncated captions ("Xem thêm") so a keyword further down the post is still found. */
async function expandCaptions(page: Page) {
  const buttons = page.getByRole('main').locator(message).getByRole('button', { name: more }).filter({ visible: true });
  for (let i = 0; i < 8; i++) {
    const before = await buttons.count();
    if (!before) return;
    await buttons.first().click({ timeout: 800 }).catch(() => undefined);
    await page.waitForTimeout(150);
    if (await buttons.count() >= before) return;
  }
}

/** Hovers the timestamp of each card so Facebook fills in the post's real address. */
async function revealStamps(page: Page, ids: string[]) {
  const real = /\/(?:posts|permalink|videos|reel)\/|story_fbid|multi_permalinks|\/watch/;
  cards: for (const id of ids.slice(0, 12)) {
    const stamps = page.locator(`[data-ss-hot-stamp="${id}"]`);
    for (let i = 0; i < Math.min(3, await stamps.count()); i++) {
      const stamp = stamps.nth(i);
      await stamp.hover({ timeout: 600 }).catch(() => undefined);
      for (let tries = 0; tries < 4; tries++) {
        if (real.test(await stamp.getAttribute('href', { timeout: 300 }).catch(() => null) ?? '')) continue cards;
        await page.waitForTimeout(120);
      }
    }
  }
}

async function scanFeed(page: Page, origin: string, href: string, query: Extract<HotPostQuery, { action: 'posts' }>, now: Date,
  checkSession: () => Promise<void>) {
  const source = facebookPostSearchSource(href);
  if (!source) throw new ConnectorError('PERMANENT', 'Liên kết nguồn không hợp lệ.');
  const response = await page.goto(new URL(source.url.pathname + source.url.search, origin).href, { waitUntil: 'domcontentloaded', timeout: 12_000 });
  if (response?.status() === 429) throw new ConnectorError('RATE_LIMITED', 'Facebook đang giới hạn lượt quét.');
  await checkSession();
  const current = new URL(page.url());
  const opened = facebookPostSearchSource(webLink(current.href, origin));
  if (current.origin !== origin || opened?.url.href !== source.url.href) {
    throw new ConnectorError('SOURCE_UNREADABLE', 'Facebook chưa mở đúng nguồn từ liên kết đã chọn.');
  }

  const main = page.getByRole('main');
  const feed = `:is(${cards},[role="feed"],[role="dialog"])`;
  const outsideFeed = page.locator(`:not(${feed},${feed} *)`);
  const label = main.getByText(source.kind === 'group' ? publicGroup : pageLabel).and(outsideFeed).filter({ visible: true });
  const privateLabel = main.getByText(privateGroup).and(outsideFeed).filter({ visible: true });
  const privacy = source.kind === 'group' ? label.or(privateLabel) : label;
  await privacy.first().waitFor({ state: 'visible', timeout: 4500 }).catch(() => undefined);
  await checkSession();
  // Pages in the new Pages experience no longer show "Trang · …"; their profile data names the page they stand for.
  const newPage = source.kind === 'page' && !await label.count() && await page.evaluate(() =>
    Array.from(document.querySelectorAll('script[type="application/json"]')).some(script =>
      /"delegate_page_id":"\d+"|"profile_plus_transition_path":"PAGE_/.test(script.textContent ?? '')));
  if (!newPage && (!await label.count() || (source.kind === 'group' && await privateLabel.count()))) {
    throw new ConnectorError('AUDIENCE_MISMATCH', source.kind === 'group' ? 'Chưa xác nhận được nhóm công khai.' : 'Chưa xác nhận được đây là fanpage.');
  }

  const title = await main.getByRole('heading', { level: 1 }).filter({ visible: true }).first().innerText({ timeout: 500 }).catch(() => '');
  const canonical = await page.locator('link[rel="canonical"]').first().getAttribute('href', { timeout: 500 }).catch(() => null);
  const canonicalUrl = canonical && URL.canParse(canonical, current) ? webLink(new URL(canonical, current).href, origin) : '';
  const groupPaths = new Set([source.url.pathname, facebookGroupUrl(canonicalUrl)?.pathname ?? source.url.pathname]);
  const pageUrls = new Set([source.url.href, facebookSourceUrl(canonicalUrl)?.href ?? source.url.href]);
  const postLink = (url: string, author?: string) => {
    if (source.kind === 'group') return groupPostPermalink(webLink(url, origin), 'https://www.facebook.com/', source.url, groupPaths);
    const post = facebookScriptPost(webLink(url, origin));
    if (!post?.id || /^\/groups\//i.test(post.url.pathname)) return null;
    const ownerPath = post.url.pathname.match(/^(.*)\/(?:posts|videos)\/[^/]+\/?$/)?.[1];
    const storyOwner = post.url.searchParams.get('id');
    const owner = ownerPath ? new URL(ownerPath, source.url.origin).href
      : storyOwner ? new URL(`/profile.php?id=${storyOwner}`, source.url.origin).href : author && webLink(author, origin);
    if (owner && pageUrls.has(facebookSourceUrl(owner)?.href ?? '')) return { id: post.id, permalink: post.url.href };
    return null;
  };

  const bodies = main.locator(message).filter({ visible: true });
  const empty = main.getByText(emptyFeed).filter({ visible: true });
  if (!await bodies.or(empty).first().waitFor({ state: 'visible', timeout: 5500 }).then(() => true, () => false)) {
    await checkSession();
    throw new ConnectorError('SOURCE_UNREADABLE', 'Facebook chưa hiển thị bảng tin có thể quét.');
  }
  const posts = new Map<string, HotPost>();
  const keyword = normalize(query.keyword);
  let matched = false;
  const hovered = new Set<string>();
  for (let pass = 0; pass < scanPasses; pass++) {
    await checkSession();
    await expandCaptions(page);
    let found = await feedCards(page);
    // Hover each card once: a card whose address stays hidden must not use up later passes.
    const hidden = found.filter(card => !hovered.has(card.id) && normalize(card.caption).includes(keyword) &&
      !card.stamps.some(stamp => postLink(stamp.href, card.author)));
    for (const card of hidden.slice(0, 12)) hovered.add(card.id);
    if (hidden.length) {
      await revealStamps(page, hidden.map(card => card.id));
      found = await feedCards(page);
    }
    for (const card of found) {
      if (!normalize(card.caption).includes(keyword)) continue;
      matched = true;
      for (const stamp of card.stamps) {
        const link = postLink(stamp.href, card.author);
        if (!link) continue;
        const postedAt = (stamp.date && (/^\d{10}$/.test(stamp.date) ? Number(stamp.date) * 1000 : Date.parse(stamp.date))) ||
          stamp.labels.map(label => parseViTime(label, now)).find(Boolean)?.at.getTime();
        if (postedAt === undefined || postedAt < +now - query.days * day || postedAt > +now) continue;
        const reactions = engagement(card.stats, '(?:all )?reactions?|(?:tất cả |lượt bày tỏ )?cảm xúc|lượt thích');
        const comments = engagement(card.stats, 'comments?|(?:lượt )?bình luận');
        const shares = engagement(card.stats, 'shares?|(?:lượt )?chia sẻ');
        const score = (reactions ?? 0) + 2 * (comments ?? 0) + 3 * (shares ?? 0);
        const item = { url: link.permalink, source: { kind: source.kind, url: source.url.href, name: (title.trim() || source.url.href).slice(0, 250) },
          caption: card.caption.slice(0, 360), postedAt: new Date(postedAt).toISOString(), reactions, comments, shares, score };
        if ((posts.get(link.id)?.score ?? -1) <= score) posts.set(link.id, item);
        break;
      }
    }
    if (posts.size >= maxPosts || pass === scanPasses - 1 || !await bodies.count()) break;
    await bodies.last().scrollIntoViewIfNeeded({ timeout: 1200 }).catch(() => undefined);
    const moved = await page.evaluate(() => {
      const before = window.scrollY;
      window.scrollBy(0, Math.round(window.innerHeight * 1.7));
      return window.scrollY > before;
    });
    // At the end of the feed: wait once for Facebook to load more, then stop if nothing came.
    await page.waitForTimeout(900);
    if (!moved && !await page.evaluate(() => window.innerHeight + window.scrollY < document.documentElement.scrollHeight - 2)) break;
  }
  return { posts, unchecked: matched && !posts.size };
}

export async function findHotPosts(page: Page, baseUrl: string, query: HotPostQuery, now: Date, checkSession: () => Promise<void>): Promise<HotPostResult> {
  const origin = new URL(baseUrl).origin;
  const warnings: string[] = [];
  if (query.action === 'sources') {
    const sources: HotPostSource[] = [];
    try { sources.push(...await searchPages(page, origin, query.keyword, checkSession)); }
    catch (error) { warnings.push(reportIssue(error, 'Chưa lấy được kết quả tìm fanpage.')); }
    try {
      const groups = await findPublicGroups(page, origin, query.keyword, checkSession);
      sources.push(...groups.map(group => ({ ...group, kind: 'group' as const })));
    } catch (error) { warnings.push(reportIssue(error, 'Chưa lấy được kết quả tìm nhóm công khai.')); }
    return { action: 'sources', sources, warnings };
  }

  const posts = new Map<string, HotPost>();
  for (const href of query.sources) {
    try {
      const scanned = await scanFeed(page, origin, href, query, now, checkSession);
      for (const [id, item] of scanned.posts) if ((posts.get(id)?.score ?? -1) <= item.score) posts.set(id, item);
      if (scanned.unchecked) warnings.push(`${href} · Các bài khớp đọc được nằm ngoài khoảng ngày hoặc chưa có liên kết và thời gian xác nhận.`);
    } catch (error) { warnings.push(`${href} · ${reportIssue(error, 'Chưa quét được nguồn này.')}`); }
  }
  const ranked = [...posts.values()].sort((left, right) => right.score - left.score || right.postedAt.localeCompare(left.postedAt));
  return { action: 'posts', posts: ranked.slice(0, maxPosts), warnings };
}
