import { randomBytes } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { expectCompleted, send } from './chat.ts';
import { hasGrantTerminal, newComputer, startDemo } from './stack.ts';

for (const mode of ['loopback', 'ticket', 'faas'] as const) {
  test(`uncage connects through ${mode}, runs a prompt, and revokes the machine`, async ({ page }, testInfo) => {
    test.skip(mode === 'faas' && !process.env.UNCAGE_E2E_PG_URL, 'Set UNCAGE_E2E_PG_URL for the Next.js FaaS test');
    const computer = await newComputer(testInfo.project.name === 'live');
    let agent: ReturnType<typeof computer.cli> | undefined;
    let demo: Awaited<ReturnType<typeof startDemo>> | undefined;
    try {
      demo = await startDemo({ faas: mode === 'faas' });
      const { url } = demo;
      const user = `e2e-${randomBytes(5).toString('hex')}`;
      await page.goto(`${url}/login`);
      await page.locator('input[name="username"]').fill(user);
      await page.locator('form[action="/auth/login"] button[type="submit"]').click();
      await expect(page).toHaveURL(`${url}/`);

      const info = await page.request.get(`${url}/uncage/api/site`);
      expect(info.ok()).toBe(true);
      const { manifestHash } = await info.json() as { manifestHash: string };
      const args = ['connect', url, '--name', 'Uncage E2E'];
      const accept = ['--accept-grant', manifestHash];
      if (mode === 'loopback') {
        const pairing = hasGrantTerminal
          ? computer.cli([...args, '--no-browser'], undefined, new URL(url).hostname)
          : computer.cli([...args, ...accept, '--no-browser']);
        const link = await pairing.waitFor(/(http:\/\/127\.0\.0\.1:\d+\/uncage\/pair\?[^\s]+)/);
        await page.goto(link);
        await page.getByRole('button', { name: 'Connect this computer' }).click();
        await pairing.check();
      } else {
        const ticket = await page.request.post(`${url}/uncage/api/pair/tickets`, { data: {} });
        expect(ticket.ok()).toBe(true);
        const body = await ticket.json() as { ticket: string };
        await computer.cli([...args, ...accept, '--ticket', '-'], body.ticket + '\n').check();
        const reused = await page.request.post(`${url}/uncage/agent/pair/ticket`, {
          data: { ticket: body.ticket, name: 'Uncage E2E', os: process.platform },
        });
        expect(reused.ok()).toBe(false);
        expect((await reused.json() as { code: string }).code).toBe('ticket_used');
      }

      agent = computer.cli(['agent']);
      await page.goto(url);
      const live = testInfo.project.name === 'live';
      await send(page, live ? 'Reply with the exact text UNCAGE-LIVE-OK. Do not use tools.' : 'simple');
      await expectCompleted(page, live ? 180_000 : 30_000);
      if (live) await expect(page.locator('.uc-assistant').last()).toContainText('UNCAGE-LIVE-OK');

      await computer.cli(['sites', 'revoke', url, '--yes']).check();
      const machines = await page.request.get(`${url}/uncage/api/machines`);
      expect(machines.ok()).toBe(true);
      expect((await machines.json() as { machines: unknown[] }).machines).toEqual([]);
      await agent.stop();
    } finally {
      await computer.close();
      await demo?.close();
    }
  });
}
