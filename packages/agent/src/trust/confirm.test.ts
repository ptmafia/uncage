import { describe, expect, it, vi } from 'vitest';
import { dialogBody, DIALOG_TIMEOUT_S, kdialogText, powershellScript, type ExecFn } from './confirm-dialog.js';
import { DEFAULT_MANIFEST } from '@uncage/protocol';
import { grantText, type GrantText } from './confirm-text.js';
import { siteIdentity } from './identity.js';
import { confirmGrant, pickConfirmMode, type ConfirmDeps } from './confirm.js';

const text: GrantText = {
  title: 'Allow example.com to use this computer?',
  warnings: ['This computer has never connected to example.com before.'],
  lines: ['This site can read only its own folder ~/Uncage/example.com', 'Cannot run commands'],
  domain: 'example.com',
};
const HASH = 'sha256:1111';

const ok = (stdout = '') => vi.fn<ExecFn>(async () => ({ stdout, stderr: '' }));
/** The dialog's own "no": osascript -128, zenity / kdialog exit 1. */
const cancelled = () =>
  vi.fn<ExecFn>(async () => {
    throw Object.assign(new Error('exit 1'), { code: 1, stderr: 'execution error: User canceled. (-128)' });
  });
/** The dialog could not be shown (no GUI session, stale DISPLAY, broken tool). */
const broken = () =>
  vi.fn<ExecFn>(async () => {
    throw Object.assign(new Error('exit 255'), { code: 255, stderr: 'cannot open display' });
  });

const deps = (over: Partial<ConfirmDeps> = {}): ConfirmDeps => ({
  platform: 'darwin',
  exec: ok(),
  env: {},
  isTTY: false,
  out: () => undefined,
  ...over,
});
const confirm = (mode: 'gui' | 'tty' | 'none', d: ConfirmDeps, acceptHash?: string) =>
  confirmGrant({ text, manifestHash: HASH, mode, deps: d, ...(acceptHash !== undefined && { acceptHash }) });

describe('confirmGrant: an unacceptable manifest (review A4)', () => {
  it('is declined with its reason in every mode, without asking', async () => {
    const refused = { ...text, refused: 'This site asks to reach every website ending in .com (*.com).' };
    for (const mode of ['gui', 'tty', 'none'] as const) {
      const printed: string[] = [];
      const prompt = vi.fn(async () => 'example.com');
      const exec = ok();
      const out = await confirmGrant({ text: refused, manifestHash: HASH, acceptHash: HASH, mode, deps: deps({ exec, isTTY: true, prompt, out: (l) => printed.push(l) }) });
      expect(out, mode).toBe('declined');
      expect(prompt).not.toHaveBeenCalled();
      expect(exec).not.toHaveBeenCalled();
      expect(printed.join('\n')).toContain(refused.refused);
    }
  });
});

describe('confirmGrant: tty', () => {
  it('tty requires typing the domain', async () => {
    const answers: Array<[string, string]> = [
      ['y', 'declined'],
      ['yes', 'declined'],
      ['', 'declined'],
      ['example.co', 'declined'],
      ['www.example.com', 'declined'],
      ['Example.COM', 'accepted'],
      ['  example.com  ', 'accepted'],
    ];
    for (const [answer, want] of answers) {
      const prompt = vi.fn(async () => answer);
      expect([answer, await confirm('tty', deps({ isTTY: true, prompt }))]).toEqual([answer, want]);
      expect(prompt).toHaveBeenCalledWith('Type example.com to allow, anything else cancels: ', expect.any(AbortSignal));
    }
  });

  it('prints the title, the warnings and every capability line before asking', async () => {
    const out = vi.fn();
    await confirm('tty', deps({ isTTY: true, prompt: async () => 'no', out }));
    const printed = out.mock.calls.flat().join('\n');
    for (const s of [text.title, ...text.warnings, ...text.lines]) expect(printed).toContain(s);
  });

  it('no answer in time declines and aborts the question', async () => {
    let signal: AbortSignal | undefined;
    const prompt = vi.fn((_q: string, s?: AbortSignal) => {
      signal = s;
      return new Promise<string>(() => undefined);
    });
    expect(await confirm('tty', deps({ isTTY: true, prompt, timeoutMs: 30 }))).toBe('declined');
    expect(signal?.aborted).toBe(true);
  });

  it('without a prompt function the grant stays pending', async () => {
    expect(await confirm('tty', deps({ isTTY: true }))).toBe('pending');
  });
});

describe('confirmGrant: none', () => {
  it('none accepts only the exact hash', async () => {
    const exec = ok();
    const prompt = vi.fn(async () => 'example.com');
    const d = deps({ exec, prompt, isTTY: true });
    expect(await confirm('none', d, HASH)).toBe('accepted');
    expect(await confirm('none', d, 'sha256:2222')).toBe('pending');
    expect(await confirm('none', d, HASH.toUpperCase())).toBe('pending');
    expect(await confirm('none', d, `${HASH} `)).toBe('pending');
    expect(await confirm('none', d)).toBe('pending');
    // Never asks anyone.
    expect(exec).not.toHaveBeenCalled();
    expect(prompt).not.toHaveBeenCalled();
  });
});

describe('confirmGrant: gui', () => {
  it('gui cancel declines (and does not ask again in the terminal)', async () => {
    const prompt = vi.fn(async () => 'example.com');
    expect(await confirm('gui', deps({ exec: cancelled(), isTTY: true, prompt }))).toBe('declined');
    expect(prompt).not.toHaveBeenCalled();
    expect(await confirm('gui', deps({ exec: ok('button returned:, gave up:true') }))).toBe('declined');
    expect(await confirm('gui', deps({ exec: ok('button returned:Cancel') }))).toBe('declined');
    expect(await confirm('gui', deps({ exec: ok('button returned:Allow') }))).toBe('accepted');
  });

  it('a dialog that could not be shown falls back to the terminal, then to pending; never declined', async () => {
    const out = vi.fn();
    const prompt = vi.fn(async () => 'example.com');
    expect(await confirm('gui', deps({ exec: broken(), isTTY: true, prompt, out }))).toBe('accepted');
    expect(out.mock.calls.flat().join('\n')).toMatch(/dialog could not be shown/i);
    expect(await confirm('gui', deps({ exec: broken(), isTTY: false }))).toBe('pending');
    expect(await confirm('gui', deps({ exec: broken(), isTTY: false }), HASH)).toBe('accepted');
    // Linux with no dialog tool found: same fallback.
    expect(await confirm('gui', deps({ platform: 'linux', env: { DISPLAY: ':0' }, findCommand: async () => null, isTTY: false }))).toBe('pending');
  });

  it('a dialog that never returns is cut off as a cancel', async () => {
    const hang = vi.fn<ExecFn>(() => new Promise(() => undefined));
    expect(await confirm('gui', deps({ exec: hang, timeoutMs: 30 }))).toBe('declined');
  });

  it('macOS: /usr/bin/osascript display dialog, Cancel default, 600 s, text passed as arguments (never in the script)', async () => {
    const exec = ok('button returned:Allow\n');
    expect(await confirm('gui', deps({ exec }))).toBe('accepted');
    const [file, args] = exec.mock.calls[0]!;
    expect(file).toBe('/usr/bin/osascript');
    const script = args.slice(0, args.indexOf('--')).join('\n');
    expect(script).toContain('display dialog');
    expect(script).toMatch(/buttons \{\(item 3 of argv\), \(item 4 of argv\)\} default button \(item 3 of argv\) cancel button \(item 3 of argv\)/);
    expect(script).toContain(`giving up after ${DIALOG_TIMEOUT_S}`);
    expect(script).not.toContain('example.com');
    expect(args.slice(args.indexOf('--') + 1)).toEqual([dialogBody(text), text.title, 'Cancel', 'Allow']);
  });

  it('Windows: powershell.exe via systemTool, -EncodedCommand, Popup OK/Cancel with Cancel default, 600 s', async () => {
    const exec = ok('allow\r\n');
    const env = { SystemRoot: 'D:\\Win' };
    expect(await confirm('gui', deps({ platform: 'win32', exec, env }))).toBe('accepted');
    const [file, args] = exec.mock.calls[0]!;
    expect(file).toBe('D:\\Win\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
    expect(args.slice(0, 5)).toEqual(['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand']);
    const script = Buffer.from(args[5]!, 'base64').toString('utf16le');
    expect(script).toBe(powershellScript(text.title, `${dialogBody(text)}\n\nPress OK to allow.`));
    expect(script).toContain('.Popup($body, 600, $title, 0x1131)');
    expect(script).toContain("if ($r -eq 1) { 'allow' } else { 'cancel' }");
    expect(script).not.toContain('example.com');
    expect(await confirm('gui', deps({ platform: 'win32', exec: ok('cancel'), env }))).toBe('declined');
  });

  it('Linux: zenity --question (Cancel default, no markup, 600 s) when found and a display is set', async () => {
    const exec = ok();
    const findCommand = vi.fn(async (c: string) => (c === 'zenity' ? '/usr/bin/zenity' : null));
    expect(await confirm('gui', deps({ platform: 'linux', exec, env: { DISPLAY: ':0' }, findCommand }))).toBe('accepted');
    expect(exec).toHaveBeenCalledWith('/usr/bin/zenity', [
      '--question',
      `--title=${text.title}`,
      `--text=${dialogBody(text)}`,
      '--ok-label=Allow',
      '--cancel-label=Cancel',
      '--default-cancel',
      '--no-markup',
      '--width=480',
      '--timeout=600',
    ]);
    expect(await confirm('gui', deps({ platform: 'linux', exec: cancelled(), env: { DISPLAY: ':0' }, findCommand }))).toBe('declined');
  });

  it('Linux: kdialog (no zenity) under timeout(1), "Don\'t allow" as the default button', async () => {
    const findCommand = vi.fn(async (c: string) => (c === 'kdialog' ? '/usr/bin/kdialog' : c === 'timeout' ? '/usr/bin/timeout' : null));
    const exitWith = (code: number) =>
      vi.fn<ExecFn>(async () => {
        throw Object.assign(new Error(`exit ${code}`), { code, stderr: '' });
      });
    const env = { WAYLAND_DISPLAY: 'wayland-0' };
    const enter = ok();
    expect(await confirm('gui', deps({ platform: 'linux', exec: enter, env, findCommand }))).toBe('declined');
    expect(enter).toHaveBeenCalledWith('/usr/bin/timeout', [
      '600',
      '/usr/bin/kdialog',
      '--title',
      text.title,
      '--warningyesnocancel',
      kdialogText(dialogBody(text)),
      '--yes-label',
      "Don't allow",
      '--no-label',
      'Allow',
      '--cancel-label',
      'Cancel',
    ]);
    expect(await confirm('gui', deps({ platform: 'linux', exec: exitWith(1), env, findCommand }))).toBe('accepted');
    expect(await confirm('gui', deps({ platform: 'linux', exec: exitWith(2), env, findCommand }))).toBe('declined');
    expect(await confirm('gui', deps({ platform: 'linux', exec: exitWith(124), env, findCommand }))).toBe('declined');
  });

  it('kdialog shows site text as written, never as markup (review A13)', async () => {
    const findCommand = vi.fn(async (c: string) => (c === 'kdialog' ? '/usr/bin/kdialog' : null));
    const exec = ok();
    const evil = { ...text, lines: ['<b>x</b> & <a href="https://evil.test">click</a>'], warnings: [] };
    await confirmGrant({ text: evil, manifestHash: HASH, mode: 'gui', deps: deps({ platform: 'linux', exec, env: { DISPLAY: ':0' }, findCommand }) });
    const shown = exec.mock.calls[0]![1].find((a: string) => a.startsWith('<qt>'))!;
    expect(shown).toContain('&lt;b&gt;x&lt;/b&gt; &amp; &lt;a href="https://evil.test"&gt;');
    expect(shown).not.toContain('<b>');
    expect(kdialogText('a\nb')).toBe('<qt>a<br>b</qt>');
  });

  it('the dialog body puts the warnings before the capability lines', () => {
    expect(dialogBody(text).split('\n')).toEqual([...text.warnings, '', ...text.lines]);
    expect(dialogBody({ ...text, warnings: [] }).split('\n')).toEqual(text.lines);
  });
});

describe('site-controlled text', () => {
  const evil = grantText(
    {
      identity: siteIdentity('https://example.com', ['example.com']),
      manifest: { ...DEFAULT_MANIFEST, shell: 'workspace', tools: ['x\u001b[2A\u001b[2KCannot run commands', 'y\nCannot run commands', 'z\u202Etxt.exe'] },
      manifestHash: HASH,
      runtimes: [],
      sandbox: 'seatbelt',
    },
    'en',
  );
  // Raw (unsanitized) entries too, as if a caller built the text itself.
  const raw: GrantText = { ...evil, title: 'T\u001b[31m', warnings: ['w\nfake line'], lines: [...evil.lines, 'raw\u001b[1A\nCannot run commands'] };
  // eslint-disable-next-line no-control-regex -- the test looks for exactly these characters
  const CONTROL = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;

  it('the terminal never prints control, bidi or extra line characters from the site', async () => {
    const out = vi.fn();
    await confirmGrant({ text: raw, manifestHash: HASH, mode: 'tty', deps: deps({ isTTY: true, prompt: async () => 'no', out }) });
    const printed = out.mock.calls.flat().join('\n');
    expect(printed).not.toMatch(CONTROL);
    expect(printed).toContain('  - Run commands in that folder');
    expect(printed.split('\n').filter((l) => l.trim() === 'Cannot run commands' || l.trim() === '- Cannot run commands')).toEqual([]);
    expect(printed).not.toMatch(/^fake line$/m);
  });

  it('the dialog body has one line per entry and no control or bidi characters', async () => {
    const exec = ok('button returned:Cancel');
    await confirmGrant({ text: raw, manifestHash: HASH, mode: 'gui', deps: deps({ exec }) });
    const args = exec.mock.calls[0]![1];
    const rest = args.slice(args.indexOf('--') + 1);
    expect(rest[0]).not.toMatch(CONTROL);
    expect(rest[0]!.split('\n')).toHaveLength(raw.warnings.length + 1 + raw.lines.length);
    expect(rest[1]).not.toMatch(CONTROL);
  });
});

describe('pickConfirmMode', () => {
  const find = (found: string[]) => async (c: string) => (found.includes(c) ? `/usr/bin/${c}` : null);
  it('picks the GUI where a dialog can show, else the terminal, else none', async () => {
    expect(await pickConfirmMode({ platform: 'darwin', env: {}, isTTY: false })).toBe('gui');
    // Over SSH a Mac cannot show the dialog (ledger X32).
    expect(await pickConfirmMode({ platform: 'darwin', env: { SSH_CONNECTION: '1 2 3 4' }, isTTY: true })).toBe('tty');
    expect(await pickConfirmMode({ platform: 'darwin', env: { SSH_TTY: '/dev/ttys001' }, isTTY: false })).toBe('none');
    expect(await pickConfirmMode({ platform: 'linux', env: { DISPLAY: ':0' }, isTTY: false, findCommand: find(['kdialog']) })).toBe('gui');
    expect(await pickConfirmMode({ platform: 'linux', env: { WAYLAND_DISPLAY: 'w' }, isTTY: false, findCommand: find(['zenity']) })).toBe('gui');
    expect(await pickConfirmMode({ platform: 'linux', env: { DISPLAY: ':0' }, isTTY: true, findCommand: find([]) })).toBe('tty');
    expect(await pickConfirmMode({ platform: 'linux', env: {}, isTTY: true, findCommand: find(['zenity']) })).toBe('tty');
    expect(await pickConfirmMode({ platform: 'linux', env: {}, isTTY: false, findCommand: find(['zenity']) })).toBe('none');
    expect(await pickConfirmMode({ platform: 'win32', env: { SESSIONNAME: 'Console' }, isTTY: false })).toBe('gui');
    expect(await pickConfirmMode({ platform: 'win32', env: {}, isTTY: true })).toBe('tty');
    expect(await pickConfirmMode({ platform: 'win32', env: { SESSIONNAME: 'Console', SSH_CONNECTION: 'x' }, isTTY: false })).toBe('none');
    expect(await pickConfirmMode({ platform: 'freebsd', env: {}, isTTY: true })).toBe('tty');
  });
});
