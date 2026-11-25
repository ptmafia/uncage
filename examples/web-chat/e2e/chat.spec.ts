import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { composer, lastAnswer, norm, openChat, runEnded, send } from './chat.ts';
import type { Page, BrowserContext } from '@playwright/test';
import { BASE, connectComputer, deliveredLog, expect, holds, nonce, runtimesFor, sessionEvents, sessions, signIn, test, type Computer } from './stack.ts';

let computer: Computer | undefined;

/** `w1 … wn` (the fake `count` run's words). */
const words = (n: number): string => Array.from({ length: n }, (_, i) => `w${i + 1}`).join(' ');

/** The last answer's text (its body, without the byline). */
const answerText = async (page: Page): Promise<string> => norm(await lastAnswer(page).locator('.uc-prose').innerText());

/** The answer is still streaming (breathing byline). */
const streaming = (page: Page) => lastAnswer(page).locator('.uc-byline[data-live="true"]');

/** The newest session's id. */
const lastSession = async (context: BrowserContext): Promise<string> => (await sessions(context)).at(-1)!.id;

/**
 * The transport delivered every stored event of `sessionId` to the UI exactly once and in order: each
 * subscription's `seq`s run on from its cursor with no gap and no repeat, and they are the hub's events
 * (same `seq`, same type) up to the newest one. Returns the subscription that covers the newest event.
 */
async function expectDeliveredOnce(page: Page, context: BrowserContext, sessionId: string) {
  const stored = await sessionEvents(context, sessionId);
  const subs = await deliveredLog(page, sessionId);
  expect(subs.length).toBeGreaterThan(0);
  for (const sub of subs) {
    expect(sub.seqs).toEqual(Array.from({ length: sub.seqs.length }, (_, i) => sub.after + 1 + i));
    expect(sub.types).toEqual(stored.slice(sub.after, sub.after + sub.seqs.length).map((e) => e.type));
  }
  const last = subs.at(-1)!;
  expect(last.after + last.seqs.length).toBe(stored.at(-1)!.seq);
  return last;
}

/** Where a subscription went from `live` to not live and back (the cut stream and the resume): the events delivered before it. */
function reconnectedAt(sub: { states: Array<{ state: string; at: number }> }): number | undefined {
  const firstLive = sub.states.findIndex((s) => s.state === 'live');
  const lost = sub.states.findIndex((s, i) => i > firstLive && s.state !== 'live');
  const back = sub.states.findIndex((s, i) => i > lost && s.state === 'live');
  return firstLive >= 0 && lost > 0 && back > 0 ? sub.states[lost]!.at : undefined;
}

test.beforeEach(async ({ page, context, runtimeKind }) => {
  holds.reset();
  await signIn(page);
  computer = await connectComputer(context, { runtimes: runtimesFor(runtimeKind), ...(runtimeKind === 'fake' && { sandbox: 'weak' as const }) });
  await openChat(page, runtimeKind);
});

test.afterEach(async () => {
  await computer?.stop();
  computer = undefined;
});

test('send a prompt and see streamed output', async ({ page, context, runtimeKind }) => {
  if (runtimeKind === 'fake') {
    await send(page, 'count 12 hold');
    // Streaming: the run is held after w6; the answer shows exactly the part that arrived, still live.
    await holds.reached('mid');
    await expect.poll(() => answerText(page)).toBe(words(6));
    await expect(streaming(page)).toBeVisible();
    await expect(lastAnswer(page)).not.toContainText('w12');
    holds.release('mid');
    await holds.reached('end');
    holds.release('end');
    await runEnded(page, 'completed');
    await expect(streaming(page)).toHaveCount(0);
    expect(await answerText(page)).toBe(words(12));
    return;
  }
  const word = `NONCE-${nonce()}`;
  await send(page, `Reply with exactly the word ${word}, then the whole numbers from 1 to 40 in digits separated by single spaces, and nothing else.`);
  await expect(lastAnswer(page)).toContainText(word);
  await runEnded(page, 'completed');
  await expect(page.getByRole('status').filter({ hasText: /^Done · / })).toBeVisible();
  // It streamed: the answer arrived as several deltas before it was completed.
  const sub = await expectDeliveredOnce(page, context, await lastSession(context));
  const done = sub.types.lastIndexOf('message.completed');
  expect(sub.types.slice(0, done).filter((t) => t === 'message.delta').length).toBeGreaterThan(1);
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
  await expect(page.locator('.uc-approval-line[data-state="allow"]').filter({ hasText: 'Allowed' })).toBeVisible();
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
  const ticks = join(computer!.workspace, 'ticks.txt');
  const lines = () => (existsSync(ticks) ? readFileSync(ticks, 'utf8').split('\n').filter(Boolean).length : 0);
  if (runtimeKind === 'fake') {
    await send(page, 'slow');
    await expect(lastAnswer(page)).toContainText('chunk 3');
  } else {
    await send(page, 'Use the Bash tool to run exactly this command in the foreground and nothing else: for i in $(seq 1 120); do echo tick $i >> ticks.txt; sleep 1; done\nThen reply with the word DONE.');
    const card = page.locator('section.uc-approval');
    await expect(card).toBeVisible();
    await card.getByRole('button', { name: 'Allow once' }).click();
    await expect(page.locator('.uc-approval-line[data-state="allow"]').filter({ hasText: 'Allowed' })).toBeVisible();
    // The command is running on the computer (it has written at least two ticks).
    await expect.poll(lines, { timeout: 30_000 }).toBeGreaterThanOrEqual(2);
  }
  await page.getByRole('button', { name: 'Stop' }).click();
  await runEnded(page, 'cancelled');
  await expect(page.getByText('Stopped — you cancelled this run.')).toBeVisible();
  await expect(composer(page)).toBeEnabled();
  if (runtimeKind === 'claude') {
    // And it stopped there: no more ticks.
    const stopped = lines();
    await page.waitForTimeout(2500);
    expect(lines()).toBe(stopped);
  }
});

test('reconnect after a dropped stream', async ({ page, context, runtimeKind }) => {
  const drop = async () => {
    // A proxy cuts every open event stream mid-reply.
    const res = await page.request.post(`${BASE}/__test/drop-streams`);
    expect(((await res.json()) as { dropped: number }).dropped).toBeGreaterThan(0);
  };

  if (runtimeKind === 'fake') {
    await send(page, 'count 40 hold');
    // Held after w20: exactly that much is shown, still streaming, over a live stream.
    await holds.reached('mid');
    await expect.poll(() => answerText(page)).toBe(words(20));
    await expect(streaming(page)).toBeVisible();
    const session = await lastSession(context);
    await expect.poll(async () => (await deliveredLog(page, session)).at(-1)?.states.at(-1)?.state).toBe('live');
    await drop();
    // w21 … w40 are stored while the client is cut off and reconnecting.
    holds.release('mid');
    await holds.reached('end');
    // Before message.completed (held): the streamed text is every delta exactly once, in order.
    await expect.poll(() => answerText(page), { timeout: 15_000 }).toBe(words(40));
    await expect(streaming(page)).toBeVisible();
    const sub = await expectDeliveredOnce(page, context, session);
    expect(sub.types.filter((t) => t === 'message.delta')).toHaveLength(40);
    expect(sub.types).not.toContain('message.completed');
    // The UI's subscription really lost its stream after w20 and resumed from its cursor.
    const at = reconnectedAt(sub);
    expect(at).toBeDefined();
    expect(sub.types.slice(0, at).filter((t) => t === 'message.delta')).toHaveLength(20);
    holds.release('end');
    await runEnded(page, 'completed');
    expect(await answerText(page)).toBe(words(40));
    await expectDeliveredOnce(page, context, session);
    return;
  }

  // Live: Claude streams a long answer; the streams are cut while it is still streaming.
  await send(page, 'Write the whole numbers from 1 to 300 in digits, separated by single spaces, and nothing else.');
  await expect(lastAnswer(page)).toContainText('5 6');
  await expect(streaming(page)).toBeVisible();
  await drop();
  await runEnded(page, 'completed');
  const session = await lastSession(context);
  const sub = await expectDeliveredOnce(page, context, session);
  // The drop was mid-message: the subscription resumed and deltas of this answer still came after it.
  const at = reconnectedAt(sub);
  expect(at).toBeDefined();
  expect(sub.types.slice(at).filter((t) => t === 'message.delta').length).toBeGreaterThan(0);
  expect(sub.types.slice(0, at).filter((t) => t === 'message.delta').length).toBeGreaterThan(0);
  const completed = (await sessionEvents(context, session)).filter((e) => e.type === 'message.completed').map((e) => (e.payload as { text: string }).text);
  expect(norm(completed.at(-1)!)).toContain('299 300');
  expect(await answerText(page)).toBe(norm(completed.at(-1)!));
});
