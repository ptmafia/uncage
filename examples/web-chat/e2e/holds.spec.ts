import { expect, test } from '@playwright/test';
import { holds } from './stack.ts';

// No browser: the run-side gate the chat tests hold runs at.
test('holds.wait removes its abort listener once released (review L5-T11)', async () => {
  holds.reset();
  const signal = new AbortController().signal;
  let listeners = 0;
  const add = signal.addEventListener.bind(signal);
  const remove = signal.removeEventListener.bind(signal);
  signal.addEventListener = ((...a: Parameters<AbortSignal['addEventListener']>) => (listeners++, add(...a))) as AbortSignal['addEventListener'];
  signal.removeEventListener = ((...a: Parameters<AbortSignal['removeEventListener']>) => (listeners--, remove(...a))) as AbortSignal['removeEventListener'];
  const waiting = holds.wait('gate', signal);
  await holds.reached('gate');
  expect(listeners).toBe(1);
  holds.release('gate');
  await waiting;
  expect(listeners).toBe(0);
  holds.reset();
});
