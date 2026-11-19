import type { MachineView } from '@uncage/react';
import { CheckCircle2, Laptop } from 'lucide-react';
import { useState, type JSX } from 'react';
import { cx, useUi } from '../context.js';
import { errorMessage } from '../i18n.js';

export interface NewMachineNoticeProps {
  /** The computer that just connected. */
  machine: MachineView;
  /** Revokes it (`revokeMachine`); throw to report a failure. */
  onDisconnect(machine: MachineView): Promise<void>;
  className?: string;
}

/**
 * "<name> · <os> · <ip> connected just now. Not you? Disconnect" — shown the moment a computer
 * joins the account by ticket (spec §6.5: the notice exposes a ticket someone was tricked into
 * handing over). Disconnect revokes the computer at once; the line then says it was disconnected.
 */
export function NewMachineNotice({ machine, onDisconnect, className }: NewMachineNoticeProps): JSX.Element {
  const { t } = useUi();
  const [state, setState] = useState<'idle' | 'busy' | 'done' | { error: string }>('idle');
  const parts = [machine.name, t.osName(machine.os), ...(machine.ip ? [machine.ip] : [])].join(' · ');
  const disconnect = async () => {
    setState('busy');
    try {
      await onDisconnect(machine);
      setState('done');
    } catch (e) {
      setState({ error: t.disconnectFailed(errorMessage(t, e)) });
    }
  };
  if (state === 'done') {
    return (
      <div className={cx('uc-new-machine', className)} role="status" aria-label={t.newMachineTitle} data-state="disconnected">
        <CheckCircle2 className="uc-connect-ok" aria-hidden />
        <span className="uc-new-machine-text">{t.disconnected(machine.name)}</span>
      </div>
    );
  }
  return (
    <div className={cx('uc-new-machine', className)} role="status" aria-label={t.newMachineTitle}>
      <Laptop className="uc-new-machine-icon" aria-hidden />
      <div className="uc-new-machine-body">
        <p className="uc-new-machine-text">
          <strong>{t.newMachineLine(parts)}</strong> {t.notYou}{' '}
        </p>
        {typeof state === 'object' && (
          <p className="uc-new-machine-error" role="alert">
            {state.error}
          </p>
        )}
      </div>
      <button type="button" className="uc-btn uc-btn-secondary uc-btn-sm" disabled={state === 'busy'} aria-busy={state === 'busy' || undefined} onClick={() => void disconnect()}>
        {state === 'busy' && <span className="uc-spinner" aria-hidden />}
        {t.disconnect}
      </button>
    </div>
  );
}
