import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { loadConfig } from '@seedingsys/config';
import { FbWebPublishConnector } from '@seedingsys/connectors-fb-web';
import { Q } from '@seedingsys/contracts';
import { CommentPreviewsController } from '../../apps/api/src/comment-previews.controller';
import { HotPostsController } from '../../apps/api/src/hot-posts.controller';
import { handleTargetBrowser } from '../../apps/worker-browser/src/handlers/target-browser';
import { createHarness } from '../helpers/harness';

const executablePath = ['C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', '/usr/bin/google-chrome', '/usr/bin/chromium'].find(existsSync);
const fb = 'https://www.facebook.com';
const group = '/groups/ca-phe/';
const privateGroup = '/groups/noi-bo/';
const fanpage = '/ca.phe';
const hot = `${group}posts/101/`;
const caption = 'Cà phê Đà Nẵng cuối tuần';
const realGroup = '/groups/ca-phe-that/';
const newPage = '/ca.phe.moi';
const person = '/ban.b';

/** Real Facebook: the timestamp link has no address until hovered and its visible text is scrambled. */
function realArticle(id: string, label: string, text: string, stats: string, owner = realGroup) {
  return `<div aria-posinset="${id}"><h3><a href="/nguoi.dang">Người đăng</a></h3>
    <a href="?__cft__[0]=AZx" aria-labelledby="t${id}" onmouseenter="this.href='${owner}posts/${id}/?__cft__[0]=AZx'"><span>S t o n s p d e r</span></a>
    <span id="t${id}" hidden>${label}</span>
    <div data-ad-rendering-role="story_message">${text}</div>${stats}
    <div role="article"><a href="?__cft__[0]=AZc" aria-labelledby="c${id}">x</a><span id="c${id}" hidden>1 giờ</span>
      <div data-ad-preview="message">Bình luận cà phê Đà Nẵng</div></div></div>`;
}

function article(href: string, text: string, stats = '', date = '2026-12-14T04:00:00Z') {
  return `<article><h3><a href="${fanpage}">Cà Phê</a></h3><a href="${href}"><time datetime="${date}">Hôm qua</time></a>
    <p data-ad-preview="message">${text}</p>${stats}</article>`;
}

describe.skipIf(!executablePath)('hot posts for comment scripts', () => {
  const writes: string[] = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (req.method !== 'GET') { writes.push(url.pathname); res.writeHead(405).end(); return; }
    if (url.pathname === '/me') { res.writeHead(302, { Location: '/profile.php?id=12345' }); res.end(); return; }
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    if (url.pathname === '/search/pages/') {
      res.end(`<main><a href="${fanpage}?ref=search">Cà Phê</a><a href="https://example.test/ca.phe">Link ngoài</a></main>`);
    } else if (url.pathname === '/search/groups/') {
      res.end(`<main><section><a href="${group}">Hội Cà Phê</a><p>Nhóm công khai</p></section>
        <section><a href="${privateGroup}">Nhóm nội bộ</a><p>Nhóm riêng tư</p></section></main>`);
    } else if (url.pathname === group) {
      res.end(`<main><h1>Hội Cà Phê</h1><p>Nhóm công khai</p><div role="feed">
        ${article(`${hot}?tracking=123`, caption, '<span aria-label="Tất cả cảm xúc: 1,2K"></span><span>25 bình luận</span><span>10 lượt chia sẻ</span>')}
        ${article(`${group}permalink/101/`, caption, '<span>10 cảm xúc</span>')}
        ${article(`${group}posts/102/`, 'Bài không khớp', '<span>999 bình luận</span>')}
        ${article(`${group}posts/103/`, caption, '<span>999 bình luận</span>', '2026-11-14T04:00:00Z')}
        ${article(`${group}posts/104/?comment_id=44`, caption, '<span>999 bình luận</span>')}
      </div></main>`);
    } else if (url.pathname === fanpage) {
      res.end(`<main><h1>Cà Phê</h1><p>Trang · Quán cà phê</p>
        ${article(`${fanpage}/posts/201`, caption, '<span>500 reactions</span>')}
        ${article('/de-xuat/posts/202', caption, '<span>9.000 reactions</span>')}
      </main>`);
    } else if (url.pathname === privateGroup) {
      res.end(`<main><h1>Nội bộ</h1><p>Nhóm riêng tư</p>${article(`${privateGroup}posts/303/`, caption, '<span>9999 cảm xúc</span>')}</main>`);
    } else if (url.pathname === realGroup) {
      res.end(`<main><h1>Cà Phê Thật</h1><span>Nhóm Công khai · 12K thành viên</span><div role="feed">
        ${realArticle('501', '3 giờ', caption, '<span aria-label="Tất cả cảm xúc: 320"></span><span>12 bình luận</span>')}
        ${realArticle('502', 'Hôm qua lúc 09:15', `Hôm nay quán mở cửa sớm <span id="more502"><div role="button" tabindex="0"
          onclick="this.parentNode.outerHTML='và có cà phê Đà Nẵng mới'">Xem thêm</div></span>`, '<span>40 bình luận</span>')}
        ${realArticle('503', '20 tháng 11', caption, '<span>999 bình luận</span>')}
      </div></main>`);
    } else if (url.pathname === newPage || url.pathname === person) {
      // Pages in the new Pages experience show no "Trang · …" label; only their profile data names the page.
      const data = url.pathname === newPage ? '{"delegate_page_id":"100714318711862"}' : '{"delegate_page_id":null}';
      res.end(`<script type="application/json">${data}</script><main><h2>Giới thiệu</h2><div role="feed">
        ${realArticle('601', '2 giờ', caption, '<div role="button" aria-label="Bình luận về bài viết của Quán, 7 bình luận"></div>', `${url.pathname}/`)}
      </div></main>`);
    } else if (url.pathname === hot) {
      res.end(`<main>${article(hot, caption)}</main>`);
    } else res.end('<main><h1>Hồ sơ B</h1></main>');
  });

  beforeAll(async () => {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  });
  afterAll(async () => {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  });

  it('finds public sources, filters and ranks their posts, and prepares the selected post for commenting', async () => {
    const harness = await createHarness({ codes: [1], start: '2026-12-15T04:00:00Z' });
    const profileRoot = mkdtempSync(join(tmpdir(), 'hot-posts-fixture-'));
    try {
      const targetId = harness.ids.targets.B1;
      await harness.db.targetAccount.update({ where: { id: targetId }, data: { connector: 'fb-web', externalId: '12345' } });
      const nodeId = (await harness.db.workerNode.findFirstOrThrow()).id;
      harness.browser.registry.addPublisher(new FbWebPublishConnector({
        baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, profilesRoot: profileRoot, headless: true,
        executablePath, enabledFormats: ['TEXT'], stepTimeoutMs: 4000, uploadTimeoutMs: 10_000, verifyMode: 'caption',
      }));
      const api = new HotPostsController(harness.db, harness.clock);
      const sourceRun = await api.create({ targetId, query: { action: 'sources', keyword: 'cà phê' } });
      await handleTargetBrowser(harness.browser, sourceRun.id, nodeId, 0);
      expect(await api.get(sourceRun.id)).toMatchObject({ status: 'DONE', result: { action: 'sources', warnings: [], sources: [
        { kind: 'page', url: fb + fanpage }, { kind: 'group', url: fb + group },
      ] } });

      const input = { targetId, query: { action: 'posts', keyword: 'ca phe da nang', days: 7,
        sources: [fb + fanpage, fb + group, fb + privateGroup, 'https://m.facebook.com/groups/CA-PHE/about'] } };
      await expect(api.create({ ...input, query: { ...input.query, sources: ['https://example.test/fb'] } })).rejects.toThrow('liên kết');
      const [first, duplicate] = await Promise.all([api.create(input), api.create(input)]);
      expect(duplicate.id).toBe(first.id);
      expect(await harness.db.outboxEvent.count({ where: { queue: Q.TargetBrowser } })).toBe(2);
      await handleTargetBrowser(harness.browser, first.id, nodeId, 0);
      const result = await api.get(first.id);
      expect(result).toMatchObject({ status: 'DONE', result: { action: 'posts', warnings: [expect.stringContaining('nhóm công khai')], posts: [
        { url: fb + hot, caption, reactions: 1200, comments: 25, shares: 10, score: 1280 },
        { url: `${fb}${fanpage}/posts/201`, reactions: 500, comments: null, shares: null, score: 500 },
      ] } });
      if (result.result?.action !== 'posts') throw new Error('Missing scanned posts');
      const preview = new CommentPreviewsController(harness.db, harness.clock, loadConfig({ DATABASE_URL: inject('pgAdminUrl') }));
      const run = await preview.create({ targetId, postUrl: result.result.posts[0].url });
      await handleTargetBrowser(harness.browser, run.id, nodeId, 0);
      expect(await preview.get(run.id)).toMatchObject({ status: 'DONE', post: { url: fb + hot, caption } });
      expect(writes).toEqual([]);

      const real = await api.create({ targetId, query: { action: 'posts', keyword: 'cà phê đà nẵng', days: 7, sources: [fb + realGroup] } });
      await handleTargetBrowser(harness.browser, real.id, nodeId, 0);
      expect(await api.get(real.id)).toMatchObject({ status: 'DONE', result: { action: 'posts', warnings: [], posts: [
        { url: `${fb}${realGroup}posts/502/`, caption: 'Hôm nay quán mở cửa sớm và có cà phê Đà Nẵng mới', comments: 40, score: 80,
          postedAt: '2026-12-14T02:15:00.000Z' },
        { url: `${fb}${realGroup}posts/501/`, reactions: 320, comments: 12, score: 344, postedAt: '2026-12-15T01:00:00.000Z' },
      ].sort((a, b) => b.score - a.score) } });

      const pages = await api.create({ targetId, query: { action: 'posts', keyword: 'cà phê', days: 7, sources: [fb + newPage, fb + person] } });
      await handleTargetBrowser(harness.browser, pages.id, nodeId, 0);
      expect(await api.get(pages.id)).toMatchObject({ status: 'DONE', result: { action: 'posts',
        warnings: [`${fb}${person} · Chưa xác nhận được đây là fanpage.`],
        posts: [{ url: expect.stringContaining(`${newPage}/posts/601`), comments: 7, score: 14, source: { kind: 'page', url: fb + newPage } }] } });

      // A user's 'hot-posts' quota counts the posts shown: 3 a day here, so the real group's 2 posts fit, then only 1 more, then none.
      const user = await harness.db.toolUser.create({ data: { username: 'lan', displayName: 'Lan', passwordHash: 'x', role: 'USER',
        tools: ['comment-scripts'], quotas: { create: { meter: 'hot-posts', period: 'DAY', limit: 3 } } } });
      await harness.db.targetAccount.update({ where: { id: targetId }, data: { ownerId: user.id } });
      const lan = { role: 'operator' as const, actor: 'user:lan', userId: user.id, tools: ['comment-scripts' as const] };
      const scan = async (keyword: string) => {
        const created = await api.create({ targetId, query: { action: 'posts', keyword, days: 7, sources: [fb + realGroup] } }, lan);
        await handleTargetBrowser(harness.browser, created.id, nodeId, 0);
        return api.get(created.id, lan);
      };
      expect(await scan('cà phê đà nẵng')).toMatchObject({ status: 'DONE', result: { posts: { length: 2 }, warnings: [] } });
      expect(await scan('cà phê')).toMatchObject({ status: 'DONE', result: { posts: [{ url: `${fb}${realGroup}posts/501/` }],
        warnings: [expect.stringMatching(/hạn mức 3 bài viết hot mỗi ngày: chỉ hiện 1\/2 bài/)] } });
      await expect(api.create({ targetId, query: { action: 'posts', keyword: 'quán', days: 7, sources: [fb + realGroup] } }, lan))
        .rejects.toMatchObject({ status: 429 });
      expect(await harness.db.toolUsage.count({ where: { userId: user.id, meter: 'hot-posts' } })).toBe(3);
      // Finding sources is not metered, and staff scans are not counted against the user.
      await expect(api.create({ targetId, query: { action: 'sources', keyword: 'cà phê' } }, lan)).resolves.toMatchObject({ id: expect.any(String) });
    } finally {
      await harness.close();
      if (profileRoot.startsWith(join(tmpdir(), 'hot-posts-fixture-'))) rmSync(profileRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
});
