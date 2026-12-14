import type { Page } from 'playwright-core';
import { ConnectorError } from '@seedingsys/connectors-core';
import type { GroupPostReceipt } from '@seedingsys/contracts';
import { facebookGroupUrl } from '@seedingsys/domain';
import { typeComposerText } from './composer';
import { sel } from './selectors';

const publicGroup = /^(?:Nhóm công khai|Public group)(?:\s*[·•].*)?$/i;
const privateGroup = /^(?:Nhóm riêng tư|Private group)(?:\s*[·•].*)?$/i;
const openComposer = /^(?:Viết gì đó|Bạn viết gì đi|Viết bài|Write something)(?:\s*[.!…]*)$|bạn đang nghĩ gì/i;
const needsApproval = /(?:bài viết (?:của bạn )?(?:đang chờ|đã được gửi để) (?:phê )?duyệt|(?:your )?post (?:is pending approval|was submitted for approval|submitted for approval))/i;
const normalizeText = (text: string) => text.normalize('NFC').replace(/\r\n?/g, '\n').replace(/\u00a0/g, ' ').trim();

export async function postToGroup(page: Page, baseUrl: string, group: URL, text: string, identity: string,
  checkSession: () => Promise<void>, beforeSubmit: () => Promise<void>): Promise<GroupPostReceipt> {
  if (facebookGroupUrl(group.href)?.href !== group.href) throw new ConnectorError('PERMANENT', 'Liên kết group Facebook không hợp lệ.');
  const origin = new URL(baseUrl).origin;
  const inGroup = () => {
    const current = new URL(page.url());
    return current.origin === origin && facebookGroupUrl(new URL(current.pathname, group.origin).href)?.pathname === group.pathname;
  };
  await page.goto(new URL(group.pathname, origin).href, { waitUntil: 'domcontentloaded' });
  await checkSession();
  if (!inGroup()) throw new ConnectorError('UI_UNEXPECTED', 'Facebook không mở đúng group từ liên kết đã nhập.');

  const main = page.getByRole('main');
  const groupHeader = page.locator(':not(:is(article, [role="article"], [role="feed"], [role="dialog"]) *)');
  const publicLabel = main.getByText(publicGroup).and(groupHeader).filter({ visible: true });
  const privateLabel = main.getByText(privateGroup).and(groupHeader).filter({ visible: true });
  await publicLabel.or(privateLabel).first().waitFor({ state: 'visible' }).catch(() => undefined);
  if (await privateLabel.count() || !await publicLabel.count()) {
    throw new ConnectorError('AUDIENCE_MISMATCH', 'Facebook chưa hiển thị group ở chế độ công khai.');
  }

  const paths = new Set([group.pathname]);
  const canonicalHref = await page.locator('link[rel="canonical"]').first().getAttribute('href', { timeout: 750 }).catch(() => null);
  const canonicalGroup = canonicalHref && URL.canParse(canonicalHref, group) && facebookGroupUrl(new URL(canonicalHref, group).href);
  if (canonicalGroup) paths.add(canonicalGroup.pathname);

  const postLink = (href: string) => {
    try {
      const url = new URL(href, page.url());
      const match = /^(\/groups\/[\w.-]+\/)(posts|permalink)\/([a-z0-9_]{1,160})\/?$/i.exec(url.pathname);
      if ((url.origin !== origin && url.origin !== group.origin) || !match || !paths.has(match[1].toLowerCase()) ||
        url.searchParams.has('comment_id') || url.searchParams.has('reply_comment_id')) return null;
      return { id: match[3], permalink: new URL(url.pathname, group.origin).href };
    } catch { return null; }
  };
  const pending = page.getByRole('status').or(page.getByRole('alert')).or(page.getByRole('dialog'))
    .filter({ hasText: needsApproval, visible: true });

  const open = main.getByRole('button', { name: openComposer }).or(main.getByText(openComposer)).and(groupHeader).filter({ visible: true }).first();
  await open.click().catch(() => {
    throw new ConnectorError('UI_UNEXPECTED', 'Hồ sơ này chưa mở được ô đăng bài trong group.');
  });
  const dialog = page.getByRole('dialog', { name: /^(?:Tạo bài viết|Create post)$/i })
    .or(page.getByRole('dialog').filter({ has: page.getByRole('heading', { name: /^(?:Tạo bài viết|Create post)$/i }) }))
    .filter({ visible: true });
  const textbox = sel.textbox(dialog);
  const readDraft = () => textbox.evaluate(el => el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement ? el.value : (el as HTMLElement).innerText);
  if (normalizeText(await readDraft())) throw new ConnectorError('PREVIEW_MISMATCH', 'Ô soạn bài đang chứa một bản nháp khác.');
  if (await textbox.evaluate(el => el.matches('textarea,input'))) await textbox.fill(text);
  else await typeComposerText(page, textbox, text.replace(/\r\n?/g, '\n'));
  const post = dialog.getByRole('button', { name: /^(?:Đăng|Post|Gửi để phê duyệt|Submit for approval)$/i });
  await post.click({ trial: true });
  await checkSession();
  if (!inGroup() || normalizeText(await readDraft()) !== normalizeText(text)) {
    throw new ConnectorError('PREVIEW_MISMATCH', 'Group hoặc nội dung trong ô soạn bài đã thay đổi.');
  }
  const existing = new Set((await page.locator('a[href*="/groups/"]').evaluateAll(links => links.map(link => link.getAttribute('href') ?? '')))
    .map(href => postLink(href)?.id).filter(Boolean));
  const alreadyPending = await pending.count() > 0;

  await beforeSubmit();
  await post.click({ timeout: 10_000 });

  const receipt = page.getByRole('link', { name: /^(?:Xem bài viết|View post|See post)$/i }).filter({ visible: true });
  const deadline = Date.now() + 8000;
  do {
    if (!alreadyPending && await pending.count()) return { status: 'PENDING_APPROVAL' };
    const toastLinks = await receipt.evaluateAll(links => links.map(link => link.getAttribute('href') ?? ''));
    const shown = new Map(toastLinks.flatMap(href => {
      const link = postLink(href);
      return link && !existing.has(link.id) ? [[link.id, link.permalink] as const] : [];
    }));
    if (shown.size === 1) return { status: 'POSTED', permalink: [...shown.values()][0] };

    if (inGroup() && !await dialog.count()) {
      const cards = main.getByRole('article').filter({ has: page.getByText(text, { exact: true }), visible: true });
      for (const card of await cards.all()) {
        const links = await card.locator('a[href]').evaluateAll(anchors => anchors.map(anchor => (anchor as HTMLAnchorElement).href));
        const owned = links.some(href => {
          const url = new URL(href);
          if (url.origin !== origin) return false;
          const author = url.pathname === '/profile.php' ? url.searchParams.get('id')
            : url.pathname.match(/^\/(?:people\/[^/]+\/|groups\/[^/]+\/user\/)?([\w.]+)\/?$/)?.[1];
          return author?.toLowerCase() === identity;
        });
        if (!owned) continue;
        for (const href of links) {
          const link = postLink(href);
          if (link && !existing.has(link.id)) shown.set(link.id, link.permalink);
        }
      }
      if (shown.size === 1) return { status: 'POSTED', permalink: [...shown.values()][0] };
    }
    await page.waitForTimeout(400);
  } while (Date.now() < deadline);
  return { status: 'UNKNOWN' };
}
