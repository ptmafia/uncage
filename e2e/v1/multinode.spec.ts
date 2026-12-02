import { randomBytes } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { connectFromBrowser } from './connect-browser.ts';
import { startNodeProxy } from './node-proxy.ts';
import { freePort, newComputer, startDemo } from './stack.ts';

test('a browser and an agent on separate hub nodes exchange realtime events through Redis', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name === 'live', 'This test uses the fake runtime');
  test.skip(!process.env.UNCAGE_E2E_PG_URL || !process.env.UNCAGE_E2E_REDIS_URL, 'Set UNCAGE_E2E_PG_URL and UNCAGE_E2E_REDIS_URL for the shared hub stores');

  const browserPort = await freePort();
  const agentPort = await freePort();
  const proxy = await startNodeProxy(browserPort, agentPort);
  const computer = await newComputer();
  const secret = randomBytes(32).toString('hex');
  let browserNode: Awaited<ReturnType<typeof startDemo>> | undefined;
  let agentNode: Awaited<ReturnType<typeof startDemo>> | undefined;
  try {
    // Start the first node through schema initialization before opening the second pool.
    browserNode = await startDemo({ url: proxy.url, port: browserPort, production: true, secret });
    agentNode = await startDemo({ url: proxy.url, port: agentPort, production: true, secret });
    await connectFromBrowser(page, proxy.url, computer, 'Redis E2E computer');
    await page.goto(proxy.url);

    const composer = page.getByRole('textbox', { name: 'Message' });
    const status = page.locator('.uc-runstatus');
    await expect(page.getByRole('button', { name: 'Computer: Redis E2E computer (online)' })).toBeVisible();
    await expect(composer).toBeEnabled();
    expect(proxy.agentUpgraded()).toBe(true);
    const sse = page.waitForResponse((response) =>
      /\/uncage\/api\/sessions\/[^/]+\/events(?:\?|$)/.test(response.url()) &&
      (response.headers()['content-type']?.startsWith('text/event-stream') ?? false));
    await composer.fill('simple');
    await composer.press('Enter');
    expect((await sse).headers()['x-e2e-node']).toBe('browser');
    await expect(status).toHaveAttribute('data-state', 'completed');

    // The existing browser stream should receive a new run without waiting for the durable-store poll.
    await composer.fill('simple');
    await composer.press('Enter');
    await expect(page.locator('.uc-assistant', { hasText: 'Hello from fake runtime' })).toHaveCount(2, { timeout: 2000 });
    await expect(status).toHaveAttribute('data-state', 'completed', { timeout: 2000 });
  } finally {
    await computer.close();
    await proxy.close();
    await Promise.all([browserNode?.close(), agentNode?.close()]);
  }
});
