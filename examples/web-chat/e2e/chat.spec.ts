import { existsSync } from 'node:fs';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { composer, lastAnswer, norm, openChat, runEnded, send } from './chat.ts';
import { BASE, connectComputer, expect, nonce, runtimesFor, sessionEvents, sessions, signIn, test, type Computer } from './stack.ts';

let computer: Computer | undefined;

test.beforeEach(async ({ page, context, runtimeKind }) => {
  await signIn(page);
  computer = await connectComputer(context, { runtimes: runtimesFor(runtimeKind), ...(runtimeKind === 'fake' && { sandbox: 'weak' as const }) });
  await openChat(page, runtimeKind);
});

test.afterEach(async () => {
  await computer?.stop();
  computer = undefined;
});

test('send a prompt and see streamed output', async ({ page, runtimeKind }) => {
  if (runtimeKind === 'fake') {
    await send(page, 'count 12');
    // Streaming: the answer is live (breathing byline) while only part of it has arrived.
    await expect(lastAnswer(page).locator('.uc-byline[data-live="true"]')).toBeVisible();
    await expect(lastAnswer(page)).toContainText('w3');
    await runEnded(page, 'completed');
    await expect(lastAnswer(page).locator('.uc-byline[data-live="true"]')).toHaveCount(0);
    expect(norm(await lastAnswer(page).innerText())).toContain(Array.from({ length: 12 }, (_, i) => `w${i + 1}`).join(' '));
    return;
  }
  const word = `NONCE-${nonce()}`;
  await send(page, `Reply with exactly the word ${word} and nothing else.`);
  await expect(lastAnswer(page)).toContainText(word);
  await runEnded(page, 'completed');
  await expect(page.getByRole('status').filter({ hasText: /^Done · / })).toBeVisible();
});

test('approve a tool', async ({ page, runtimeKind }) => {
  const n = nonce();
  const file = runtimeKind === 'fake' ? 'shell-ran' : `e2e-${n}.txt`;
  await send(
    page,
    runtimeKind === 'fake' ? 'shell' : `Use the Bash tool to run exactly this command and nothing else: printf %s ${n} > ${file}\nThen reply with the word DONE.`,
  );
  // The amber card: the command, Allow once / Deny.
  const card = page.locator('section.uc-approval');
  await expect(card).toBeVisible();
  await expect(card.locator('.uc-code')).toContainText(runtimeKind === 'fake' ? 'touch shell-ran' : file);
  expect(existsSync(join(computer!.workspace, file))).toBe(false);
  await card.getByRole('button', { name: 'Allow once' }).click();
  await expect(page.locator('.uc-approval-line[data-state="approved"], .uc-approval-line').filter({ hasText: 'Allowed' })).toBeVisible();
  await runEnded(page, 'completed');
  // The effect happened on the computer, in this site's workspace.
  expect(existsSync(join(computer!.workspace, file))).toBe(true);
  if (runtimeKind === 'claude') expect(await readFile(join(computer!.workspace, file), 'utf8')).toBe(n);
});

test('attach a file', async ({ page, runtimeKind }) => {
  const secret = `ATT-${nonce()}`;
  const dir = await mkdtemp(join(tmpdir(), 'web-chat-upload-'));
  const path = join(dir, 'secret-note.txt');
  await writeFile(path, `The secret word is ${secret}.\n`);
  await page.locator('input[type="file"]').setInputFiles(path);
  // The chip finishes uploading (shows its size).
  await expect(page.locator('.uc-composer').getByText('secret-note.txt')).toBeVisible();
  await expect(page.locator('.uc-composer').getByText(/\d+ B$/)).toBeVisible();
  await send(page, runtimeKind === 'fake' ? 'attached' : 'Read the attached file and reply with only the secret word it contains, nothing else.');
  // The sent message links its file; the answer proves the computer read it.
  await expect(page.locator('.uc-user').last().locator('.uc-file-chip')).toContainText('secret-note.txt');
  await expect(lastAnswer(page)).toContainText(secret);
  await runEnded(page, 'completed');
});

test('cancel', async ({ page, runtimeKind }) => {
  if (runtimeKind === 'fake') {
    await send(page, 'slow');
    await expect(lastAnswer(page)).toContainText('chunk 3');
  } else {
    await send(page, 'Use the Bash tool to run exactly this command in the foreground and nothing else: for i in $(seq 1 120); do echo tick $i; sleep 1; done\nThen reply with the word DONE.');
    const card = page.locator('section.uc-approval');
    await expect(card).toBeVisible();
    await card.getByRole('button', { name: 'Allow once' }).click();
    await expect(page.locator('.uc-approval-line').filter({ hasText: 'Allowed' })).toBeVisible();
    // The command is running on the computer.
    await page.waitForTimeout(3000);
  }
  await page.getByRole('button', { name: 'Stop' }).click();
  await runEnded(page, 'cancelled');
  await expect(page.getByText('Stopped — you cancelled this run.')).toBeVisible();
  await expect(composer(page)).toBeEnabled();
});

test('reconnect after a dropped stream', async ({ page, context, runtimeKind }) => {
  await send(page, runtimeKind === 'fake' ? 'count 40' : 'Write the whole numbers from 1 to 150 in digits, separated by single spaces, and nothing else.');
  await expect(lastAnswer(page)).toContainText(runtimeKind === 'fake' ? 'w5' : '5 6');
  // A proxy cuts every open event stream mid-reply.
  const res = await page.request.post(`${BASE}/__test/drop-streams`);
  expect(((await res.json()) as { dropped: number }).dropped).toBeGreaterThan(0);
  await runEnded(page, 'completed');

  const [session] = (await sessions(context)).slice(-1);
  const events = await sessionEvents(context, session!.id);
  const completed = events.filter((e) => e.type === 'message.completed').map((e) => (e.payload as { text: string }).text);
  expect(completed.length).toBeGreaterThan(0);
  const shown = norm(await lastAnswer(page).innerText());
  const final = norm(completed.at(-1)!);
  // Exactly the completed message: nothing missing, nothing doubled by the resume.
  expect(shown.endsWith(final)).toBe(true);
  expect(shown.split(final).length - 1).toBe(1);
  if (runtimeKind === 'fake') expect(final).toBe(Array.from({ length: 40 }, (_, i) => `w${i + 1}`).join(' '));
  else expect(final).toContain('149 150');
});
