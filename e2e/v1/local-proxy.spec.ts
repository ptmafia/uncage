import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from '@playwright/test';
import { expectCompleted, send } from './chat.ts';
import { freePort, newComputer, subprocess } from './stack.ts';

test('the Next.js Local Mode proxy runs a prompt through uncage serve', async ({ page }, testInfo) => {
  const live = testInfo.project.name === 'live';
  const computer = await newComputer(live);
  let next: ReturnType<typeof subprocess> | undefined;
  try {
    const [hubPort, appPort] = await Promise.all([freePort(), freePort()]);
    const cli = computer.cli(['serve', '--port', String(hubPort), '--workspace', computer.workspace, '--no-open', '--print-token']);
    const token = await cli.waitFor(/UNCAGE_TOKEN=([^\s]+)/);
    const cwd = fileURLToPath(new URL('../../examples/nextjs-default-chat/', import.meta.url));
    next = subprocess([join(cwd, 'node_modules/next/dist/bin/next'), 'start', '--hostname', '127.0.0.1', '--port', String(appPort)], {
      cwd,
      env: { PORT: String(appPort), UNCAGE_TOKEN: token, UNCAGE_URL: `http://127.0.0.1:${hubPort}/uncage` },
    });
    await next.waitFor(/(Ready in|ready -)/);
    await page.goto(`http://127.0.0.1:${appPort}`);
    await send(page, live ? 'Reply with the exact text UNCAGE-LIVE-OK. Do not use tools.' : 'simple');
    await expectCompleted(page, live ? 180_000 : 30_000);
    await expect(page.locator('.uc-assistant').last()).toContainText(live ? 'UNCAGE-LIVE-OK' : 'Hello from fake runtime');
  } finally {
    await next?.stop();
    await computer.close();
  }
});
