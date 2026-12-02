import type { RuntimeView } from '@uncage/react';
import { weakerIsolation } from '@uncage/protocol';
import { ShieldAlert } from 'lucide-react';
import type { JSX } from 'react';
import { cx, useUi } from '../context.js';
import type { Strings } from '../i18n.js';
import { RuntimeIcon } from './RuntimeIcon.js';

/** `{ displayName }` for the icon (the runtime id when the computer does not name it). */
export const iconOf = (r: RuntimeView) => ({ ...(r as { icon?: { light?: unknown; dark?: unknown } }), displayName: r.displayName ?? r.id });

/** The status pill of a runtime: Ready, Sign-in needed, or Unavailable. */
export function runtimeStatus(t: Strings, r: RuntimeView): { tone: 'ok' | 'warn' | 'neutral'; label: string } {
  if (r.available) return { tone: 'ok', label: t.runtimeReady };
  if (r.login === 'missing') return { tone: 'warn', label: t.runtimeSignIn };
  return { tone: 'neutral', label: t.runtimeOff };
}

/** "Weaker isolation on this computer" (with the explanation as tooltip). */
export function WeakerIsolation(): JSX.Element {
  const { t } = useUi();
  return (
    <p className="uc-runtime-weak" title={t.weakerIsolationHint}>
      <ShieldAlert aria-hidden />
      {t.weakerIsolation}
    </p>
  );
}

export interface RuntimeAvailabilityProps {
  /** What the computer reported (`MachineView.runtimes`); undefined: an older agent that does not report them. */
  runtimes: RuntimeView[] | undefined;
  /** The computer is paired but its agent has not connected yet (`MachineView.awaitingAgent`): nothing is outdated. */
  awaitingAgent?: boolean;
  className?: string;
}

/**
 * A computer's runtimes, read-only: each with its version and status (Ready / Sign-in needed /
 * Unavailable), the `reason` and `hint` of an unavailable one, and "Weaker isolation on this
 * computer" when the OS sandbox is `weak` or `none`. Not reported: "Runtime status unknown".
 */
export function RuntimeAvailability({ runtimes, awaitingAgent, className }: RuntimeAvailabilityProps): JSX.Element {
  const { t } = useUi();
  if (!runtimes && awaitingAgent) return <p className={cx('uc-runtimes-empty', className)}>{t.runtimeAwaiting}</p>;
  if (!runtimes) {
    return (
      <p className={cx('uc-runtimes-empty', className)} role="note">
        <strong>{t.runtimeUnknown}</strong> {t.runtimeUnknownHint}
      </p>
    );
  }
  if (runtimes.length === 0) return <p className={cx('uc-runtimes-empty', className)}>{t.noRuntimes}</p>;
  return (
    <ul className={cx('uc-availability', className)} aria-label={t.runtimesLabel}>
      {runtimes.map((r) => {
        const status = runtimeStatus(t, r);
        const weak = weakerIsolation(r);
        return (
          <li key={r.id} className="uc-availability-item" data-available={r.available || undefined}>
            <div className="uc-availability-main">
              <RuntimeIcon runtime={iconOf(r)} />
              <span className="uc-runtime-name">{r.displayName ?? r.id}</span>
              {r.version && <span className="uc-runtime-version">{r.version}</span>}
              <span className="uc-pill" data-tone={status.tone}>
                {status.label}
              </span>
            </div>
            {((!r.available && (r.reason || r.hint)) || weak) && (
              <div className="uc-runtime-help">
                {!r.available && r.reason && <p>{r.reason}</p>}
                {!r.available && r.hint && <p>{r.hint}</p>}
                {weak && <WeakerIsolation />}
              </div>
            )}
          </li>
        );
      })}
    </ul>
  );
}
