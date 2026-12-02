import { findCommand as defaultFindCommand } from '@uncage/protocol/node';
import { DIALOG_TIMEOUT_S, showGrantDialog, type DialogAnswer, type DialogDeps } from './confirm-dialog.js';
import { safeText, type GrantText } from './confirm-text.js';

export type ConfirmMode = 'gui' | 'tty' | 'none';
export type ConfirmOutcome = 'accepted' | 'declined' | 'pending';

export type ConfirmDeps = DialogDeps & {
  /** Is there a terminal to ask in? */
  isTTY: boolean;
  /** Asks one line in the terminal; the answer. `signal` aborts the question (no answer in time). */
  prompt?: (question: string, signal?: AbortSignal) => Promise<string>;
  /** Where the terminal confirmation and explanations are printed. */
  out?: (line: string) => void;
  /** How long any confirmation waits for an answer (default 600 s); no answer is a cancel. */
  timeoutMs?: number;
};

/** Extra time a dialog process gets past its own timeout before it is treated as a cancel anyway. */
const CUTOFF_MARGIN_MS = 30_000;

/** `p`, or `fallback()` once `ms` passed (the slower side is ignored). */
function bounded<T>(p: Promise<T>, ms: number, fallback: () => T): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(fallback()), ms);
    timer.unref?.();
  });
  return Promise.race([p, late]).finally(() => clearTimeout(timer));
}

const overSsh = (env: NodeJS.ProcessEnv): boolean => Boolean(env.SSH_CONNECTION || env.SSH_TTY);

/**
 * How this computer can ask: `gui` where a native dialog can show (macOS outside SSH, ledger X32;
 * Linux with `DISPLAY`/`WAYLAND_DISPLAY` and zenity or kdialog; Windows in an interactive session,
 * i.e. with `SESSIONNAME`, outside SSH), else `tty` with a terminal, else `none` (only a
 * pre-approved manifest hash is accepted).
 */
export async function pickConfirmMode(d: {
  platform: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  isTTY: boolean;
  findCommand?: (cmd: string) => Promise<string | null>;
}): Promise<ConfirmMode> {
  const env = d.env ?? process.env;
  const find = d.findCommand ?? ((c: string) => defaultFindCommand(c, { platform: d.platform, env }));
  let gui = false;
  if (d.platform === 'darwin') gui = !overSsh(env);
  else if (d.platform === 'win32') gui = env.SESSIONNAME !== undefined && !overSsh(env);
  else if (d.platform === 'linux' && (env.DISPLAY || env.WAYLAND_DISPLAY)) {
    gui = (await find('zenity')) !== null || (await find('kdialog')) !== null;
  }
  if (gui) return 'gui';
  return d.isTTY ? 'tty' : 'none';
}

/**
 * Asks the person at this computer to accept a site's capabilities (spec §6.2, §6.5):
 *
 * - `gui`: the native dialog (Cancel default, 600 s). Allow → `accepted`; Cancel, Esc or giving up
 *   → `declined`. A dialog that could not be shown at all is never a decline (ledger X32): the
 *   terminal asks instead when there is one, else the result is as for `none`.
 * - `tty`: prints the title, warnings and lines, then asks to type the site's domain; only that
 *   (any case, surrounding spaces ignored) is `accepted`, anything else or no answer in time
 *   `declined`. Without a `prompt` function, as for `none`.
 * - `none`: `accepted` only when `acceptHash` is exactly `manifestHash`, else `pending` (nobody was asked).
 *
 * A text with `refused` is `declined` in every mode without asking (its reason printed).
 */
export async function confirmGrant(o: {
  text: GrantText;
  manifestHash: string;
  mode: ConfirmMode;
  acceptHash?: string;
  deps: ConfirmDeps;
}): Promise<ConfirmOutcome> {
  const { text: t, deps: d } = o;
  const out = d.out ?? (() => undefined);
  const timeoutMs = d.timeoutMs ?? DIALOG_TIMEOUT_S * 1000;

  const byHash = (): ConfirmOutcome => {
    if (o.acceptHash !== undefined && o.acceptHash === o.manifestHash) return 'accepted';
    out(`This site's capabilities await confirmation on this computer (manifest ${o.manifestHash}).`);
    return 'pending';
  };

  const inTerminal = async (): Promise<ConfirmOutcome> => {
    if (!d.prompt) return byHash();
    const lines = t.lines.map((l) => `  - ${safeText(l)}`);
    out([safeText(t.title), '', ...t.warnings.map(safeText), ...(t.warnings.length > 0 ? [''] : []), ...lines, ''].join('\n'));
    const ac = new AbortController();
    const answer = await bounded(
      d.prompt(`Type ${safeText(t.domain)} to allow, anything else cancels: `, ac.signal).catch(() => ''),
      timeoutMs,
      () => {
        ac.abort();
        out(`No answer in ${Math.round(timeoutMs / 1000)} s; not allowed.`);
        return '';
      },
    );
    return answer.trim().toLowerCase() === t.domain.toLowerCase() ? 'accepted' : 'declined';
  };

  // A manifest no one may accept (a wildcard over a public suffix): declined without asking.
  if (t.refused !== undefined) {
    out(safeText(t.refused));
    return 'declined';
  }

  switch (o.mode) {
    case 'none':
      return byHash();
    case 'tty':
      return inTerminal();
    case 'gui': {
      // A dialog that never returns (its own timeout failed, a stuck process) counts as a cancel.
      const shown = await bounded<DialogAnswer | null>(
        showGrantDialog(t, d),
        d.timeoutMs ?? timeoutMs + CUTOFF_MARGIN_MS,
        () => ({ answer: 'no' }),
      );
      if (shown?.answer === 'yes') return 'accepted';
      if (shown?.answer === 'no') return 'declined';
      const why = shown?.answer === 'error' ? (shown.detail.split('\n')[0] ?? '') : 'no dialog tool';
      out(`The confirmation dialog could not be shown (${why}).`);
      return d.isTTY ? inTerminal() : byHash();
    }
  }
}
