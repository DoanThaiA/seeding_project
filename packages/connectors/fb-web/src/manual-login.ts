import { spawn } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright-core';

/** Where an installed browser channel usually lives, per platform. */
function channelCandidates(channel: string): string[] {
  const edge = channel.startsWith('msedge');
  if (process.platform === 'win32') {
    const rel = edge ? 'Microsoft/Edge/Application/msedge.exe' : 'Google/Chrome/Application/chrome.exe';
    return [process.env.PROGRAMFILES, process.env['PROGRAMFILES(X86)'], process.env.LOCALAPPDATA]
      .filter((root): root is string => !!root).map(root => join(root, rel));
  }
  if (process.platform === 'darwin') {
    return [edge ? '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'
      : '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'];
  }
  return edge ? ['/usr/bin/microsoft-edge', '/opt/microsoft/msedge/msedge'] : ['/usr/bin/google-chrome', '/opt/google/chrome/chrome'];
}

export function manualLoginExecutable(opts: { channel?: string; executablePath?: string }): string {
  if (opts.executablePath) return opts.executablePath;
  if (opts.channel) {
    const found = channelCandidates(opts.channel).find(p => existsSync(p));
    if (found) return found;
    throw new Error(`Không tìm thấy trình duyệt "${opts.channel}" trên máy worker. Đặt FB_BROWSER_PATH tới tệp chạy của trình duyệt.`);
  }
  return chromium.executablePath();
}

/**
 * Start an ordinary browser process on the profile, with no DevTools pipe and no Playwright flags.
 * A Playwright-launched window reports itself as automated (navigator.webdriver, remote debugging),
 * and Facebook then sends the person back to the login page after its security check. Here the
 * person logs in by hand in a normal window; `closed` resolves when they close it.
 */
export async function openPlainBrowser(executable: string, profileDir: string, url: string, handoffMs = 5000):
  Promise<{ closed: Promise<void>; close: () => Promise<void> }> {
  // Chrome does not accept a relative --user-data-dir: it hands the URL to the person's own
  // running Chrome and exits. Always pass an absolute path, as Playwright does.
  const dir = resolve(profileDir);
  mkdirSync(dir, { recursive: true });
  const child = spawn(executable, [
    `--user-data-dir=${dir}`, '--no-first-run', '--no-default-browser-check', '--lang=vi-VN', '--new-window', url,
  ], { stdio: 'ignore', windowsHide: false });
  await new Promise<void>((done, fail) => {
    child.once('spawn', done);
    child.once('error', fail);
  });
  const closed = new Promise<void>(done => {
    if (child.exitCode !== null || child.signalCode !== null) done();
    else child.once('exit', () => done());
  });
  // A browser that exits at once did not open its own window on this profile (it handed off to a
  // browser already running, or failed). Report that instead of claiming the login window closed.
  const early = await Promise.race([closed.then(() => true), new Promise<false>(done => setTimeout(() => done(false), handoffMs))]);
  if (early) throw new Error('Trình duyệt không mở được cửa sổ riêng cho hồ sơ này. Đóng mọi cửa sổ đang dùng hồ sơ đó rồi thử lại.');
  return {
    closed,
    close: async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await closed;
    },
  };
}
