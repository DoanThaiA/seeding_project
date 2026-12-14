import type { Locator, Page } from 'playwright-core';

export async function typeComposerText(page: Page, textbox: Locator, text: string) {
  await textbox.click();
  const lines = text.split('\n');
  for (const [index, line] of lines.entries()) {
    if (line) await page.keyboard.insertText(line);
    if (index < lines.length - 1) await page.keyboard.press('Shift+Enter');
  }
}
