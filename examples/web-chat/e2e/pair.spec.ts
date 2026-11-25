import { BASE, connectComputer, expect, runtimesFor, signIn, test } from './stack.ts';

test('pair via loopback page', async ({ page, context, runtimeKind }) => {
  await signIn(page, 'ada@example.com');
  await page.goto('/');
  // No computer yet: the chat offers the one command.
  await expect(page.getByText('Connect your computer').first()).toBeVisible();
  await expect(page.getByText(`uncage connect ${BASE}`).first()).toBeVisible();
  await expect(page.getByText('Waiting for your computer…')).toBeVisible();

  const computer = await connectComputer(context, {
    runtimes: runtimesFor(runtimeKind),
    ...(runtimeKind === 'fake' && { sandbox: 'weak' as const }),
    onPairPage: async (tab) => {
      // The page `uncage connect` opened: who is signed in, which site, what it may ask.
      await expect(tab.getByText('Signed in as ada@example.com')).toBeVisible();
      await expect(tab.getByText(BASE).first()).toBeVisible();
      await expect(tab.getByText('Inside its workspace folder')).toBeVisible();
    },
  });
  try {
    // The chat tab notices the new computer by itself and is ready for a session on it.
    await expect(page.getByRole('button', { name: `Computer: ${computer.name} (online)` })).toBeVisible();
    await expect(page.getByRole('textbox', { name: 'Message' })).toBeEnabled();

    await page.goto('/machines');
    const card = page.getByRole('listitem', { name: computer.name });
    await expect(card).toBeVisible();
    await expect(card.getByText('Online')).toBeVisible();
    await expect(card.getByText('Connected from its browser')).toBeVisible();
    await expect(card.getByText('Access confirmed')).toBeVisible();
  } finally {
    await computer.stop();
  }
});
