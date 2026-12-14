import type { Page } from 'playwright-core';
import { ConnectorError } from '@seedingsys/connectors-core';
import type { GroupPostReceipt } from '@seedingsys/contracts';
import { facebookGroupUrl } from '@seedingsys/domain';
import { typeComposerText } from './composer';

const publicGroup = /^(?:Nhóm công khai|Public group)(?:\s*[·•].*)?$/i;
const privateGroup = /^(?:Nhóm riêng tư|Private group)(?:\s*[·•].*)?$/i;
const openComposer = /^(?:Viết gì đó|Bạn viết gì đi|Viết bài|Write something)(?:\s*[.!…]*)$|bạn đang nghĩ gì/i;
const needsApproval = /(?:bài viết (?:của bạn )?(?:đang chờ|đã được gửi để) (?:phê )?duyệt|(?:your )?post (?:is pending approval|was submitted for approval|submitted for approval))/i;
const composerTitle = /^(?:Tạo bài (?:viết|đăng)(?: mới| công khai)?|Create (?:a )?(?:new )?post)$/i;
const submitLabel = /^(?:Đăng(?: bài(?: viết)?)?|Post|Gửi để phê duyệt|Submit for approval)$/i;
const acknowledgeLabel = /^(?:OK|Đồng ý|Đã hiểu|Got it)$/i;
const mobileIdentityNotice = /(?:thiết bị di động.{0,50}xác (?:nhận|minh) danh tính|xác (?:nhận|minh) danh tính.{0,50}(?:thiết bị di động|điện thoại)|(?:mobile device|phone).{0,50}confirm your identity|confirm your identity.{0,50}(?:mobile device|phone))/i;
const editorSelector = '[contenteditable="true"],[contenteditable="plaintext-only"],textarea:not([readonly]),input[type="text"]:not([readonly])';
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
  const dialogs = page.getByRole('dialog').filter({ visible: true });
  const namedComposer = page.getByRole('dialog', { name: composerTitle })
    .or(dialogs.filter({ has: page.getByRole('heading', { name: composerTitle }) }));
  const visibleEditor = page.locator(editorSelector).filter({ visible: true });
  const dialog = namedComposer.filter({ visible: true, has: visibleEditor });
  const notice = dialogs.filter({ has: page.getByRole('button', { name: acknowledgeLabel }), hasNot: visibleEditor });
  await dialog.or(notice).first().waitFor({ state: 'visible' }).catch(() => {
    throw new ConnectorError('UI_UNEXPECTED', 'Facebook chưa mở ô soạn bài. Hãy mở group bằng cùng tài khoản và kiểm tra quyền đăng.');
  });
  if (await notice.count()) {
    const message = (await notice.first().innerText({ timeout: 3000 })).split(/\r?\n/)
      .map(line => line.trim()).filter(line => line && !acknowledgeLabel.test(line)).join(' ').slice(0, 240);
    if (mobileIdentityNotice.test(message)) {
      throw new ConnectorError('CHECKPOINT', 'Facebook yêu cầu xác nhận danh tính trên điện thoại. Mở ứng dụng Facebook của tài khoản đăng để hoàn tất xác nhận, rồi thử lại.');
    }
    throw new ConnectorError('UI_UNEXPECTED', message ? `Facebook: ${message}` : 'Facebook yêu cầu kiểm tra quyền đăng trong group.');
  }
  if (await dialog.count() !== 1) throw new ConnectorError('UI_UNEXPECTED', 'Facebook chưa hiển thị một ô soạn bài duy nhất trong group.');
  const textbox = dialog.locator(editorSelector).filter({ visible: true });
  if (await textbox.count() !== 1) throw new ConnectorError('UI_UNEXPECTED', 'Facebook hiển thị nhiều ô nhập. Hãy kiểm tra ô soạn bài trong group.');
  const readDraft = () => textbox.evaluate(el => el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement ? el.value : (el as HTMLElement).innerText);
  if (normalizeText(await readDraft())) throw new ConnectorError('PREVIEW_MISMATCH', 'Ô soạn bài đang chứa một bản nháp khác.');
  if (await textbox.evaluate(el => el.matches('textarea,input'))) await textbox.fill(text);
  else await typeComposerText(page, textbox, text.replace(/\r\n?/g, '\n'));
  const post = dialog.getByRole('button', { name: submitLabel, exact: true }).filter({ visible: true });
  await post.click({ trial: true }).catch(() => {
    throw new ConnectorError('UI_UNEXPECTED', 'Facebook chưa bật nút đăng. Hãy kiểm tra quyền đăng và các yêu cầu của group.');
  });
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
