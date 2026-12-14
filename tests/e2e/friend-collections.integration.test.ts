import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FriendCollectionsController } from '../../apps/api/src/friend-collections.controller';
import { handleTargetBrowser } from '../../apps/worker-browser/src/handlers/target-browser';
import { FbPublicReadConnector } from '@seedingsys/connectors-fb-web';
import { Q } from '@seedingsys/contracts';
import { accountResource, acquireLease, releaseLease } from '@seedingsys/db';
import { createHarness, type Harness } from '../helpers/harness';

const executablePath = ['C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', '/usr/bin/google-chrome', '/usr/bin/chromium'].find(existsSync);
const actor = { role: 'admin', actor: 'friend-collection-test' } as const;
const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0x8AAAAASUVORK5CYII=', 'base64');
const link = (id: string) => '/profile.php?id=' + id;
const card = (id: string, name: string) => `<div><a href="${link(id)}"><img src="/sample.png" alt=""></a><a href="${link(id)}">${name}</a></div>`;
const aboutFields = {
  overview: ['Tổng quan', 'Thông tin tổng quan'],
  work_and_education: ['Đại học', 'Đại học Mẫu'],
  places: ['Nơi từng sống', 'Thành phố mẫu'],
  contact_and_basic_info: ['Ngày sinh', 'Ngày 12 tháng 6'],
  family_and_relationships: ['Mối quan hệ', 'Độc thân'],
  details: ['Tên khác', 'Lan Mẫu'],
  life_events: ['Sự kiện trong đời', 'Sự kiện mẫu', 'Chi tiết mở rộng'],
} as const;

describe.skipIf(!executablePath)('separate friend collection', () => {
  let harness: Harness;
  let controller: FriendCollectionsController;
  let profileDir: string;
  let targetId: string;
  const requests: string[] = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url!, 'http://localhost');
    requests.push(req.url!);
    if (url.pathname === '/me') { res.writeHead(302, { Location: link('9000') }); return res.end(); }
    if (url.pathname === '/people/Mau/3000/friends') {
      res.writeHead(302, { Location: link('3000') + '&sk=friends' });
      return res.end();
    }
    if (url.pathname === '/sample.png') { res.writeHead(200, { 'Content-Type': 'image/png' }); return res.end(image); }
    const id = url.searchParams.get('id') ?? '';
    const section = url.searchParams.get('sk');
    if (id === '2002' && section === 'friends') {
      res.writeHead(302, { Location: link('3000') + '&sk=friends' });
      return res.end();
    }
    let body = '<h1>Hồ sơ B</h1>';
    if (section === 'friends') {
      body = id === '2000' ? `<section><h2>Bạn chung</h2>${card('1001', 'Lan')}</section>`
        : id === '2001' ? '<section><h2>Bạn bè</h2><p>Không có bạn bè nào để hiển thị</p></section>'
        : `<section><h2>Bạn bè</h2>${card('1001', 'Lan')}${card('1001', 'Lan')}
          <div id="lazy" style="height:1100px"></div><h2>Gợi ý kết bạn</h2>${card('1009', 'Gợi ý')}</section>
          <script>addEventListener('scroll', () => { if (window.scrollY > 100) document.getElementById('lazy').innerHTML =
            ${JSON.stringify('<div><img src="/sample.png"><a href="' + link('1002') + '">Minh</a></div>' + card('1003', 'An') + '<p>Không còn bạn bè</p>')}; }, { once: true })</script>`;
    } else if (id === '1001' && section?.startsWith('about')) {
      const key = (section === 'about' ? 'overview' : section.slice('about_'.length)) as keyof typeof aboutFields;
      const [label, value, extra] = aboutFields[key] ?? [];
      const tabs = Object.entries(aboutFields).map(([tab, [title]]) =>
        `<a role="tab" href="${link(id)}&amp;sk=about_${tab}" aria-selected="${tab === key}">${title}</a>`).join('');
      body = `<h1>Hồ sơ ${id}</h1><nav>${tabs}</nav><section><h2>${label}</h2><p>${value}</p>
        ${extra ? `<button onclick="document.getElementById('extra').hidden=false;this.hidden=true">Xem thêm</button>
        <p id="extra" hidden>${extra}</p>` : ''}</section>`;
    } else if (id === '1002' && (section === 'about' || section === 'directory_personal_details')) {
      body = `<article><h2>Giới thiệu</h2><div>
        <a role="tab" aria-selected="${section !== 'about'}" href="${link(id)}&amp;sk=directory_personal_details">Thông tin cá nhân</a>
        <a role="tab" href="${link(id)}&amp;sk=about_life_events">Sự kiện trong đời</a>
        </div><div><section><h2>Giới tính</h2><p>Nữ</p></section><section><h2>Quê quán</h2><p>Đà Nẵng</p></section></div>
        </article><section><h2>Hồ sơ gợi ý</h2><p>Dữ liệu người khác</p></section>`;
    } else if (id === '1002' && section === 'about_life_events') {
      res.writeHead(302, { Location: link('1003') + '&sk=about_life_events' });
      return res.end();
    } else if (/^100[1-3]$/.test(id)) {
      const intro = id === '1001' ? `<section><h2>Giới thiệu</h2><div data-profile-bio>Tiểu sử mẫu</div>
        <ul><li>Sống tại Hà Nội</li><li>Làm việc tại Công ty Mẫu</li></ul></section>` : '';
      body = `<h1>Hồ sơ ${id}</h1><a role="tab" href="${link(id)}&amp;sk=about">Giới thiệu</a>${intro}
        <article><h2>Giới thiệu</h2><div data-profile-bio>Nội dung trong bài</div>
        <a href="/${id}/posts/pfbid${id}PHOTO">2 giờ</a><a href="/photo/?fbid=${id}01">Ảnh</a><a href="/reel/6600/">Reel</a>
        </article>`;
    }
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end('<!doctype html><main>' + body + '</main>');
  });

  beforeEach(async () => {
    harness = await createHarness({ codes: [1] });
    controller = new FriendCollectionsController(harness.db, harness.clock);
    profileDir = mkdtempSync(join(tmpdir(), 'friend-collection-browser-'));
    requests.length = 0;
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Could not start Facebook fixture');
    harness.browser.registry.addReader(new FbPublicReadConnector({
      baseUrl: 'http://127.0.0.1:' + address.port, executablePath, profilesRoot: profileDir, headless: true,
      enabledFormats: [], stepTimeoutMs: 6000, uploadTimeoutMs: 8000,
    }, 'fb-session'));
    targetId = harness.ids.targets.B1;
    await harness.db.targetAccount.update({ where: { id: targetId }, data: { connector: 'fb-web', externalId: '9000' } });
    await harness.db.browserProfile.update({ where: { targetId }, data: { workerNodeId: null } });
  });

  afterEach(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await harness.close();
    rmSync(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });

  const request = (targetId: string, id = '3000') => ({ targetId, profileUrl: 'https://www.facebook.com' + link(id),
    profileLimit: 2 });

  it('reads all offered About sections, expands visible fields, and keeps verified data when a tab redirects', async () => {
    const input = { ...request(targetId), profileUrl: 'https://www.facebook.com/people/Mau/3000/' };
    await expect(controller.start({ ...input, profileLimit: 0 }, actor)).rejects.toThrow();
    await expect(controller.start({ ...input, profileUrl: 'https://example.com/profile' }, actor)).rejects.toThrow();
    const { run } = await controller.start(input, actor);
    await expect(controller.start(input, actor)).rejects.toThrow('Hồ sơ B đang');
    expect(await harness.db.outboxEvent.count({ where: { queue: Q.FriendCollection } })).toBe(1);
    const lease = await acquireLease(harness.db, { resource: accountResource(targetId), holder: 'prior', now: harness.clock.now(), ttlMs: 60_000 });
    expect(lease).toBeTruthy();
    await handleTargetBrowser(harness.browser, run.id, '', 0);
    expect((await controller.get(run.id)).run.status).toBe('QUEUED');
    expect(requests).toEqual([]);
    await releaseLease(harness.db, lease!, harness.clock.now());
    await handleTargetBrowser(harness.browser, run.id, '', 0);
    const saved = await controller.get(run.id);
    expect(saved.run.status).toBe('PARTIAL');
    expect(saved.result).toEqual({ discovered: 2, listStatus: 'LIMIT', profiles: [
      { name: 'Hồ sơ 1001', url: 'https://www.facebook.com' + link('1001'),
        details: { bio: 'Tiểu sử mẫu', intro: ['Sống tại Hà Nội', 'Làm việc tại Công ty Mẫu'],
          sections: Object.entries(aboutFields).map(([key, [label, ...values]]) => ({
            key, status: 'VISIBLE', categories: [{ label, values }],
          })) } },
      { name: 'Hồ sơ 1002', url: 'https://www.facebook.com' + link('1002'), details: { intro: [], sections: [
        { key: 'contact_and_basic_info', status: 'VISIBLE', categories: [
          { label: 'Giới tính', values: ['Nữ'] }, { label: 'Quê quán', values: ['Đà Nẵng'] },
        ] },
        { key: 'life_events', status: 'UNAVAILABLE', categories: [] },
      ] } },
    ] });
    const stored = await harness.db.targetBrowserRun.findUniqueOrThrow({ where: { id: run.id } });
    expect(stored.results).toEqual(saved.result);
    expect(requests.filter(url => /^\/profile\.php\?id=100\d$/.test(url))).toEqual([link('1001'), link('1002')]);
    expect(requests).toContain(link('1002') + '&sk=directory_personal_details');
    expect(requests.some(url => /\/posts\/|\/photo\/|\/reel\//.test(url))).toBe(false);
    expect(requests).not.toContain(link('1009'));
    expect(requests).not.toContain(link('1003'));
    expect(await harness.db.sourcePost.count()).toBe(0);
    expect(await harness.db.publication.count()).toBe(0);
    expect(await harness.db.asset.count()).toBe(0);
    await handleTargetBrowser(harness.browser, run.id, '', 1);
    expect((await controller.get(run.id)).result).toEqual(saved.result);
  }, 65_000);

  it('returns historical About data while omitting posts from the previous result format', async () => {
    const { run } = await controller.start(request(targetId), actor);
    const url = 'https://www.facebook.com' + link('1001');
    const sections = [{ key: 'places', status: 'VISIBLE', categories: [{ label: 'Nơi từng sống', values: ['Hà Nội'] }] }];
    await harness.db.targetBrowserRun.update({ where: { id: run.id }, data: { status: 'DONE', results: {
      postsPerProfile: 1, discovered: 1, listStatus: 'EXHAUSTED', profiles: [
        { name: 'Lan', url, details: { name: 'Lan', url, facebookId: '1001', bio: 'Tiểu sử cũ', intro: ['Sống tại Hà Nội'],
          sections, capturedAt: harness.clock.now().toISOString() }, artwork: {}, posts: [{ text: 'Bài cũ' }], issues: [] },
      ],
    } } });
    expect((await controller.get(run.id)).result).toEqual({ discovered: 1, listStatus: 'EXHAUSTED', profiles: [
      { name: 'Lan', url, details: { bio: 'Tiểu sử cũ', intro: ['Sống tại Hà Nội'], sections } },
    ] });
  });

  it.each(['2000', '2002'])('rejects a hidden or wrong-owner friend list for %s', async id => {
    const { run } = await controller.start(request(targetId, id), actor);
    await handleTargetBrowser(harness.browser, run.id, '', 0);
    expect(await controller.get(run.id)).toMatchObject({ run: { status: 'SKIPPED' },
      result: { discovered: 0, listStatus: 'UNAVAILABLE', profiles: [] } });
    expect(requests).not.toContain(link('1001'));
  }, 30_000);

  it('finishes with an empty result when the correct profile explicitly shows no friends', async () => {
    const { run } = await controller.start(request(targetId, '2001'), actor);
    await handleTargetBrowser(harness.browser, run.id, '', 0);
    expect(await controller.get(run.id)).toMatchObject({ run: { status: 'DONE' },
      result: { discovered: 0, listStatus: 'EXHAUSTED', profiles: [] } });
    expect(await harness.db.accountLease.findUnique({ where: { resource: accountResource(targetId) } }))
      .toMatchObject({ releasedAt: expect.any(Date) });
  }, 20_000);

  it('keeps profiles already saved when a later read is interrupted', async () => {
    harness.browser.registry.addReader({
      key: 'fb-session',
      version: 'fixture',
      readSince: async () => { throw new Error('unexpected regular poll'); },
      fetchMedia: async () => { throw new Error('unexpected media'); },
      collectFriendProfiles: async (_source, _options, handlers) => {
        await handlers.list(2, 'LIMIT');
        await handlers.profile({ name: 'Lan', url: 'https://www.facebook.com/profile.php?id=1001' });
        throw new Error('Phiên Facebook đã bị gián đoạn.');
      },
    });
    const { run } = await controller.start(request(targetId), actor);
    await handleTargetBrowser(harness.browser, run.id, '', 0);
    expect(await controller.get(run.id)).toMatchObject({ run: { status: 'PARTIAL', message: 'Phiên Facebook đã bị gián đoạn.' },
      result: { discovered: 2, profiles: [{ name: 'Lan' }] } });
  }, 20_000);
});
