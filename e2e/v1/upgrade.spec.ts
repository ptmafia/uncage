import { randomBytes } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { expectCompleted, send } from './chat.ts';
import { connectFromBrowser } from './connect-browser.ts';
import { newComputer, startDemo } from './stack.ts';

test('the CLI accepts a manifest update on an already paired site', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name === 'live', 'Uses the fake runtime');
  test.skip(!process.env.UNCAGE_E2E_PG_URL, 'Set UNCAGE_E2E_PG_URL to preserve the Hub across a restart');
  const secret = randomBytes(32).toString('hex');
  const computer = await newComputer();
  let demo: Awaited<ReturnType<typeof startDemo>> | undefined;
  try {
    demo = await startDemo({ secret });
    const { url } = demo;
    await connectFromBrowser(page, url, computer, 'Grant update computer');
    await page.goto(url);
    const info = async () => {
      const response = await page.request.get(`${url}/uncage/api/site`);
      expect(response.ok()).toBe(true);
      return await response.json() as { manifestHash: string; manifest: { version: number } };
    };
    const before = await info();
    const manifest = { ...before.manifest, version: before.manifest.version + 1, maxPermission: 'grant' };
    await demo.close();
    demo = await startDemo({ secret, url, manifest: JSON.stringify(manifest) });
    const after = await info();
    expect(after.manifestHash).not.toBe(before.manifestHash);
    await expect.poll(() => computer.cli(['sites', 'list', '--json']).check()).toContain('"pending"');
    await computer.cli(['sites', 'accept', url, '--accept-grant', after.manifestHash]).check();
    await expect.poll(async () => {
      const response = await page.request.get(`${url}/uncage/api/machines`);
      const body = await response.json() as { machines: Array<{ grant?: { state: string; hash: string } }> };
      return body.machines[0]?.grant;
    }).toMatchObject({ state: 'accepted', hash: after.manifestHash });
    await page.goto(url);
    await send(page, 'simple');
    await expectCompleted(page, 30_000);
  } finally {
    await computer.close();
    await demo?.close();
  }
});
