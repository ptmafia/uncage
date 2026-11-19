import type { UncageClient } from '@uncage/client';
import { useMachines, useStoreSelector, useUncageStore, type MachineView, type StoreAdapters } from '@uncage/react';
import { useEffect, useId, useRef, useState, type JSX } from 'react';
import { cx, UncageUIProvider, useUi } from '../context.js';
import { errorMessage, type Locale, type Strings } from '../i18n.js';
import { RuntimeAvailability } from './RuntimeAvailability.js';
import { WithStore } from './with-store.js';

/** How often the list refreshes online state and runtimes (default). */
export const MACHINE_LIST_POLL_MS = 5000;

export interface MachineListProps {
  /** The hub client (the list makes its own store); else the surrounding `<UncageProvider>`'s store. */
  client?: UncageClient;
  /** Platform adapters for the list's own store (default: `webAdapters()`). */
  adapters?: StoreAdapters;
  /**
   * The computer to highlight: the target of the "not you? disconnect" link of the post-connect
   * notification (`?disconnect=<id>`, or the hub's `<basePath>/machines/<id>/disconnect` page).
   */
  highlight?: string;
  /** Refresh interval (default 5000 ms). */
  pollMs?: number;
  /** Called after a computer was disconnected. */
  onDisconnected?(machine: MachineView): void;
  locale?: Locale;
  /** Sets `data-theme` on the root (default: none, inherits). */
  theme?: 'light' | 'dark' | 'auto';
  className?: string;
}

/**
 * The user's computers: name, online state, OS, IP, how it connected, whether it confirmed the
 * site's access (grant), each runtime's availability (`<RuntimeAvailability>`: reason and hint of an
 * unavailable one, "Weaker isolation on this computer", "Runtime status unknown"), and Disconnect
 * with a confirmation (`revokeMachine`).
 */
export function MachineList({ client, adapters, locale, ...rest }: MachineListProps): JSX.Element {
  const view = (
    <WithStore name="MachineList" {...(client ? { client } : {})} {...(adapters ? { adapters } : {})}>
      <MachineListView {...rest} />
    </WithStore>
  );
  return locale === undefined ? view : <UncageUIProvider locale={locale}>{view}</UncageUIProvider>;
}

/** "Online", "Not connected yet" (paired, its agent has not called the hub), or "Offline · seen …". */
export const machineState = (t: Strings, m: MachineView, now: number): string =>
  m.online ? t.machineOnline : m.awaitingAgent ? t.machineAwaiting : t.machineOffline(t.ago(now - Date.parse(m.lastSeenAt)));

const via = (t: Strings, v: MachineView['connectedVia']): string | undefined =>
  v === 'loopback' ? t.viaLoopback : v === 'ticket' ? t.viaTicket : v ? t.via(v) : undefined;

function MachineListView({ highlight, pollMs = MACHINE_LIST_POLL_MS, onDisconnected, theme, className }: Omit<MachineListProps, 'client' | 'adapters' | 'locale'>): JSX.Element {
  const { t, locale } = useUi();
  const store = useUncageStore();
  const { machines, loaded } = useMachines({ poll: pollMs });
  const origin = useStoreSelector((s) => s.site?.origin);
  const needsOrigin = machines.some((m) => m.grant?.state === 'pending');
  useEffect(() => {
    if (needsOrigin && store.getState().site === undefined) void store.actions.loadSite();
  }, [needsOrigin, store]);
  const titleId = useId();
  const gone = loaded && highlight !== undefined && !machines.some((m) => m.id === highlight);
  return (
    <section className={cx('uc-root', 'uc-machines', className)} lang={locale} aria-labelledby={titleId} {...(theme !== undefined ? { 'data-theme': theme } : {})}>
      <h2 id={titleId} className="uc-machines-title">
        {t.machinesTitle}
      </h2>
      {gone && (
        <p className="uc-banner" data-tone="warn" role="note">
          <span className="uc-banner-text">{t.machineGone}</span>
        </p>
      )}
      {loaded && machines.length === 0 ? (
        <p className="uc-connect-muted">{t.noMachines}</p>
      ) : (
        <ul className="uc-machine-list">
          {machines.map((m) => (
            <MachineRow
              key={m.id}
              machine={m}
              origin={origin}
              highlighted={m.id === highlight}
              onRevoke={async () => {
                if (!(await store.actions.revokeMachine(m.id))) throw store.getState().lastError ?? new Error('revoke failed');
                onDisconnected?.(m);
              }}
            />
          ))}
        </ul>
      )}
    </section>
  );
}

function MachineRow({ machine: m, origin, highlighted, onRevoke }: { machine: MachineView; origin: string | undefined; highlighted: boolean; onRevoke(): Promise<void> }): JSX.Element {
  const { t } = useUi();
  const nameId = useId();
  const confirmId = useId();
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const ref = useRef<HTMLLIElement>(null);
  useEffect(() => {
    if (highlighted) ref.current?.scrollIntoView?.({ block: 'center' });
  }, [highlighted]);
  const now = Date.now();
  const meta = [t.osName(m.os), ...(m.ip ? [m.ip] : []), ...(via(t, m.connectedVia) ? [via(t, m.connectedVia)!] : [])].join(' · ');
  const added = m.createdAt && Number.isFinite(Date.parse(m.createdAt)) ? t.machineAdded(new Date(m.createdAt).toLocaleDateString()) : undefined;
  const grant = m.grant?.state;
  const revoke = async () => {
    setBusy(true);
    setError(undefined);
    try {
      await onRevoke();
    } catch (e) {
      setError(t.disconnectFailed(errorMessage(t, e)));
      setBusy(false);
    }
  };
  return (
    <li ref={ref} className="uc-machine-card" aria-labelledby={nameId} data-highlight={highlighted || undefined} {...(highlighted ? { 'aria-current': 'true' as const } : {})}>
      <div className="uc-machine-card-head">
        <span className="uc-machine-dot" data-online={m.online || undefined} aria-hidden />
        <h3 id={nameId} className="uc-machine-card-name" title={m.name}>
          {m.name}
        </h3>
        <span className="uc-machine-card-state">{machineState(t, m, now)}</span>
        {grant === 'accepted' && (
          <span className="uc-pill" data-tone="ok">
            {t.grantAccepted}
          </span>
        )}
        {grant === 'pending' && (
          <span className="uc-pill" data-tone="warn">
            {t.grantPending}
          </span>
        )}
        {grant === 'none' && <span className="uc-pill">{t.grantNone}</span>}
        <span className="uc-machine-card-end">
          {!confirming && (
            <button type="button" className="uc-btn uc-btn-secondary uc-btn-sm" onClick={() => setConfirming(true)}>
              {t.disconnect}
            </button>
          )}
        </span>
      </div>
      <p className="uc-machine-card-meta">{meta}</p>
      {added && <p className="uc-machine-card-meta">{added}</p>}
      {grant === 'pending' && <p className="uc-connect-note">{t.grantPendingHint(origin ?? '<site>')}</p>}
      {grant === 'none' && <p className="uc-connect-note">{t.grantNoneHint}</p>}
      <RuntimeAvailability runtimes={m.runtimes} {...(m.awaitingAgent ? { awaitingAgent: true } : {})} />
      {confirming && (
        <div className="uc-machine-confirm" role="group" aria-labelledby={confirmId}>
          <p id={confirmId} className="uc-machine-confirm-title">
            {t.disconnectConfirm(m.name)}
          </p>
          <p className="uc-connect-note">{t.disconnectConfirmBody}</p>
          {error && (
            <p className="uc-new-machine-error" role="alert">
              {error}
            </p>
          )}
          <div className="uc-dialog-actions">
            <button type="button" className="uc-btn uc-btn-secondary uc-btn-sm" disabled={busy} onClick={() => setConfirming(false)}>
              {t.cancel}
            </button>
            <button type="button" className="uc-btn uc-btn-danger uc-btn-sm" disabled={busy} aria-busy={busy || undefined} onClick={() => void revoke()}>
              {busy && <span className="uc-spinner" aria-hidden />}
              {t.disconnect}
            </button>
          </div>
        </div>
      )}
    </li>
  );
}
