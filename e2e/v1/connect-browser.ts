import { randomBytes } from 'node:crypto';
import { expect, type Page } from '@playwright/test';
import type { newComputer } from './stack.ts';

export async function connectFromBrowser(page: Page, url: string, computer: Awaited<ReturnType<typeof newComputer>>, name: string) {
  await page.goto(`${url}/login`);
  await page.locator('input[name="username"]').fill(`e2e-${randomBytes(5).toString('hex')}`);
  await page.locator('form[action="/auth/login"] button[type="submit"]').click();
  await expect(page).toHaveURL(`${url}/`);

  const site = await page.request.get(`${url}/uncage/api/site`);
  expect(site.ok()).toBe(true);
  const { manifestHash } = await site.json() as { manifestHash: string };
  const pairing = computer.cli(['connect', url, '--name', name, '--accept-grant', manifestHash, '--no-browser']);
  const link = await pairing.waitFor(/(http:\/\/127\.0\.0\.1:\d+\/uncage\/pair\?[^\s]+)/);
  await page.goto(link);
  await page.getByRole('button', { name: 'Connect this computer' }).click();
  await pairing.check();

  computer.cli(['agent']);
}
