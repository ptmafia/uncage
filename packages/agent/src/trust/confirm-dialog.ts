import { execFile } from 'node:child_process';
import { findCommand as defaultFindCommand, systemTool } from '@uncage/protocol/node';
import { safeText, type GrantText } from './confirm-text.js';

/**
 * Runs `file args` without a shell; resolves with its output on exit 0, else rejects with an error
 * carrying the numeric exit `code` and `stderr`.
 */
export type ExecFn = (file: string, args: string[]) => Promise<{ stdout: string; stderr: string }>;

/** The default `ExecFn`: `execFile`, no shell, hidden window on Windows. */
export const defaultExec: ExecFn = (file, args) =>
  new Promise((resolve, reject) => {
    execFile(file, args, { encoding: 'utf8', windowsHide: true, maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) reject(Object.assign(error, { stderr }));
      else resolve({ stdout, stderr });
    });
  });

/** Every dialog gives up after this long (macOS `giving up after`, zenity, timeout(1), Popup); giving up is a cancel. */
export const DIALOG_TIMEOUT_S = 600;

export type DialogDeps = {
  platform: NodeJS.Platform;
  exec: ExecFn;
  /** DISPLAY / WAYLAND_DISPLAY, PATH, SystemRoot. Default `process.env`. */
  env?: NodeJS.ProcessEnv;
  /** Finds zenity / kdialog / timeout on PATH (default `findCommand` from @uncage/protocol/node). */
  findCommand?: (cmd: string) => Promise<string | null>;
};

/** Button labels (English until phase 7 translates them). */
const LABELS = { allow: 'Allow', cancel: 'Cancel', dontAllow: "Don't allow", pressOk: 'Press OK to allow.' };

/** The dialog body: the warnings first (so they are never scrolled out of view), then one line per capability. */
export function dialogBody(t: GrantText): string {
  // Each entry is one line whatever it holds (`grantText` already made them safe; this keeps it so).
  return [...t.warnings.map(safeText), ...(t.warnings.length > 0 ? [''] : []), ...t.lines.map(safeText)].join('\n');
}

/** AppleScript that reads every text from argv: nothing site-controlled is ever parsed as script. */
const OSASCRIPT = [
  'on run argv',
  'activate',
  `display dialog (item 1 of argv) with title (item 2 of argv) buttons {(item 3 of argv), (item 4 of argv)} default button (item 3 of argv) cancel button (item 3 of argv) with icon caution giving up after ${DIALOG_TIMEOUT_S}`,
  'end run',
];

const b64 = (s: string): string => Buffer.from(s, 'utf8').toString('base64');

/** The PowerShell script (texts base64-encoded, so no quoting can break out). Prints `allow` or `cancel`. */
/**
 * `body` for kdialog, which (unlike zenity's `--no-markup`) renders text that looks like markup as
 * rich text (review A13): forced to rich text, with `&`, `<` and `>` escaped and line breaks as
 * `<br>`, so site-controlled text shows exactly as written and cannot style or link anything.
 */
export function kdialogText(body: string): string {
  const escaped = body.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return `<qt>${escaped.replace(/\n/g, '<br>')}</qt>`;
}

export function powershellScript(title: string, body: string, timeoutS: number = DIALOG_TIMEOUT_S): string {
  return [
    `$body = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64(body)}'))`,
    `$title = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64(title)}'))`,
    // WScript.Shell Popup: OK/Cancel 0x1, warning 0x30, Cancel default 0x100, system modal 0x1000; gives
    // up after timeoutS (-1). Only OK (1) allows.
    `$r = (New-Object -ComObject WScript.Shell).Popup($body, ${timeoutS}, $title, 0x1131)`,
    "if ($r -eq 1) { 'allow' } else { 'cancel' }",
  ].join('\n');
}

/** `yes`/`no`: the person answered (a timeout is `no`); `error`: the dialog was never shown. */
export type DialogAnswer = { answer: 'yes' | 'no' } | { answer: 'error'; detail: string };

const exitCode = (e: unknown): number | undefined => {
  const c = (e as { code?: unknown }).code;
  return typeof c === 'number' ? c : undefined;
};
const stderrOf = (e: unknown): string => String((e as { stderr?: unknown }).stderr ?? '').trim();
const failure = (e: unknown): DialogAnswer => ({ answer: 'error', detail: stderrOf(e) || String(e) });

/**
 * Shows the grant confirmation in the platform's native dialog (ported from the 0.4 connect
 * dialog): macOS osascript, Windows WScript.Shell Popup, Linux zenity, else kdialog (with a
 * display). Cancel is the default button everywhere and the dialog gives up after 600 s (a cancel).
 * Null when this platform has no dialog tool here.
 */
export async function showGrantDialog(t: GrantText, d: DialogDeps): Promise<DialogAnswer | null> {
  const env = d.env ?? process.env;
  const body = dialogBody(t);
  t = { ...t, title: safeText(t.title) };
  if (d.platform === 'darwin') {
    return d.exec('/usr/bin/osascript', [...OSASCRIPT.flatMap((l) => ['-e', l]), '--', body, t.title, LABELS.cancel, LABELS.allow]).then(
      ({ stdout }): DialogAnswer => ({
        answer: stdout.split(/[,\n]/).some((part) => part.trim() === `button returned:${LABELS.allow}`) ? 'yes' : 'no',
      }),
      // Cancel / Esc is AppleScript error -128; anything else means the dialog was never shown.
      (e: unknown): DialogAnswer => (/-128\b/.test(stderrOf(e)) ? { answer: 'no' } : failure(e)),
    );
  }
  if (d.platform === 'win32') {
    const script = powershellScript(t.title, `${body}\n\n${LABELS.pressOk}`);
    return d
      .exec(systemTool('powershell', { platform: 'win32', env }), [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-EncodedCommand',
        Buffer.from(script, 'utf16le').toString('base64'),
      ])
      .then(({ stdout }): DialogAnswer => {
        const out = stdout.trim();
        if (out === 'allow') return { answer: 'yes' };
        if (out === 'cancel') return { answer: 'no' };
        return { answer: 'error', detail: out };
      }, failure);
  }
  if (d.platform === 'linux' && (env.DISPLAY || env.WAYLAND_DISPLAY)) {
    const find = d.findCommand ?? ((c: string) => defaultFindCommand(c, { platform: d.platform, env }));
    const run = (file: string, args: string[], answers: Partial<Record<number, 'yes' | 'no'>>) =>
      d.exec(file, args).then(
        (): DialogAnswer => {
          const a = answers[0];
          return a ? { answer: a } : { answer: 'error', detail: 'unexpected exit 0' };
        },
        (e: unknown): DialogAnswer => {
          const c = exitCode(e);
          const a = c === undefined ? undefined : answers[c];
          return a ? { answer: a } : failure(e);
        },
      );
    // zenity first: it has a real default-Cancel option. 0 OK, 1 Cancel, 5 timeout.
    const zenity = await find('zenity');
    if (zenity) {
      return run(
        zenity,
        ['--question', `--title=${t.title}`, `--text=${body}`, `--ok-label=${LABELS.allow}`, `--cancel-label=${LABELS.cancel}`, '--default-cancel', '--no-markup', '--width=480', `--timeout=${DIALOG_TIMEOUT_S}`],
        { 0: 'yes', 1: 'no', 5: 'no' },
      );
    }
    // kdialog cannot make Cancel the default of a continue/cancel box, and Esc in a yes/no box is
    // "No". So: yes/no/cancel, where the default Yes button is "Don't allow" (exit 0 = no), No is
    // Allow (exit 1, the only yes) and Cancel / Esc is exit 2 (no). kdialog has no timeout:
    // coreutils timeout(1) ends it (exit 124 = gave up = no); without it the caller's cut-off applies.
    const kdialog = await find('kdialog');
    if (kdialog) {
      const args = ['--title', t.title, '--warningyesnocancel', kdialogText(body), '--yes-label', LABELS.dontAllow, '--no-label', LABELS.allow, '--cancel-label', LABELS.cancel];
      const answers = { 0: 'no', 1: 'yes', 2: 'no', 124: 'no' } as const;
      const timeout = await find('timeout');
      return timeout ? run(timeout, [String(DIALOG_TIMEOUT_S), kdialog, ...args], answers) : run(kdialog, args, answers);
    }
  }
  return null;
}
