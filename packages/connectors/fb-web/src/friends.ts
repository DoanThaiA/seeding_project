/// <reference lib="dom" />
import type { Page } from 'playwright-core';
import type { FriendCollectionResult } from '@seedingsys/contracts';
import { facebookSourceUrl } from '@seedingsys/domain';
import { profilePageKey } from './profile-details';

export type FriendProfile = { name: string; url: string; birthYear: number | null; followers: string | null; score: number };
type FriendLink = Pick<FriendProfile, 'name' | 'url'>;
type FriendList = { friends: FriendLink[]; status: Exclude<FriendCollectionResult['listStatus'], 'PENDING'> };
const allFriends = /^(?:Tất cả bạn bè|All friends)$/i;
const friendsHeading = /^(?:Bạn bè|Friends)$/i;
const emptyFriends = /^(?:Không có bạn bè(?: nào)?(?: để hiển thị)?|Chưa có bạn bè(?: nào)?|No friends to show)[.!]?$/i;

function sectionUrl(profile: URL, section: string, base: string) {
  const url = new URL(profile.pathname + profile.search, base);
  if (url.pathname === '/profile.php') url.searchParams.set('sk', section);
  else url.pathname += '/' + section;
  return url.href;
}

function friendListOwner(location: URL) {
  const profile = new URL(location);
  const path = profile.pathname.replace(/\/$/, '');
  const section = profile.searchParams.get('sk');
  if (path === '/profile.php') {
    if (section !== 'friends') return;
  } else {
    if (!path.endsWith('/friends') || (section && section !== 'friends')) return;
    profile.pathname = path.slice(0, -'/friends'.length);
  }
  const canonical = facebookSourceUrl('https://www.facebook.com' + profile.pathname + profile.search);
  return canonical ? profilePageKey(canonical) : undefined;
}

async function openFriendsPage(page: Page, url: string, base: string, assertSession: () => Promise<void>) {
  const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 15_000 });
  await assertSession();
  if (response && [404, 403].includes(response.status())) return false;
  if (response && !response.ok()) throw new Error('Facebook trả về lỗi HTTP ' + response.status());
  return new URL(page.url()).origin === new URL(base).origin;
}

export async function collectFriendLinks(page: Page, base: string, profile: URL, limit: number, assertSession: () => Promise<void>,
  check = async () => {}): Promise<FriendList> {
  const skipped: FriendList = { friends: [], status: 'UNAVAILABLE' };
  const listUrl = new URL(sectionUrl(profile, 'friends', base));
  if (!await openFriendsPage(page, listUrl.href, base, assertSession)) return skipped;
  if (friendListOwner(new URL(page.url())) !== profilePageKey(profile)) return skipped;
  const main = page.locator('main,[role=main]').first();
  const all = main.getByText(allFriends, { exact: true }).filter({ visible: true });
  const heading = main.getByRole('heading', { name: friendsHeading }).filter({ visible: true });
  if (!await all.or(heading).first().waitFor({ state: 'visible', timeout: 6500 }).then(() => true, () => false)) return skipped;
  const activeMutual = main.locator('[aria-selected=true],[aria-current=page]')
    .filter({ hasText: /^(?:Bạn(?: bè)? chung|Mutual friends)$/i }).filter({ visible: true });
  if (await activeMutual.count()) return skipped;
  if (await main.getByText(emptyFriends).filter({ visible: true }).count())
    return { friends: [], status: 'EXHAUSTED' };
  const cards = new Map<string, FriendLink>();
  let idle = 0;
  for (let step = 0; step < limit + 8 && idle < 5 && cards.size < limit; step++) {
    await check();
    const modern = !await all.count();
    const marker = (modern ? heading : all).first();
    const links = await marker.evaluate((el, modern) => {
      // Find the friends section, excluding the global profile header and recommendation panels.
      let root = el.parentElement;
      while (root && !root.matches('main,[role=main]') &&
        !root.querySelector(modern ? 'img,svg image' : 'a[href] img,a[href] svg image')) root = root.parentElement;
      if (!root || root.matches('main,[role=main]')) return [];
      const otherGroups = Array.from(root.querySelectorAll('h1,h2,h3,[role=heading]')).filter(h => h.getClientRects().length &&
        /^(?:Những người bạn có thể biết|Gợi ý kết bạn|People you may know|Suggested friends|Bạn(?: bè)? chung|Mutual friends)$/i.test(h.textContent?.trim() ?? ''));
      return Array.from(root.querySelectorAll<HTMLAnchorElement>('a[href]')).flatMap(a => {
        if (!a.getClientRects().length || a.closest('[aria-hidden=true],[hidden],article,[role=article],nav,[role=navigation],[role=tablist]')) return [];
        if (otherGroups.some(h => h.compareDocumentPosition(a) & Node.DOCUMENT_POSITION_FOLLOWING)) return [];
        const name = a.innerText.trim();
        if (!name || name.length > 250 || name.includes('\n')) return [];
        // Older cards link both the name and avatar. The current grid can render a plain avatar beside the name.
        let box = a.parentElement;
        for (let depth = 0; box && box !== root && depth < 7; depth++, box = box.parentElement) {
          const avatars = Array.from(box.querySelectorAll<HTMLAnchorElement>('a[href]')).filter(x => x.querySelector('img,svg image'));
          if (avatars.length > 1) break;
          if (avatars.some(x => x.origin === a.origin && x.pathname.replace(/\/$/, '').toLowerCase() === a.pathname.replace(/\/$/, '').toLowerCase() &&
            new URL(x.href).searchParams.get('id') === new URL(a.href).searchParams.get('id'))) return [{ href: a.href, name }];
          if (modern && !avatars.length && box.querySelectorAll('img,svg image').length === 1 &&
            box.querySelectorAll('a[href]').length === 1 && !box.contains(el)) return [{ href: a.href, name }];
        }
        return [];
      });
    }, modern);
    const before = cards.size;
    for (const link of links) {
      const href = new URL(link.href);
      if (href.origin !== new URL(base).origin) continue;
      const url = facebookSourceUrl('https://www.facebook.com' + href.pathname + href.search);
      const key = url && profilePageKey(url);
      if (url && key && key !== profilePageKey(profile) && !cards.has(key)) cards.set(key, { url: url.href, name: link.name });
      if (cards.size === limit) break;
    }
    idle = before === cards.size ? idle + 1 : 0;
    if (cards.size < limit && idle < 5) {
      await marker.evaluate(el => {
        for (let parent = el.parentElement; parent; parent = parent.parentElement) {
          if (/auto|scroll/.test(getComputedStyle(parent).overflowY) && parent.scrollHeight > parent.clientHeight + 2) {
            parent.scrollBy(0, Math.max(480, parent.clientHeight - 100));
            return;
          }
        }
        window.scrollBy(0, Math.max(480, innerHeight - 120));
      });
      await page.waitForTimeout(650);
    }
  }
  if (!cards.size && await main.getByText(emptyFriends).filter({ visible: true }).count()) return { friends: [], status: 'EXHAUSTED' };
  if (!cards.size) return skipped;
  const ended = await main.getByText(/^(?:Không còn bạn bè|Đã hiển thị tất cả bạn bè|No more friends|All friends loaded)[.!]?$/i)
    .filter({ visible: true }).count();
  return { friends: [...cards.values()], status: cards.size === limit ? 'LIMIT' : ended ? 'EXHAUSTED' : 'PARTIAL' };
}

export async function scanFriends(page: Page, base: string, source: string, limit: number, assertSession: () => Promise<void>,
  progress: (rows: FriendProfile[]) => Promise<void>) {
  const profile = facebookSourceUrl(source);
  if (!profile) throw new Error('Liên kết hồ sơ không hợp lệ.');
  const list = await collectFriendLinks(page, base, profile, limit, assertSession);
  if (list.status === 'UNAVAILABLE') return { status: 'SKIPPED', message: 'Bỏ qua vì danh sách tất cả bạn bè bị ẩn hoặc không hiển thị.' };
  const rows: FriendProfile[] = [];
  for (const { url, name } of list.friends) {
    const about = sectionUrl(new URL(url), 'about_contact_and_basic_info', base);
    let info = '';
    const available = await openFriendsPage(page, about, base, assertSession);
    const actual = new URL(page.url());
    const expected = new URL(about);
    if (available && actual.pathname.replace(/\/$/, '') === expected.pathname &&
      actual.searchParams.get('id') === expected.searchParams.get('id') && actual.searchParams.get('sk') === expected.searchParams.get('sk')) {
      const main = page.locator('main,[role=main]').first();
      await main.waitFor({ timeout: 6000 }).catch(() => undefined);
      await main.getByText(/Năm sinh|Birth year|Ngày sinh|Birthday|Thông tin cơ bản|Basic info|người theo dõi|followers/i).first()
        .waitFor({ state: 'visible', timeout: 3000 }).catch(() => undefined);
      info = await main.locator('span,div').evaluateAll(nodes => nodes.filter(n => !n.children.length &&
        !n.closest('article,[role=article],[role=feed]') && n.getClientRects().length).map(n => n.textContent?.trim()).join('\n'));
    }
    const birth = /(?:Năm sinh|Birth year)\s*[:\n]\s*((?:19|20)\d{2})\b|\b((?:19|20)\d{2})\s*\n\s*(?:Năm sinh|Birth year)/i.exec(info);
    const birthday = /(?:Ngày sinh|Birthday|Date of birth)\s*[:\n]\s*[^\n]{0,32}?\b((?:19|20)\d{2})\b|\b((?:19|20)\d{2})\s*\n(?:Ngày sinh|Birthday|Date of birth)/i.exec(info);
    const year = birth ?? birthday;
    const birthYear = year ? Number(year[1] ?? year[2]) : null;
    const followers = /([\d][\d., ]*(?:\s*(?:nghìn|triệu|[KMB]))?)\s*(?:người theo dõi|followers)/i.exec(info)?.[1].trim() ?? null;
    rows.push({ url, name, birthYear, followers, score: 1 + Number(birthYear !== null) + Number(followers !== null) });
    await progress(rows);
  }
  return { status: 'DONE', message: 'Đã thu thập ' + rows.length + ' hồ sơ.' };
}
