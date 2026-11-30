import { access } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { expectCompleted, send } from './chat.ts';
import { freePort, newComputer } from './stack.ts';

test('uncage serve opens a one-time login and runs a prompt in Local Mode', async ({ page }, testInfo) => {
  const live = testInfo.project.name === 'live';
  const computer = await newComputer(live);
  try {
    const port = await freePort();
    const cli = computer.cli(['serve', '--port', String(port), '--workspace', computer.workspace, '--no-open']);
    const login = await cli.waitFor(/(http:\/\/127\.0\.0\.1:\d+\/[\w/-]+\?code=[^\s]+)/);
    await page.goto(login);
    await send(page, live ? 'Reply with the exact text UNCAGE-LIVE-OK. Do not use tools.' : 'simple');
    await expectCompleted(page, live ? 180_000 : 30_000);
    await expect(page.locator('.uc-assistant').last()).toContainText(live ? 'UNCAGE-LIVE-OK' : 'Hello from fake runtime');

    await send(page, live ? 'Use the shell to run exactly this command: touch shell-ran. Then reply DONE.' : 'shell');
    const approval = page.locator('section.uc-approval');
    await expect(approval).toBeVisible();
    await approval.getByRole('button', { name: 'Allow once' }).click();
    await expectCompleted(page, live ? 180_000 : 30_000);
    await access(join(computer.workspace, 'shell-ran'));

    await send(page, live
      ? 'Use the shell to run this foreground command and wait for it: for i in $(seq 1 60); do echo tick; sleep 1; done'
      : 'slow');
    if (live) {
      await expect(approval).toBeVisible({ timeout: 90_000 });
      await approval.getByRole('button', { name: 'Allow once' }).click();
    } else {
      await expect(page.locator('.uc-assistant').last()).toContainText('chunk 3');
    }
    await page.getByRole('button', { name: 'Stop' }).click();
    await expect(page.locator('.uc-runstatus')).toHaveAttribute('data-state', 'cancelled');
    const reused = await page.request.get(login);
    expect(reused.ok()).toBe(false);
  } finally {
    await computer.close();
  }
});
