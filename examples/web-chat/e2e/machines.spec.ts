import { connectComputer, expect, missingRuntime, runtimesFor, signIn, test } from './stack.ts';

test('runtime availability shown on machines page', async ({ page, context, runtimeKind }) => {
  await signIn(page);
  const computer = await connectComputer(context, {
    runtimes: [...runtimesFor(runtimeKind), missingRuntime()],
    ...(runtimeKind === 'fake' && { sandbox: 'weak' as const }),
  });
  try {
    await page.goto('/machines');
    const card = page.getByRole('listitem', { name: computer.name });
    await expect(card).toBeVisible();
    const ready = runtimeKind === 'fake' ? 'Fake runtime' : 'Claude Code';
    await expect(card.locator('li', { hasText: ready }).getByText('Ready')).toBeVisible();
    const codex = card.locator('li', { hasText: 'Codex' });
    await expect(codex.getByText('Unavailable')).toBeVisible();
    await expect(codex.getByText('Codex is not installed on this computer.')).toBeVisible();
    await expect(codex.getByText('Install it with `npm i -g @openai/codex`.')).toBeVisible();
    // No silent downgrade: a computer without a full OS sandbox says so.
    const weak = card.getByText('Weaker isolation on this computer').first();
    if (computer.sandbox === 'weak') await expect(weak).toBeVisible();
    else await expect(weak).toHaveCount(0);
  } finally {
    await computer.stop();
  }
});
