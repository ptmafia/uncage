import { expect, nonce, redeemTicket, signIn, test } from './stack.ts';

test('headless ticket shows notice and disconnect', async ({ page, context }) => {
  await signIn(page);
  await page.goto('/machines');
  await page.getByRole('button', { name: 'Connect a headless computer' }).click();
  const command = page.locator('.uc-headless .uc-command-text');
  await expect(command).toContainText('--ticket uct_');
  await expect(page.getByText('Do not send this command to anyone, including support.')).toBeVisible();
  const ticket = /--ticket (\S+)/.exec(await command.innerText())![1]!;

  // The headless computer runs the command (the real agent ticket exchange).
  const name = `ci-runner-${nonce().toLowerCase()}`;
  const redeemed = await redeemTicket(context, ticket, name);
  try {
    expect(redeemed.result.status).toBe('connected');
    const notice = page.getByRole('status', { name: 'New computer connected' });
    await expect(notice).toContainText(name);
    await expect(notice).toContainText('connected just now.');
    await notice.getByRole('button', { name: 'Disconnect' }).click();
    await expect(page.getByText(`${name} was disconnected. Its access to this site has ended.`)).toBeVisible();

    // Gone from the account.
    const res = await context.request.get('/uncage/api/machines');
    const machines = ((await res.json()) as { machines: Array<{ id: string }> }).machines;
    expect(machines.some((m) => m.id === redeemed.result.machineId)).toBe(false);
    await page.reload();
    await expect(page.getByRole('listitem', { name })).toHaveCount(0);
  } finally {
    await redeemed.cleanup();
  }
});
