import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, expect, test } from '@playwright/test';
import { connectFromBrowser } from './connect-browser.ts';
import { newComputer, startDemo, subprocess } from './stack.ts';

// The extension example's public manifest key gives every local build the same origin.
const extensionOrigin = 'chrome-extension://bocaoaanfikfdhmnhipmjpkcepaioapj';
const source = fileURLToPath(new URL('../../examples/connected-extension/', import.meta.url));

test('the extension panel uses the signed-in browser session to run a prompt', async ({ browserName }, testInfo) => {
  test.skip(testInfo.project.name === 'live', 'This test uses the fake runtime');
  test.skip(browserName !== 'chromium', 'MV3 extensions require Chromium');

  const computer = await newComputer();
  let demo: Awaited<ReturnType<typeof startDemo>> | undefined;
  const directory = await mkdtemp(join(tmpdir(), 'uncage-v1-extension-'));
  let context: Awaited<ReturnType<typeof chromium.launchPersistentContext>> | undefined;
  try {
    demo = await startDemo({ trustedOrigins: [extensionOrigin] });
    const { url } = demo;
    const extension = join(directory, 'extension');
    await subprocess([join(source, 'node_modules/vite/bin/vite.js'), 'build', '--outDir', extension], {
      cwd: source,
      env: { HUB_ORIGIN: url, HUB_BASE_PATH: '/uncage' },
    }).check();

    context = await chromium.launchPersistentContext(join(directory, 'profile'), {
      channel: 'chromium',
      headless: true,
      args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`],
    });
    const page = await context.newPage();
    await connectFromBrowser(page, url, computer, 'Extension E2E computer');

    // Playwright opens the built panel as a tab at its real extension origin.
    const panel = await context.newPage();
    await panel.goto(`${extensionOrigin}/panel.html`);
    await expect(panel.getByRole('button', { name: 'Computer: Extension E2E computer (online)' })).toBeVisible();
    const composer = panel.getByRole('textbox', { name: 'Message' });
    await expect(composer).toBeEnabled();
    await composer.fill('simple');
    await composer.press('Enter');
    await expect(panel.locator('.uc-assistant')).toContainText('Hello from fake runtime');
    await expect(panel.locator('.uc-runstatus')).toHaveAttribute('data-state', 'completed');
  } finally {
    await context?.close();
    await computer.close();
    await demo?.close();
    await rm(directory, { recursive: true, force: true });
  }
});
