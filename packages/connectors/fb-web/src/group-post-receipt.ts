import type { Page } from 'playwright-core';
import { ConnectorError } from '@seedingsys/connectors-core';
import { facebookGroupPostLink, facebookGroupUrl, facebookPostId } from '@seedingsys/domain';
import { parseViTime } from './vi-time';

const messageSelector = '[data-ad-rendering-role="story_message"],[data-ad-preview="message"],[data-ad-comet-preview="message"],[data-testid="post_message"]';
const cardSelector = '[role="article"],article,[data-pagelet^="FeedUnit"]';
const expandAttr = 'data-seedingsys-group-post-expand';
const timeAttr = 'data-seedingsys-group-post-time';
const HOUR = 60 * 60_000;

export function groupPostPermalink(href: string, base: string, group: URL, paths: Set<string>) {
  if (!URL.canParse(href, base)) return null;
  const candidate = new URL(href, base);
  const canNormalize = candidate.origin === new URL(base).origin;
  if (!canNormalize && candidate.origin !== group.origin) return null;
  // "Xem trong nhóm" opens the group feed on one post: /groups/<group>/?multi_permalinks=<post id>
  const shown = candidate.searchParams.get('multi_permalinks') ?? '';
  if (/^\d{1,30}$/.test(shown) && /^\/groups\/[\w.-]+\/?$/i.test(candidate.pathname)) {
    candidate.pathname = candidate.pathname.replace(/\/?$/, `/posts/${shown}/`);
    candidate.search = '';
  }
  const link = facebookGroupPostLink(canNormalize
    ? new URL(candidate.pathname + candidate.search, group.origin).href : candidate.href);
  const id = link && facebookPostId(link.url);
  return link && id && paths.has(link.group.pathname) ? { id, permalink: link.url.href } : null;
}

type Period = { from: Date; to: Date };
type Stamp = { exact: string | null; label: string; title: string | null; described?: string | null };

function inPeriod(stamps: Stamp[], period: Period) {
  const exactTimes = stamps.flatMap(({ exact }) => {
    if (!exact) return [];
    const at = /^\d{10}$/.test(exact) ? Number(exact) * 1000 : Date.parse(exact);
    return Number.isFinite(at) ? [at] : [];
  });
  if (exactTimes.length) return exactTimes.every(at => at >= +period.from && at <= +period.to);
  // Facebook only shows relative times ("49 phút", later "3 giờ"): accept the post when the time it
  // can stand for overlaps the send window. Day-level labels are too coarse to tell posts apart.
  return stamps.some(({ label, title, described }) => [described, title, label].some(value => {
    const parsed = value && parseViTime(value, new Date());
    return parsed && parsed.tolMs <= HOUR && +parsed.at + parsed.tolMs >= +period.from &&
      +parsed.at - parsed.tolMs <= +period.to;
  }));
}

export async function groupPostCards(page: Page, group: URL, text: string, identity: string, paths: Set<string>,
  existing: Set<string>, period?: Period) {
  const main = page.getByRole('main');
  const bodies = main.locator(messageSelector).or(main.getByRole('article').getByText(text, { exact: true })).filter({ visible: true });
  const args = { text, identity, paths: [...paths], messageSelector, cardSelector, expandAttr, timeAttr };
  const observe = (nodes: Element[], args: { text: string; identity: string; paths: string[];
    messageSelector: string; cardSelector: string; expandAttr: string; timeAttr: string }) => {
    const normalize = (value: string) => value.normalize('NFC').replace(/[\u00ad\u200b-\u200f\u2060\ufeff]/g, '').replace(/\s+/g, ' ').trim();
    const expected = normalize(args.text);
    // Facebook draws emoji as images and joins paragraphs without a space ("25%Bạn"), so text is compared
    // with the emoji put back from their alt text and with all whitespace removed.
    const compact = (value: string) => normalize(value).replace(/\s+/g, '');
    const expectedCompact = compact(args.text);
    const withEmoji = (element: Element) => {
      const copy = element.cloneNode(true) as Element;
      for (const img of Array.from(copy.querySelectorAll('img[alt]'))) img.replaceWith(img.getAttribute('alt')!);
      return copy.textContent ?? '';
    };
    const visible = (element: Element) => !!element.getClientRects().length && !element.closest('[aria-hidden="true"],[inert]');
    const more = /^(?:Xem thêm|See more)$/i;
    const less = / (?:Ẩn bớt|Thu gọn|See less)$/i;
    const timeLabel = /^(?:vừa xong|bây giờ|just now|\d+\s*(?:s|p|m|h|d|giây|phút|giờ|ngày|minutes?|hours?)(?![\p{L}\p{N}])|hôm nay|hôm qua|\d{1,2} tháng)/iu;
    // Facebook scrambles the visible timestamp text; its real wording sits in the aria-labelledby element.
    const accessibleName = (element: Element) => element.getAttribute('aria-label') ?? ((element.getAttribute('aria-labelledby') ?? '')
      .split(/\s+/).map(id => id && document.getElementById(id)?.textContent?.trim()).filter(Boolean).join(' ') || null);
    const linkTime = (anchor: HTMLAnchorElement) => timeLabel.test((accessibleName(anchor) ?? anchor.innerText).trim());
    // After a day the label only says "15 tháng 12"; the full date and time ("Thứ Hai, 15 tháng 12, 2026 lúc 14:44")
    // sits in the element named by aria-describedby.
    const described = (element: Element) => (element.getAttribute('aria-describedby') ?? '')
      .split(/\s+/).map(id => id && document.getElementById(id)?.textContent?.trim()).filter(Boolean).join(' ') || null;
    const stamp = (element: Element): Stamp => ({
      exact: element.getAttribute('datetime') ?? element.getAttribute('data-utime'),
      label: (element as HTMLElement).innerText ?? '',
      title: accessibleName(element) ?? element.getAttribute('title'),
      described: described(element),
    });
    const postLink = (link: HTMLAnchorElement) => {
      const url = new URL(link.href);
      const path = url.pathname.toLowerCase();
      return args.paths.some(groupPath => path.startsWith(groupPath + 'posts/') || path.startsWith(groupPath + 'permalink/'));
    };
    const viewInGroup = (link: HTMLAnchorElement) => {
      const url = new URL(link.href);
      return url.origin === location.origin && args.paths.includes(url.pathname.toLowerCase().replace(/\/?$/, '/'))
        && /^\d{1,30}$/.test(url.searchParams.get('multi_permalinks') ?? '');
    };
    const authorId = (link: HTMLAnchorElement) => {
      const url = new URL(link.href);
      if (url.origin !== location.origin) return null;
      if (url.pathname === '/profile.php') return url.searchParams.get('id');
      // A group with a vanity name still links its members under the numeric group id, so any group is accepted here;
      // the post link itself must still belong to the chosen group.
      const member = /^\/groups\/[\w.-]+\/user\/([\w.]+)\/?$/i.exec(url.pathname);
      if (member) return member[1];
      return /^\/(?:people\/[^/]+\/)?([\w.]+)\/?$/.exec(url.pathname)?.[1];
    };

    document.querySelectorAll('[' + args.expandAttr + '],[' + args.timeAttr + ']').forEach(el => {
      el.removeAttribute(args.expandAttr);
      el.removeAttribute(args.timeAttr);
    });
    const rows: { href: string; stamps: Stamp[] }[] = [];
    for (const body of nodes.filter(node => !nodes.some(other => other !== node && other.contains(node)))) {
      const visibleText = normalize((body as HTMLElement).innerText);
      const emojiText = normalize(withEmoji(body));
      const full = [visibleText, emojiText].some(value => value.replace(less, '') === expected
        || compact(value).replace(/(?:Ẩnbớt|Thugọn|Seeless)$/i, '') === expectedCompact);
      const short = compact(emojiText).replace(/(?:…|\.\.\.)?(?:Xemthêm|Seemore)$/i, '');
      if (!full && (short.length < 32 || !expectedCompact.startsWith(short))) continue;
      const boundary = body.closest(args.cardSelector);
      for (let card = body.parentElement; card && !card.matches('main,[role="main"],[role="feed"]'); card = card.parentElement) {
        if (Array.from(card.querySelectorAll(args.messageSelector)).some(other => !body.contains(other) && !other.contains(body) && visible(other))) break;
        const headerLinks = Array.from(card.querySelectorAll<HTMLAnchorElement>('a[href]')).filter(link =>
          visible(link) && !body.contains(link) && !!(link.compareDocumentPosition(body) & Node.DOCUMENT_POSITION_FOLLOWING));
        if (headerLinks.some(link => authorId(link)?.toLowerCase() === args.identity)) {
          if (!full) {
            const expand = Array.from(card.querySelectorAll<HTMLElement>('button,[role="button"]'))
              .filter(el => visible(el) && more.test(el.innerText.trim()));
            if (expand.length === 1) expand[0].setAttribute(args.expandAttr, '');
          } else {
            const stamps = Array.from(card.querySelectorAll('time[datetime],abbr[data-utime],span[data-utime]'))
              .filter(el => visible(el) && !body.contains(el) && !!(el.compareDocumentPosition(body) & Node.DOCUMENT_POSITION_FOLLOWING)).map(stamp)
              .concat(headerLinks.filter(linkTime).map(stamp));
            // "Xem trong nhóm" sits below the post in the Đã đăng list and needs no hover to carry the post id.
            const links = headerLinks.filter(postLink).concat(Array.from(card.querySelectorAll<HTMLAnchorElement>('a[href]'))
              .filter(link => visible(link) && !body.contains(link) && viewInGroup(link)));
            if (links.length) {
              rows.push(...links.map(link => ({ href: link.href, stamps: [...stamps, stamp(link)] })));
              break;
            }
            const time = headerLinks.filter(linkTime);
            if (time.length === 1) time[0].setAttribute(args.timeAttr, '');
          }
        }
        if (card === boundary) break;
      }
    }
    return rows;
  };
  // tsx's keep-names helper belongs to Node, so provide it when the function runs in Chrome.
  const readInBrowser = new Function('nodes', 'args',
    'const __name = value => value; return (' + observe.toString() + ')(nodes, args);') as typeof observe;
  const scan = () => bodies.evaluateAll(readInBrowser, args);

  let rows = await scan();
  const expanders = page.locator('[' + expandAttr + ']');
  const timestamps = page.locator('[' + timeAttr + ']');
  const buttons = await expanders.all();
  if (buttons.length > 3) return new Map<string, string>();
  if (buttons.length) {
    for (const button of buttons) await button.click({ timeout: 1000 }).catch(() => undefined);
    rows = await scan();
    // A matching card is still collapsed, so a visible match could be a duplicate.
    if (await expanders.count()) return new Map<string, string>();
  }
  const timeLinks = await timestamps.all();
  if (timeLinks.length > 3) return new Map<string, string>();
  for (const stamp of timeLinks) {
    await stamp.hover({ timeout: 1000 }).catch(() => undefined);
  }
  if (timeLinks.length) rows = rows.concat(await scan());
  const matches = new Map<string, string>();
  for (const row of rows) {
    const link = groupPostPermalink(row.href, page.url(), group, paths);
    if (!link || existing.has(link.id) || (period && !inPeriod(row.stamps, period))) continue;
    matches.set(link.id, link.permalink);
  }
  return matches;
}

export async function findPublishedGroupPost(page: Page, baseUrl: string, group: URL, text: string, identity: string,
  period: Period, checkSession: () => Promise<void>, paths = new Set([group.pathname]), existing = new Set<string>()) {
  if (facebookGroupUrl(group.href)?.href !== group.href) return null;
  const posted = new URL(group.pathname + 'my_posted_content/', baseUrl);
  const response = await page.goto(posted.href, { waitUntil: 'domcontentloaded', timeout: 12_000 });
  await checkSession();
  const current = new URL(page.url());
  const groupPath = current.pathname.replace(/my_posted_content\/?$/, '');
  if (!response?.ok() || current.origin !== posted.origin || groupPath === current.pathname || !paths.has(groupPath.toLowerCase())) {
    throw new ConnectorError('UI_UNEXPECTED', 'Facebook chưa mở được mục Đã đăng của đúng group.');
  }

  const deadline = Date.now() + 6000;
  do {
    const matches = await groupPostCards(page, group, text, identity, paths, existing, period);
    if (matches.size > 1) return null;
    if (matches.size === 1) return [...matches.values()][0];
    await page.waitForTimeout(450);
  } while (Date.now() < deadline);
  return null;
}
