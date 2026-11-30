import { expect, type Page } from '@playwright/test';

export const composer = (page: Page) => page.getByRole('textbox', { name: 'Message' });

export async function send(page: Page, text: string): Promise<void> {
  const box = composer(page);
  await expect(box).toBeEnabled();
  await box.fill(text);
  await box.press('Enter');
}

export async function expectCompleted(page: Page, timeout: number): Promise<void> {
  const status = page.locator('.uc-runstatus');
  await expect(status).toHaveAttribute('data-state', /^(completed|cancelled|failed|incomplete)$/, { timeout });
  expect(await status.getAttribute('data-state'), await status.innerText()).toBe('completed');
}
