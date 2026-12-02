import type { Locator, Page } from '@playwright/test';
import { expect, type RuntimeKind } from './stack.ts';

/** The chat's composer box. */
export const composer = (page: Page): Locator => page.getByRole('textbox', { name: 'Message' });

/** The last assistant answer's body. */
export const lastAnswer = (page: Page): Locator => page.locator('.uc-assistant').last();

/** The run status line of the open session. */
export const runStatus = (page: Page): Locator => page.locator('.uc-runstatus');

/**
 * Opens the chat with a computer online and, for Claude, picks the cheapest model in the composer's
 * Model menu (a real control: it is saved on the session when it starts).
 */
export async function openChat(page: Page, kind: RuntimeKind): Promise<void> {
  await page.goto('/');
  await expect(composer(page)).toBeEnabled();
  if (kind === 'claude') {
    await page.getByRole('button', { name: /^Model:/ }).click();
    await page.getByRole('menuitemradio', { name: /haiku/i }).first().click();
    await expect(page.getByRole('button', { name: /^Model:.*haiku/i })).toBeVisible();
  }
}

/** Types `prompt` and sends it with Enter. */
export async function send(page: Page, prompt: string): Promise<void> {
  await composer(page).fill(prompt);
  await composer(page).press('Enter');
  await expect(page.locator('.uc-user-bubble').last()).toHaveText(prompt);
}

/** Waits until the run has ended with `state` (`completed`, `cancelled`, `failed`, …). */
export async function runEnded(page: Page, state: string): Promise<void> {
  await expect(runStatus(page)).toHaveAttribute('data-state', state);
}

/** Whitespace-normalized text. */
export const norm = (s: string): string => s.replace(/\s+/g, ' ').trim();
