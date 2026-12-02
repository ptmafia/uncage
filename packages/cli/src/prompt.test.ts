import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { MAX_STDIN_BYTES, streamTerminal } from './prompt.js';

/** A fake terminal: stdin that records raw mode, stderr that records what was echoed. */
function tty() {
  const input = Object.assign(new PassThrough(), { isTTY: true, rawModes: [] as boolean[], setRawMode(raw: boolean) {
    input.rawModes.push(raw);
    return input;
  } });
  const output = new PassThrough();
  let echoed = '';
  output.on('data', (d: Buffer) => (echoed += d.toString()));
  return { input, output, echoed: () => echoed };
}

describe('the terminal prompt', () => {
  it('hidden: nothing typed is echoed, backspace edits, raw mode is restored', async () => {
    const t = tty();
    const term = streamTerminal({ input: t.input, output: t.output, stdout: { isTTY: true } });
    expect(term.stdinIsTTY && term.stdoutIsTTY).toBe(true);
    const answer = term.ask('Ticket: ', { hidden: true });
    t.input.write('secrxt');
    t.input.write('\u007f\u007fet\r');
    expect(await answer).toBe('secret');
    expect(t.echoed()).toBe('Ticket: \n');
    expect(t.input.rawModes).toEqual([true, false]);
  });

  it('hidden: Ctrl+C cancels', async () => {
    const t = tty();
    const answer = streamTerminal({ input: t.input, output: t.output }).ask('Ticket: ', { hidden: true });
    t.input.write('abc\u0003');
    await expect(answer).rejects.toMatchObject({ code: 'cancelled' });
    expect(t.echoed()).not.toContain('abc');
    expect(t.input.rawModes).toEqual([true, false]);
  });

  it('hidden: stdin ending before Enter cancels and restores the terminal', async () => {
    const t = tty();
    const answer = streamTerminal({ input: t.input, output: t.output }).ask('Ticket: ', { hidden: true });
    t.input.write('abc');
    t.input.end();
    await expect(answer).rejects.toMatchObject({ code: 'cancelled' });
    expect(t.input.rawModes).toEqual([true, false]);
  });

  it('visible: reads one line', async () => {
    const t = tty();
    const answer = streamTerminal({ input: t.input, output: t.output }).ask('Domain: ');
    t.input.write('example.com\n');
    expect(await answer).toBe('example.com');
  });

  it('readAll reads a pipe to its end and refuses a huge one', async () => {
    const p = new PassThrough();
    p.end('tkt\r\n');
    expect(await streamTerminal({ input: p }).readAll()).toBe('tkt\r\n');
    const big = new PassThrough();
    big.end(Buffer.alloc(MAX_STDIN_BYTES + 1, 0x61));
    await expect(streamTerminal({ input: big }).readAll()).rejects.toMatchObject({ exitCode: 2 });
  });
});

describe('typed ahead', () => {
  it('a hidden answer and the next one in one chunk: the second question gets the rest', async () => {
    const t = tty();
    const term = streamTerminal({ input: t.input, output: t.output });
    const first = term.ask('Ticket: ', { hidden: true });
    t.input.write('tkt\r\nexample.com\r');
    expect(await first).toBe('tkt');
    expect(await term.ask('Domain: ')).toBe('example.com');
    expect(t.echoed()).not.toContain('tkt');
  });
});
