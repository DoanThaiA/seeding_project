import type { Locator, Page } from 'playwright-core';
import { ConnectorError } from '@seedingsys/connectors-core';
import type { GroupPostReceipt } from '@seedingsys/contracts';
import { facebookGroupUrl } from '@seedingsys/domain';
import { typeComposerText } from './composer';
import { findPublishedGroupPost, groupPostCards, groupPostPermalink } from './group-post-receipt';

const publicGroup = /^(?:Nhóm công khai|Public group)(?:\s*[·•].*)?$/i;
const privateGroup = /^(?:Nhóm riêng tư|Private group)(?:\s*[·•].*)?$/i;
const openComposer = /^(?:Viết gì đó|Bạn viết gì đi|Viết bài|Write something)(?:\s*[.!…]*)$|bạn đang nghĩ gì|what['’]s on your mind/i;
const needsApproval = /(?:bài viết (?:của bạn )?(?:đang chờ|đã được gửi để) (?:quản trị viên )?(?:phê )?duyệt|(?:your )?post (?:is pending approval|was submitted for approval|submitted for approval))/i;
const composerTitle = /^(?:Tạo bài (?:viết|đăng)(?: mới| công khai)?|Create (?:a )?(?:new )?post)$/i;
const submitLabel = /^(?:Đăng(?: bài(?: viết)?)?|Post|Gửi để phê duyệt|Submit for approval)$/i;
const acknowledgeLabel = /^(?:OK|Đồng ý|Đã hiểu|Got it)$/i;
const mobileIdentityNotice = /(?:thiết bị di động.{0,50}xác (?:nhận|minh) danh tính|xác (?:nhận|minh) danh tính.{0,50}(?:thiết bị di động|điện thoại)|(?:mobile device|phone).{0,50}confirm your identity|confirm your identity.{0,50}(?:mobile device|phone))/i;
const editorSelector = '[contenteditable="true"],[contenteditable="plaintext-only"],textarea:not([readonly]),input[type="text"]:not([readonly])';
const addPhotoLabel = /^(?:Ảnh\/video|Ảnh|Photo\/video|Photo)$/i;
const normalizeText = (text: string) => text.normalize('NFC').replace(/\r\n?/g, '\n').replace(/\u00a0/g, ' ').trim();

type ImageFile = { name: string; mimeType: string; buffer: Buffer };

/** Photos shown in the composer: large thumbnails, plus the "+N" Facebook puts over the 5th tile when there are more than 5. */
// No named functions inside: tsx would add __name() helpers that do not exist in the page.
const composerPhotos = (dialog: Locator) => dialog.evaluate(root => {
  let tiles = 0;
  for (const image of Array.from(root.querySelectorAll('img'))) {
    const box = image.getBoundingClientRect();
    if (box.width >= 60 && box.height >= 60) tiles++;
  }
  let more = 0;
  for (const element of Array.from(root.querySelectorAll('div,span'))) {
    const match = element.children.length === 0 && /^\+(\d{1,3})$/.exec((element.textContent ?? '').trim());
    if (match) more = Number(match[1]);
  }
  return more ? tiles - 1 + more : tiles;
});

/** Attach the photos in one go (that keeps their order) and wait until Facebook shows every one of them. */
async function attachImages(page: Page, dialog: Locator, images: ImageFile[], timeoutMs: number) {
  const before = await composerPhotos(dialog);
  const input = dialog.locator('input[type="file"]').filter({ hasNot: page.locator('[accept^="video"]') });
  if (!await input.count()) {
    const add = dialog.getByRole('button', { name: addPhotoLabel }).or(dialog.getByLabel(addPhotoLabel)).filter({ visible: true }).first();
    await add.click({ timeout: 10_000 }).catch(() => {
      throw new ConnectorError('UI_UNEXPECTED', 'Facebook chưa hiện nút thêm ảnh trong ô soạn bài của group.');
    });
    await input.first().waitFor({ state: 'attached', timeout: 10_000 }).catch(() => {
      throw new ConnectorError('UI_UNEXPECTED', 'Facebook chưa mở chỗ chọn ảnh trong ô soạn bài.');
    });
  }
  const field = input.first();
  if (images.length > 1 && !await field.evaluate(el => (el as HTMLInputElement).multiple)) {
    throw new ConnectorError('UI_UNEXPECTED', 'Ô chọn ảnh của group chỉ nhận một ảnh mỗi lần.');
  }
  await field.setInputFiles(images);
  const deadline = Date.now() + timeoutMs;
  let shown = before;
  while (Date.now() < deadline) {
    shown = await composerPhotos(dialog);
    if (shown - before >= images.length) return;
    await page.waitForTimeout(400);
  }
  throw new ConnectorError('UI_UNEXPECTED', `Facebook mới nhận ${Math.max(0, shown - before)}/${images.length} ảnh. Chưa gửi bài.`);
}

export async function postToGroup(page: Page, baseUrl: string, group: URL, text: string, identity: string,
  checkSession: () => Promise<void>, beforeSubmit: () => Promise<void>, images: ImageFile[] = []): Promise<GroupPostReceipt> {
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

  const postLink = (href: string) => groupPostPermalink(href, page.url(), group, paths);
  const notices = page.getByRole('status').or(page.getByRole('alert')).or(page.getByRole('dialog')).filter({ visible: true });
  const pending = notices.filter({ hasText: needsApproval });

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
  if (images.length) await attachImages(page, dialog, images, 30_000 + images.length * 10_000);
  const post = dialog.getByRole('button', { name: submitLabel, exact: true }).filter({ visible: true });
  // The post button stays disabled while photos upload.
  const ready = Date.now() + (images.length ? 60_000 : 0);
  while (images.length && Date.now() < ready && !await post.isEnabled().catch(() => false)) await page.waitForTimeout(500);
  await post.click({ trial: true }).catch(() => {
    throw new ConnectorError('UI_UNEXPECTED', 'Facebook chưa bật nút đăng. Hãy kiểm tra quyền đăng và các yêu cầu của group.');
  });
  await checkSession();
  if (!inGroup() || normalizeText(await readDraft()) !== normalizeText(text)) {
    throw new ConnectorError('PREVIEW_MISMATCH', 'Group hoặc nội dung trong ô soạn bài đã thay đổi.');
  }
  const existing = new Set((await page.locator('a[href*="/groups/"]').evaluateAll(links => links.map(link => link.getAttribute('href') ?? '')))
    .flatMap(href => postLink(href)?.id ?? []));
  const alreadyPending = await pending.count() > 0;

  await beforeSubmit();
  const submittedAt = Date.now();
  await post.click({ timeout: 10_000 });

  const receipt = notices.getByRole('link', { name: /^(?:Xem bài viết|View post|See post)$/i }).filter({ visible: true });
  const deadline = Date.now() + 7000;
  let composerClosed = false;
  do {
    const toastLinks = await receipt.evaluateAll(links => links.map(link => link.getAttribute('href') ?? ''));
    const shown = new Map(toastLinks.flatMap(href => {
      const link = postLink(href);
      return link && !existing.has(link.id) ? [[link.id, link.permalink] as const] : [];
    }));
    if (shown.size === 1) return { status: 'POSTED', permalink: [...shown.values()][0] };
    if (!alreadyPending && await pending.count()) return { status: 'PENDING_APPROVAL', approvalConfirmed: true };

    composerClosed = !await dialog.count();
    if (composerClosed && inGroup()) {
      const matches = await groupPostCards(page, group, text, identity, paths, existing);
      for (const [id, permalink] of matches) shown.set(id, permalink);
      if (shown.size === 1) return { status: 'POSTED', permalink: [...shown.values()][0] };
    }
    await page.waitForTimeout(400);
  } while (Date.now() < deadline);
  if (composerClosed) {
    // Facebook sometimes publishes the post without a link in the confirmation message.
    const permalink = await findPublishedGroupPost(page, baseUrl, group, text, identity,
      { from: new Date(submittedAt - 1000), to: new Date() }, checkSession, paths, existing).catch(() => null);
    if (permalink) return { status: 'POSTED', permalink };
  }
  return { status: 'PENDING_APPROVAL', approvalConfirmed: false };
}
