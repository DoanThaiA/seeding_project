import type { Page } from 'playwright-core';
import { ConnectorError } from '@seedingsys/connectors-core';
import { GROUP_SEARCH_LIMIT, type GroupSearchResult } from '@seedingsys/contracts';
import { facebookGroupUrl } from '@seedingsys/domain';

const noResults = /(?:không tìm thấy (?:kết quả|nhóm)|không có kết quả|no (?:groups|results) found|couldn.t find any results)/i;

export async function findPublicGroups(page: Page, baseUrl: string, keyword: string, checkSession: () => Promise<void>) {
  const search = new URL('/search/groups/', baseUrl);
  search.searchParams.set('q', keyword);
  await page.goto(search.href, { waitUntil: 'domcontentloaded' });
  await checkSession();
  const current = new URL(page.url());
  if (current.origin !== search.origin || current.pathname.replace(/\/$/, '') !== '/search/groups') {
    throw new ConnectorError('UI_UNEXPECTED', 'Facebook không mở được trang tìm group.');
  }

  const main = page.getByRole('main');
  const links = main.locator('a[href*="/groups/"]').filter({ visible: true });
  const empty = main.getByText(noResults).filter({ visible: true });
  const loaded = await links.or(empty).first().waitFor({ state: 'visible' }).then(() => true, () => false);
  if (!loaded) {
    await checkSession();
    throw new ConnectorError('UI_UNEXPECTED', 'Facebook chưa hiển thị danh sách kết quả tìm group.');
  }

  const results = new Map<string, GroupSearchResult>();
  let previousSize = 0;
  let unchanged = 0;
  for (let step = 0; step < 6 && unchanged < 2; step++) {
    await checkSession();
    const batch = await links.evaluateAll(anchors => {
      const groupPath = /^\/groups\/[a-z\d][\w.-]*\/?$/i;
      const publicLabel = /^(?:nhóm công khai|public group)(?:\s*[·•]\s*.+)?$|^(?:công khai|public)\s*[·•]\s*.+$/i;
      const privateLabel = /^(?:nhóm riêng tư|private group|riêng tư|private)(?:\s*[·•]\s*.+)?$/i;
      const names = [];
      for (const element of anchors) {
        const anchor = element as HTMLAnchorElement;
        const path = anchor.pathname.toLowerCase().replace(/\/$/, '');
        const name = anchor.innerText.replace(/\s+/g, ' ').trim();
        if (!groupPath.test(path) || !name || /^(?:tham gia(?: nhóm)?|xem nhóm|truy cập nhóm|join(?: group)?|visit(?: group)?|view group)$/i.test(name)) continue;

        // Stop climbing as soon as the element can describe a different group result.
        let card = anchor.parentElement;
        for (let depth = 0; card && depth < 9 && !card.matches('main,[role="main"],[role="feed"]'); depth++, card = card.parentElement) {
          const otherGroup = Array.from(card.querySelectorAll<HTMLAnchorElement>('a[href*="/groups/"]')).some(link =>
            groupPath.test(link.pathname) && link.pathname.toLowerCase().replace(/\/$/, '') !== path);
          if (otherGroup) break;
          const details = card.innerText.split('\n').map(line => line.trim()).filter(line => line !== name);
          if (details.some(line => privateLabel.test(line))) break;
          if (details.some(line => publicLabel.test(line))) {
            names.push({ name: name.slice(0, 250), href: anchor.href });
            break;
          }
        }
      }
      return names;
    });
    for (const { name, href } of batch) {
      const link = new URL(href);
      const group = facebookGroupUrl(link.origin === search.origin ? new URL(link.pathname, 'https://www.facebook.com').href : href);
      if (group && !results.has(group.href)) results.set(group.href, { name, url: group.href });
      if (results.size === GROUP_SEARCH_LIMIT) return [...results.values()];
    }
    if (!await links.count()) break;
    unchanged = results.size === previousSize ? unchanged + 1 : 0;
    previousSize = results.size;
    if (unchanged < 2 && step < 5) {
      await links.last().scrollIntoViewIfNeeded({ timeout: 2500 }).catch(() => undefined);
      await page.waitForTimeout(800);
    }
  }
  return [...results.values()];
}
