import { useStoreSelector, type RuntimeView } from '@uncage/react';
import { weakerIsolation } from '@uncage/protocol';
import { ShieldAlert } from 'lucide-react';
import { useId, type JSX } from 'react';
import { useUi } from '../context.js';
import { RuntimeIcon } from './RuntimeIcon.js';

/** The id a new session should use: `preferred` if available, else the first available runtime. */
export function pickRuntime(runtimes: RuntimeView[] | undefined, preferred?: string): string | undefined {
  if (!runtimes) return preferred;
  if (preferred !== undefined && runtimes.some((r) => r.id === preferred && r.available)) return preferred;
  return (runtimes.find((r) => r.available) ?? runtimes[0])?.id;
}

/** `{ displayName }` for the icon (the runtime id when the computer does not name it). */
export const iconOf = (r: RuntimeView) => ({ ...(r as { icon?: { light?: unknown; dark?: unknown } }), displayName: r.displayName ?? r.id });

export interface RuntimeSelectorProps {
  /** The computer whose runtimes are listed. */
  machineId?: string;
  /** Selected runtime id (controlled). */
  value?: string;
  onChange?(id: string): void;
}

/**
 * Choose the runtime for the next new session among the computer's runtimes. Each one has a status
 * pill; unavailable ones are disabled and explain why (`reason`, `hint`); a weak or missing OS
 * sandbox says "Weaker isolation on this computer". A computer that does not report its runtimes
 * shows "Runtime status unknown".
 */
export function RuntimeSelector({ machineId, value, onChange }: RuntimeSelectorProps): JSX.Element | null {
  const { t } = useUi();
  const machine = useStoreSelector((s) => (machineId ? s.machines.find((m) => m.id === machineId) : undefined));
  const name = useId();
  if (!machine) return null;
  if (!machine.runtimes) {
    return (
      <p className="uc-runtimes-empty" role="note">
        <strong>{t.runtimeUnknown}</strong> {t.runtimeUnknownHint}
      </p>
    );
  }
  if (machine.runtimes.length === 0) return <p className="uc-runtimes-empty">{t.noRuntimes}</p>;
  return (
    <fieldset className="uc-runtimes">
      <legend className="uc-sr-only">{t.runtimeLabel}</legend>
      {machine.runtimes.map((r) => {
        const helpId = `${name}-${r.id}-help`;
        const weak = weakerIsolation(r);
        const help = (!r.available && (r.reason || r.hint)) || weak;
        const tone = r.available ? 'ok' : r.login === 'missing' ? 'warn' : 'neutral';
        return (
          <div key={r.id} className="uc-runtime" data-checked={value === r.id || undefined} data-disabled={!r.available || undefined}>
            <label className="uc-runtime-main">
              <input
                type="radio"
                className="uc-radio"
                name={name}
                value={r.id}
                checked={value === r.id}
                disabled={!r.available}
                {...(help ? { 'aria-describedby': helpId } : {})}
                onChange={() => onChange?.(r.id)}
              />
              <RuntimeIcon runtime={iconOf(r)} />
              <span className="uc-runtime-name">{r.displayName ?? r.id}</span>
              {r.version && <span className="uc-runtime-version">{r.version}</span>}
              <span className="uc-pill" data-tone={tone}>
                {r.available ? t.runtimeReady : r.login === 'missing' ? t.runtimeSignIn : t.runtimeOff}
              </span>
            </label>
            {help && (
              <div id={helpId} className="uc-runtime-help">
                {!r.available && r.reason && <p>{r.reason}</p>}
                {!r.available && r.hint && <p>{r.hint}</p>}
                {weak && (
                  <p className="uc-runtime-weak" title={t.weakerIsolationHint}>
                    <ShieldAlert aria-hidden />
                    {t.weakerIsolation}
                  </p>
                )}
              </div>
            )}
          </div>
        );
      })}
    </fieldset>
  );
}
