import { spawn } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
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
export async function openPlainBrowser(executable: string, profileDir: string, url: string):
  Promise<{ closed: Promise<void>; close: () => Promise<void> }> {
  mkdirSync(profileDir, { recursive: true });
  const child = spawn(executable, [
    `--user-data-dir=${profileDir}`, '--no-first-run', '--no-default-browser-check', '--lang=vi-VN', '--new-window', url,
  ], { stdio: 'ignore', windowsHide: false });
  await new Promise<void>((resolve, reject) => {
    child.once('spawn', resolve);
    child.once('error', reject);
  });
  const closed = new Promise<void>(resolve => {
    if (child.exitCode !== null || child.signalCode !== null) resolve();
    else child.once('exit', () => resolve());
  });
  return {
    closed,
    close: async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await closed;
    },
  };
}
