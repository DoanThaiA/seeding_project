import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { GroupPostsController } from '../../apps/api/src/group-posts.controller';
import { handleGroupPost, handleGroupPostVerification } from '../../apps/worker-browser/src/handlers/group-post';
import { handleTargetBrowser } from '../../apps/worker-browser/src/handlers/target-browser';
import { FbWebPublishConnector } from '@seedingsys/connectors-fb-web';
import { GROUP_POST_KIND, GROUP_POST_VERIFY_WAIT_MS, GroupPostData, Q } from '@seedingsys/contracts';
import { accountResource, acquireLease, releaseLease, setControl } from '@seedingsys/db';
import { createHarness, type Harness } from '../helpers/harness';

const executablePath = ['C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', '/usr/bin/google-chrome', '/usr/bin/chromium'].find(existsSync);
const actor = { role: 'operator', actor: 'group-post-test' } as const;
const groupUrl = (name: string) => `https://www.facebook.com/groups/${name}/`;
const escapeHtml = (text: string) => text.replace(/[&<>"']/g,
  c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

describe.skipIf(!executablePath)('public Facebook group publishing', () => {
  let harness: Harness;
  let api: GroupPostsController;
  let targetId: string;
  let nodeId: string;
  let profileRoot: string;
  const sent: Array<{ group: string; text: string; images?: string[] }> = [];
  // live: today's Đã đăng card — scrambled relative time named by aria-labelledby, the post link appears on hover
  // ('hover') and/or in "Xem trong nhóm" ('view'), there is no <time> element, and the author link uses a numeric group id.
  // rich: emoji drawn as <img alt>, one block per line and no whitespace between blocks (innerText loses the emoji, textContent
  // joins "25%Bạn"); late: approved more than a day ago, so the label is only "15 tháng 12" and aria-describedby has the full time.
  const approved: Array<{ group: string; id: string; text: string; at: Date; author?: string; linkGroup?: string; collapsed?: boolean;
    live?: Array<'hover' | 'view'>; rich?: boolean; late?: boolean }> = [];
  const relative = (at: Date) => {
    const minutes = Math.max(0, Math.floor((Date.now() - +at) / 60_000));
    return minutes < 60 ? `${minutes} phút` : `${Math.floor(minutes / 60)} giờ`;
  };
  const richHtml = (text: string) => text.split('\n').filter(Boolean).map(line => `<div dir="auto">${escapeHtml(line)
    .replace(/\p{Extended_Pictographic}\ufe0f?/gu, emoji => `<img alt="${emoji}" src="data:," width="16" height="16">`)}</div>`).join('');
  const vnParts = (at: Date) => {
    const vn = new Date(+at + 7 * 60 * 60_000);
    const pad = (n: number) => String(n).padStart(2, '0');
    return { day: vn.getUTCDate(), month: vn.getUTCMonth() + 1, year: vn.getUTCFullYear(), time: `${pad(vn.getUTCHours())}:${pad(vn.getUTCMinutes())}` };
  };
  const stampLabel = (p: (typeof approved)[number]) => {
    if (!p.late) return `${relative(p.at)}, ${relative(p.at)} trước`;
    const { day, month } = vnParts(p.at);
    return `${day} tháng ${month}`;
  };
  const stampDescription = (p: (typeof approved)[number]) => {
    const { day, month, year, time } = vnParts(p.at);
    return `Thứ Hai, ${day} Tháng ${month}, ${year} lúc ${time}`;
  };
  const liveBody = (p: (typeof approved)[number]) => {
    if (!p.rich) return `<div data-ad-rendering-role="story_message" style="white-space: pre-wrap">${escapeHtml(p.text)}</div>`;
    const full = JSON.stringify(richHtml(p.text) + '<div role="button">Ẩn bớt</div>');
    const head = p.collapsed ? richHtml(p.text.split('\n').filter(Boolean).slice(0, 2).join('\n'))
      + `<div>…<div role="button" onclick='this.closest("[data-ad-rendering-role]").innerHTML=${escapeHtml(full)}'>Xem thêm</div></div>`
      : richHtml(p.text);
    return `<div data-ad-rendering-role="story_message">${head}</div>`;
  };
  const liveCard = (p: (typeof approved)[number]) => `
    <section><div><a href="/groups/9${p.group.length}0042/user/${p.author ?? '12345'}/?__cft__[0]=x"><span>Tác giả</span></a>
      <a href="/groups/${p.group}/my_posted_content/?__cft__[0]=x" aria-labelledby="time-${p.id}" aria-describedby="date-${p.id}"
        ${p.live!.includes('hover') ? `onmouseover="this.href='/groups/${p.group}/posts/${p.id}/?__cft__[0]=x'"` : ''}
        >${[...'tdoesnSpro'].map(c => `<span>${c}&#x34f;</span>`).join('')}</a>
      <span id="time-${p.id}" hidden>${stampLabel(p)}</span><span id="date-${p.id}" hidden>${stampDescription(p)}</span></div>
      ${liveBody(p)}
      ${p.live!.includes('view') ? `<a aria-label="Xem trong nhóm" href="/groups/${p.group}/?multi_permalinks=${p.id}&__cft__[0]=x">Xem trong nhóm</a>` : ''}
    </section>`;
  const searches: string[] = [];
  const server = createServer(async (req, res) => {
    if (req.url === '/me') { res.writeHead(302, { Location: '/profile.php?id=12345' }); res.end(); return; }
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (url.pathname === '/search/groups/') {
      const keyword = url.searchParams.get('q') ?? '';
      searches.push(keyword);
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(keyword === 'không có nhóm' ? '<main><p>Không tìm thấy kết quả</p></main>' : `<main>
        <section><div><a href="/groups/cong-dong/?ref=search">Cộng đồng Đà Nẵng</a></div><div>Công khai · 2,5K thành viên</div></section>
        <section><a href="https://m.facebook.com/groups/CONG-DONG/">Cộng đồng Đà Nẵng</a><p>Nhóm công khai</p></section>
        <section><a href="/groups/noi-bo/">Nhóm nội bộ</a><p>Nhóm riêng tư · 50 thành viên</p><p>Nhóm công khai</p></section>
        <section><a href="/groups/chua-ro/">Chưa rõ loại nhóm</a><p>50 thành viên</p></section>
        <section><a href="https://example.test/groups/ngoai/">Liên kết ngoài</a><p>Nhóm công khai</p></section>
        <section><a href="/groups/12345/">Public recipes</a><p>Public group · 123 members</p></section>
      </main>`);
      return;
    }
    const group = /^\/groups\/(\w+)\//.exec(req.url ?? '')?.[1];
    if (!group) { res.end('<h1>Hồ sơ B</h1>'); return; }
    if (req.method === 'POST') {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      const text = Buffer.concat(chunks).toString('utf8');
      const images = req.headers['x-images'] ? String(req.headers['x-images']).split(',') : [];
      sent.push({ group, text, ...(images.length && { images }) });
      if (group === 'silent_success') approved.push({ group, id: '463', text, at: new Date(), collapsed: true });
      res.end('ok');
      return;
    }
    if (group === 'redirect') { res.writeHead(302, { Location: '/groups/public/' }); res.end(); return; }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    if (url.pathname.replace(/\/$/, '').endsWith('/my_posted_content')) {
      const cards = approved.filter(p => p.group === group).map(p => p.live ? liveCard(p) : `
        <section><header><a href="/groups/${p.group}/user/${p.author ?? '12345'}/">Tác giả</a>
          <a href="/groups/${p.linkGroup ?? p.group}/posts/${p.id}/?tracking=verified">
            <time datetime="${p.at.toISOString()}">Vừa xong</time></a></header>
          <div data-ad-rendering-role="story_message" style="white-space: pre-wrap" data-caption="${escapeHtml(p.text)}"
            >${escapeHtml(p.collapsed ? p.text.slice(0, 55) + '… ' : p.text)}${p.collapsed
              ? '<button onclick="this.parentElement.textContent=this.parentElement.dataset.caption">Xem thêm</button>' : ''}</div></section>`).join('');
      res.end('<main><h1>Nội dung của bạn</h1>' + (cards || '<p>Chưa có bài đã đăng</p>') + '</main>');
      return;
    }
    if (group === 'identity_required') {
      res.end(`<!doctype html><main><p>Nhóm công khai</p>
        <button onclick="document.querySelector('dialog').showModal()">Bạn viết gì đi...</button>
        <dialog><h2>Mở Facebook trên thiết bị di động để xác nhận danh tính của bạn</h2>
        <p>Một số hành động đã bị hạn chế do có hoạt động bất thường.</p><button>OK</button></dialog></main>`);
      return;
    }
    res.end(`<!doctype html><main><h1>Group ${group}</h1><p>${group === 'private' ? 'Nhóm riêng tư' : 'Nhóm công khai'}</p>
      <button onclick="document.querySelector('dialog').showModal()">Bạn viết gì đi...</button>
      <dialog aria-label="Tạo bài viết"><div role="textbox" contenteditable="true" style="min-height:30px"></div>
      <div id="photos"></div><div aria-label="Ảnh/video" role="button" onclick="addPhotos()">🖼</div>
      <button onclick="submit()">Đăng</button></dialog><div id="receipt" role="status"></div></main>
      <script>let files = [];
      function addPhotos() {
        const input = Object.assign(document.createElement('input'), { type: 'file', multiple: true, accept: 'image/*,image/heif,image/heic' });
        input.style.display = 'none';
        input.onchange = () => { files = Array.from(input.files);
          const post = Array.from(document.querySelectorAll('dialog button')).find(button => button.textContent === 'Đăng');
          post.disabled = true;
          setTimeout(() => { post.disabled = false;
            document.querySelector('#photos').innerHTML = files.slice(0, 5).map(() => '<img width="120" height="120" src="data:image/gif;base64,R0lGODlhAQABAAAAACw=">').join('')
              + (files.length > 5 ? '<span>+' + (files.length - 4) + '</span>' : ''); }, 300); };
        document.querySelector('dialog').append(input);
      }
      async function submit() {
        await fetch(location.pathname, { method:'POST', body: document.querySelector('[role=textbox]').innerText,
          headers: files.length ? { 'x-images': files.map(file => file.name + ':' + file.size).join(',') } : {} });
        document.querySelector('dialog').close();
        document.querySelector('#receipt').innerHTML = ${JSON.stringify(group === 'pending' ? 'Bài viết của bạn đang chờ quản trị viên phê duyệt'
          : group === 'silent_success' ? ''
          : `<a href="/groups/${group === 'unknown' ? 'different' : group}/posts/123/">Xem bài viết</a>`)};
      }</script>`);
  });

  beforeAll(async () => {
    await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  });
  afterAll(async () => {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  });
  beforeEach(async () => {
    sent.length = 0;
    approved.length = 0;
    searches.length = 0;
    harness = await createHarness({ codes: [1] });
    api = new GroupPostsController(harness.db, harness.clock, harness.browser.store);
    targetId = harness.ids.targets.B1;
    await harness.db.targetAccount.update({ where: { id: targetId }, data: { connector: 'fb-web', externalId: '12345' } });
    nodeId = (await harness.db.workerNode.findFirstOrThrow()).id;
    profileRoot = mkdtempSync(join(tmpdir(), 'group-post-fixture-'));
    harness.browser.registry.addPublisher(new FbWebPublishConnector({
      baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, profilesRoot: profileRoot, headless: true,
      executablePath, enabledFormats: ['TEXT'], stepTimeoutMs: 4_000, uploadTimeoutMs: 10_000, verifyMode: 'caption',
    }));
  });
  afterEach(async () => {
    await harness?.close();
    if (profileRoot) rmSync(profileRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it('normalizes and deduplicates links and does not enqueue duplicate requests', async () => {
    const input = { targetId, requestId: 'a'.repeat(32), text: 'Mở đầu\n\nNội dung – tiếng Việt 😀',
      groupUrls: [groupUrl('public'), 'https://m.facebook.com/groups/PUBLIC/about?ref=share', groupUrl('pending'), groupUrl('private'), groupUrl('redirect')] };
    await expect(api.start({ ...input, groupUrls: [...input.groupUrls, 'https://facebook.com.evil.example/groups/public'] }, actor)).rejects.toThrow(/Liên kết số 6/);
    await expect(Promise.all([api.start(input, actor), api.start(input, actor)])).resolves.toEqual([{ count: 4, scheduledAt: [null, null, null, null] }, { count: 4, scheduledAt: [null, null, null, null] }]);
    expect(await harness.db.outboxEvent.count({ where: { queue: Q.GroupPost } })).toBe(4);
    await expect(api.start({ ...input, text: 'Nội dung khác' }, actor)).rejects.toThrow(/đã được dùng/);

    const { runs } = await api.list();
    for (const run of runs) await handleGroupPost(harness.browser, run.id, nodeId, 0);
    const results = Object.fromEntries((await api.list()).runs.map(run => [run.groupUrl, run]));
    expect(sent.sort((a, b) => a.group.localeCompare(b.group)), JSON.stringify(results)).toEqual([
      { group: 'pending', text: input.text }, { group: 'public', text: input.text },
    ]);
    expect(results[groupUrl('public')]).toMatchObject({ status: 'POSTED', permalink: groupUrl('public') + 'posts/123/' });
    expect(results[groupUrl('pending')].status).toBe('PENDING_APPROVAL');
    expect(results[groupUrl('private')].status).toBe('FAILED');
    expect(results[groupUrl('redirect')].status).toBe('FAILED');
  });

  it('uploads photos to the shared store and attaches them in order, checking each file first', async () => {
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('ảnh thứ nhất')]);
    const jpg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('ảnh thứ hai, dài hơn')]);
    await expect(new GroupPostsController(harness.db, harness.clock).uploadImages([{ originalname: 'a.png', buffer: png }]))
      .rejects.toThrow(/chưa cấu hình kho ảnh Cloudflare/);
    await expect(api.uploadImages([{ originalname: 'ghi-chu.txt', buffer: Buffer.from('không phải ảnh, chỉ là chữ') }])).rejects.toThrow(/ghi-chu.txt/);
    await expect(api.uploadImages([])).rejects.toThrow(/ít nhất một ảnh/);
    const images = await api.uploadImages([{ originalname: 'a.png', buffer: png }, { originalname: 'b.jpg', buffer: jpg }]);
    expect(images.map(image => [image.key.split('.').pop(), image.mime, image.size])).toEqual([['png', 'image/png', png.length], ['jpg', 'image/jpeg', jpg.length]]);
    expect(await harness.browser.store.get(images[1].key)).toEqual(jpg);
    expect(await api.uploadImages([{ originalname: 'lai.png', buffer: png }])).toEqual([images[0]]);
    await expect(api.start({ targetId, requestId: 'f'.repeat(32), text: 'Ảnh lạ', groupUrls: [groupUrl('public')],
      images: [{ ...images[0], key: images[0].key.replace('.png', '.jpg') }] }, actor)).rejects.toThrow();
    const missing = { key: `group-posts/${'0'.repeat(64)}.png`, mime: 'image/png', size: 10, checksum: '0'.repeat(64) };
    await expect(api.start({ targetId, requestId: 'f'.repeat(32), text: 'Ảnh chưa tải', groupUrls: [groupUrl('public')], images: [missing] }, actor))
      .rejects.toThrow(/chưa tải lên xong/);

    const text = 'Bài có hai ảnh';
    await api.start({ targetId, requestId: 'c'.repeat(32), text, groupUrls: [groupUrl('public'), groupUrl('pending')], images }, actor);
    await expect(api.start({ targetId, requestId: 'c'.repeat(32), text, groupUrls: [groupUrl('public'), groupUrl('pending')],
      images: [images[1], images[0]] }, actor)).rejects.toThrow(/đã được dùng/);
    const runs = (await api.list()).runs;
    expect(runs.map(run => run.images)).toEqual([2, 2]);
    // The photo for the second group is altered in the store: that post fails before anything is sent.
    await handleGroupPost(harness.browser, runs.find(run => run.groupUrl === groupUrl('public'))!.id, nodeId, 0);
    await harness.browser.store.put(images[0].key, Buffer.concat([png, Buffer.from('!')]), 'image/png');
    await handleGroupPost(harness.browser, runs.find(run => run.groupUrl === groupUrl('pending'))!.id, nodeId, 0);
    expect(sent).toEqual([{ group: 'public', text, images: [`anh-1.png:${png.length}`, `anh-2.jpg:${jpg.length}`] }]);
    const after = Object.fromEntries((await api.list()).runs.map(run => [run.groupUrl, run]));
    expect(after[groupUrl('public')]).toMatchObject({ status: 'POSTED', images: 2 });
    expect(after[groupUrl('pending')]).toMatchObject({ status: 'FAILED', message: 'Ảnh 1 trong kho đã thay đổi.' });
  });

  it('reports a Facebook identity prompt before submitting anything', async () => {
    await api.start({ targetId, requestId: 'd'.repeat(32), text: 'Không gửi khi Facebook yêu cầu xác minh',
      groupUrls: [groupUrl('identity_required')] }, actor);
    const [run] = (await api.list()).runs;
    await handleGroupPost(harness.browser, run.id, nodeId, 0);
    expect((await api.list()).runs[0]).toMatchObject({ status: 'FAILED', message: expect.stringContaining('xác nhận danh tính trên điện thoại') });
    expect(sent).toHaveLength(0);
  });

  it('defers under the account lease and never resubmits an unverified send', async () => {
    await api.start({ targetId, requestId: 'b'.repeat(32), text: 'Kiểm tra kết quả không rõ', groupUrls: [groupUrl('unknown')] }, actor);
    const run = await harness.db.targetBrowserRun.findFirstOrThrow({ where: { kind: GROUP_POST_KIND } });
    const lease = await acquireLease(harness.db, { resource: accountResource(targetId), holder: 'busy', now: harness.clock.now(), ttlMs: 60_000 });
    try {
      await expect(handleGroupPost(harness.browser, run.id, nodeId, 0)).rejects.toThrow(/đang bận/);
    } finally {
      await releaseLease(harness.db, lease!, harness.clock.now());
    }
    await handleGroupPost(harness.browser, run.id, nodeId, 1);
    await handleGroupPost(harness.browser, run.id, nodeId, 2);
    expect(sent).toHaveLength(1);
    expect((await api.list()).runs[0]).toMatchObject({ status: 'PENDING_APPROVAL', message: expect.stringContaining('Chưa có liên kết') });
    await expect(api.confirm(run.id, { status: 'POSTED', permalink: groupUrl('other') + 'posts/123/' }, actor)).rejects.toThrow(/đúng group/);
    await expect(api.confirm(run.id, { status: 'PENDING_APPROVAL' }, actor)).rejects.toThrow(/đổi trạng thái/);
    await expect(api.confirm(run.id, { status: 'POSTED', permalink: groupUrl('unknown') + 'permalink/123/?ref=share' }, actor))
      .resolves.toEqual({ status: 'POSTED' });
    expect((await api.list()).runs[0]).toMatchObject({ status: 'POSTED', permalink: groupUrl('unknown') + 'permalink/123/' });
    await expect(api.confirm(run.id, { status: 'FAILED' }, actor)).rejects.toThrow(/đổi trạng thái/);
    await handleGroupPost(harness.browser, run.id, nodeId, 3);
    expect(sent).toHaveLength(1);
  });

  it('reads the just-published post from the approved list when Facebook omits a confirmation link', async () => {
    const text = 'Nguyên văn bài dùng để xác nhận ở mục Đã đăng, có phần dài hơn đoạn Facebook thu gọn.\nDòng hai.';
    await api.start({ targetId, requestId: 'e'.repeat(32), text, groupUrls: [groupUrl('silent_success')] }, actor);
    const [run] = (await api.list()).runs;
    await handleGroupPost(harness.browser, run.id, nodeId, 0);
    expect((await api.list()).runs[0]).toMatchObject({ status: 'POSTED', permalink: groupUrl('silent_success') + 'posts/463/' });
    expect(sent).toEqual([{ group: 'silent_success', text }]);
  });

  it('rechecks a pending post, ignores stale and unrelated receipts, and saves the approved link without posting again', async () => {
    const text = 'Một bài đã gửi, Facebook duyệt sau. Nội dung phải khớp nguyên văn trước khi lưu đúng liên kết.';
    await api.start({ targetId, requestId: 'f'.repeat(32), text, groupUrls: [groupUrl('pending')] }, actor);
    const [run] = (await api.list()).runs;
    await handleGroupPost(harness.browser, run.id, nodeId, 0);
    const verify = async () => {
      await api.verify(run.id);
      const row = await harness.db.targetBrowserRun.findUniqueOrThrow({ where: { id: run.id } });
      const { verification } = GroupPostData.parse(row.results);
      expect(verification).toBeDefined();
      return verification!.id;
    };
    const first = await verify();
    expect(await verify()).toBe(first);
    expect(await harness.db.outboxEvent.count({ where: { queue: Q.GroupPost } })).toBe(2);
    expect((await api.list()).runs[0]).toMatchObject({ status: 'PENDING_APPROVAL', checking: true });
    const at = harness.clock.now();
    approved.push(
      { group: 'pending', id: '520', at, text, author: '54321' },
      { group: 'pending', id: '521', at, text, linkGroup: 'other' },
      { group: 'pending', id: '522', at: new Date(+at - 10 * 60_000), text },
      { group: 'pending', id: '523', at, text: text + ' Nội dung khác.' },
    );
    await handleGroupPostVerification(harness.browser, run.id, first, nodeId, 0);
    expect((await api.list()).runs[0]).toMatchObject({ status: 'PENDING_APPROVAL', checking: false, permalink: undefined });
    harness.advance(GROUP_POST_VERIFY_WAIT_MS);
    const second = await verify();
    approved.push({ group: 'pending', id: '567', at, text, collapsed: true },
      { group: 'pending', id: '568', at, text });
    await handleGroupPostVerification(harness.browser, run.id, first, nodeId, 0);
    expect((await api.list()).runs[0]).toMatchObject({ status: 'PENDING_APPROVAL', checking: true });
    await handleGroupPostVerification(harness.browser, run.id, second, nodeId, 0);
    expect((await api.list()).runs[0]).toMatchObject({ status: 'PENDING_APPROVAL', checking: false, permalink: undefined });
    approved.pop();
    await handleGroupPostVerification(harness.browser, run.id, await verify(), nodeId, 0);
    expect((await api.list()).runs[0]).toMatchObject({ status: 'POSTED', checking: false, permalink: groupUrl('pending') + 'posts/567/' });
    expect(sent).toEqual([{ group: 'pending', text }]);
  });

  describe('live Đã đăng layout (scrambled time, link only on hover or in "Xem trong nhóm")', () => {
    const pendingRun = async (requestId: string, text: string) => {
      await api.start({ targetId, requestId, text, groupUrls: [groupUrl('pending')] }, actor);
      const [run] = (await api.list()).runs;
      await handleGroupPost(harness.browser, run.id, nodeId, 0);
      expect((await api.list()).runs[0]).toMatchObject({ status: 'PENDING_APPROVAL', permalink: undefined });
      return run.id;
    };
    const verify = async (runId: string) => {
      await api.verify(runId);
      const row = await harness.db.targetBrowserRun.findUniqueOrThrow({ where: { id: runId } });
      await handleGroupPostVerification(harness.browser, runId, GroupPostData.parse(row.results).verification!.id, nodeId, 0);
      return (await api.list()).runs[0];
    };

    it('hovers the timestamp named by aria-labelledby and skips a copy posted hours earlier', async () => {
      const text = 'Bài theo giao diện Đã đăng hiện tại: giờ đăng bị xáo chữ, liên kết chỉ hiện khi rê chuột vào giờ đăng.';
      const runId = await pendingRun('a'.repeat(32), text);
      const at = harness.clock.now();
      approved.push({ group: 'pending', id: '610', at: new Date(+at - 3 * 60 * 60_000), text, live: ['hover', 'view'] },
        { group: 'pending', id: '611', at, text, live: ['hover'] });
      expect(await verify(runId)).toMatchObject({ status: 'POSTED', permalink: groupUrl('pending') + 'posts/611/' });
      expect(sent).toEqual([{ group: 'pending', text }]);
    });

    it('matches a post with emoji images and joined paragraphs that an admin approved two days after it was sent', async () => {
      const text = '🔥 TUYỂN KOC: HOA HỒNG LÊN TỚI 25%!\n\nBạn làm review, quay video hay livestream? Về team ngay! 🤝\n'
        + '💰 Hoa hồng cho KOC lên tới 25%\n✨ Hàng chất, giá tốt, làm việc trực tiếp không qua trung gian.';
      const runId = await pendingRun('c'.repeat(32), text);
      const sentAt = harness.clock.now();
      harness.advance(2 * 24 * 60 * 60_000);
      approved.push(
        { group: 'pending', id: '639', at: new Date(+sentAt - 24 * 60 * 60_000), text, live: ['view'], rich: true, late: true },
        { group: 'pending', id: '640', at: new Date(+sentAt + 26 * 60 * 60_000), text, live: ['view'], rich: true, collapsed: true, late: true },
      );
      expect(await verify(runId)).toMatchObject({ status: 'POSTED', permalink: groupUrl('pending') + 'posts/640/' });
      expect(sent).toEqual([{ group: 'pending', text }]);
    });

    it('skips a post already linked to another send of the same text to the group', async () => {
      const text = 'Cùng một nội dung gửi hai lần vào một group: mỗi lượt gửi chỉ được nhận một bài, bài đã gán cho lượt kia thì bỏ qua.';
      const first = await pendingRun('d'.repeat(32), text);
      await api.start({ targetId, requestId: 'e'.repeat(32), text, groupUrls: [groupUrl('pending')] }, actor);
      const second = (await api.list()).runs.find(run => run.id !== first)!.id;
      await handleGroupPost(harness.browser, second, nodeId, 0);
      await api.confirm(second, { status: 'POSTED', permalink: groupUrl('pending') + 'posts/650/' }, actor);
      const at = harness.clock.now();
      approved.push({ group: 'pending', id: '650', at, text, live: ['view'] }, { group: 'pending', id: '651', at, text, live: ['view'] });
      await verify(first);
      expect((await api.list()).runs.find(run => run.id === first)).toMatchObject({ status: 'POSTED', permalink: groupUrl('pending') + 'posts/651/' });
    });

    it('takes the post id from "Xem trong nhóm" when the timestamp keeps its placeholder link', async () => {
      const text = 'Bài theo giao diện Đã đăng hiện tại: chỉ nút Xem trong nhóm mang mã bài viết, mốc giờ không đổi khi rê chuột.';
      const runId = await pendingRun('b'.repeat(32), text);
      approved.push({ group: 'pending', id: '612', at: harness.clock.now(), text, live: ['view'] });
      expect(await verify(runId)).toMatchObject({ status: 'POSTED', permalink: groupUrl('pending') + 'posts/612/' });
    });
  });

  it('honors a pause applied after enqueue and recovers an interrupted commit without posting', async () => {
    await api.start({ targetId, requestId: 'c'.repeat(32), text: 'Chưa gửi', groupUrls: [groupUrl('public'), groupUrl('pending')] }, actor);
    const [paused, interrupted] = (await api.list()).runs;
    await harness.db.targetBrowserRun.update({ where: { id: interrupted.id }, data: { status: 'COMMITTING' } });
    await setControl(harness.db, 'TARGET', targetId, true, actor.actor);
    await handleGroupPost(harness.browser, paused.id, nodeId, 0);
    await handleGroupPost(harness.browser, interrupted.id, nodeId, 1);
    expect((await api.list()).runs).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: paused.id, status: 'FAILED' }), expect.objectContaining({ id: interrupted.id, status: 'UNKNOWN' }),
    ]));
    expect(sent).toHaveLength(0);
  });

  it('finds unique public group links from the keyword without sending any post', async () => {
    const keyword = 'Đà Nẵng & hội nhóm';
    const run = await api.search({ targetId, keyword: ` ${keyword} ` });
    await expect(api.search({ targetId, keyword })).resolves.toEqual(run);
    expect(await harness.db.outboxEvent.count({ where: { queue: Q.TargetBrowser } })).toBe(1);
    await handleTargetBrowser(harness.browser, run.id, nodeId, 0);
    await expect(api.searchResult(run.id)).resolves.toEqual({ status: 'DONE', message: null, groups: [
      { name: 'Cộng đồng Đà Nẵng', url: groupUrl('cong-dong') }, { name: 'Public recipes', url: groupUrl('12345') },
    ] });
    expect(searches).toEqual([keyword]);
    expect(sent).toHaveLength(0);
    expect(await harness.db.outboxEvent.count({ where: { queue: Q.GroupPost } })).toBe(0);
  });

  it('returns an empty list when Facebook shows no matches', async () => {
    const run = await api.search({ targetId, keyword: 'không có nhóm' });
    await handleTargetBrowser(harness.browser, run.id, nodeId, 0);
    await expect(api.searchResult(run.id)).resolves.toEqual({ status: 'DONE', message: null, groups: [] });
  });
});
