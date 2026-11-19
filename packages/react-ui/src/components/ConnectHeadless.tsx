import type { MachineView, TicketIssueResponse, UncageClient } from '@uncage/client';
import { UncageStoreContext } from '@uncage/react';
import { TICKET_TTL_MS, TICKET_WARNING } from '@uncage/protocol';
import { ShieldAlert } from 'lucide-react';
import { useContext, useEffect, useRef, useState, type JSX } from 'react';
import { cx, UncageUIProvider, useUi } from '../context.js';
import { errorMessage, type Locale } from '../i18n.js';
import { CopyCommand } from './CopyCommand.js';
import { NewMachineNotice } from './NewMachineNotice.js';
import { useClientOf } from './with-store.js';

/** How often the flow checks whether the ticket's computer connected. */
export const TICKET_POLL_MS = 3000;

export interface ConnectHeadlessProps {
  /** The hub client (else the surrounding `<UncageProvider>`'s). */
  client?: UncageClient;
  /** Poll interval of `machines()` while the command is valid (default 3000 ms). */
  pollMs?: number;
  /** The computer the ticket connected (shown in the notice). */
  onConnected?(machine: MachineView): void;
  locale?: Locale;
  /** Sets `data-theme` on the root (default: none: inherits the page's or the enclosing UI's theme). */
  theme?: 'light' | 'dark' | 'auto';
  className?: string;
}

type Phase =
  | { kind: 'idle'; error?: string }
  | { kind: 'issuing' }
  | { kind: 'issued'; ticket: TicketIssueResponse; deadline: number; baseline: Set<string>; issuedAt: number }
  | { kind: 'expired' }
  | { kind: 'connected'; machine: MachineView };

const clock = (ms: number) => {
  const s = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};

/**
 * "Connect a headless computer" (spec §6.5 ticket flow, for SSH servers, CI, WSL, remote dev
 * machines): issues a one-time ticket (`issueTicket`, 10 minutes, single use, bound to the account)
 * and shows `uncage connect <site> --ticket …` with a copy button, the hub's warning ("Do not send
 * this command to anyone, including support.") in an amber block and a countdown. Polls
 * `machines()` every 3 s until the ticket expires; a computer that joined by ticket since then shows
 * the `<NewMachineNotice>` ("<name> · <os> · <ip> connected just now. Not you? Disconnect").
 */
export function ConnectHeadless(props: ConnectHeadlessProps): JSX.Element {
  if (props.locale === undefined) return <ConnectHeadlessView {...props} />;
  return (
    <UncageUIProvider locale={props.locale}>
      <ConnectHeadlessView {...props} />
    </UncageUIProvider>
  );
}

function ConnectHeadlessView({ client: clientProp, pollMs = TICKET_POLL_MS, onConnected, theme, className }: ConnectHeadlessProps): JSX.Element {
  const { t, locale } = useUi();
  const client = useClientOf(clientProp, 'ConnectHeadless');
  const store = useContext(UncageStoreContext);
  const [phase, setPhase] = useState<Phase>({ kind: 'idle' });
  const [now, setNow] = useState(() => Date.now());
  const onConnectedRef = useRef(onConnected);
  onConnectedRef.current = onConnected;
  const mounted = useRef(true);
  useEffect(
    () => () => {
      mounted.current = false;
    },
    [],
  );

  const issue = async () => {
    setPhase({ kind: 'issuing' });
    try {
      // Computers already on the account are not the ticket's.
      const before = await client.machines();
      const ticket = await client.issueTicket();
      const at = Date.now();
      // The hub's clock may differ from this one: count down the hub's TTL from receipt, never more than 10 min.
      const left = Math.min(Math.max(0, Date.parse(ticket.expiresAt) - at), TICKET_TTL_MS);
      if (!mounted.current) return;
      setNow(at);
      setPhase({ kind: 'issued', ticket, deadline: at + (Number.isFinite(left) ? left : TICKET_TTL_MS), baseline: new Set(before.map((m) => m.id)), issuedAt: Date.parse(ticket.expiresAt) - TICKET_TTL_MS });
    } catch (e) {
      if (mounted.current) setPhase({ kind: 'idle', error: t.headlessFailed(errorMessage(t, e)) });
    }
  };

  // Countdown, polling and expiry while the command is valid.
  const issued = phase.kind === 'issued' ? phase : undefined;
  useEffect(() => {
    if (!issued) return;
    let stopped = false;
    const tick = setInterval(() => {
      const n = Date.now();
      setNow(n);
      if (n >= issued.deadline) setPhase((p) => (p === issued ? { kind: 'expired' } : p));
    }, 1000);
    const poll = setInterval(() => {
      if (Date.now() >= issued.deadline) return;
      client.machines().then(
        (machines) => {
          if (stopped) return;
          const joined = machines.find(
            (m) =>
              !issued.baseline.has(m.id) &&
              m.connectedVia === 'ticket' &&
              // Hub time: created after this ticket was issued (unknown on an older hub: the baseline decides).
              (m.createdAt === undefined || !Number.isFinite(issued.issuedAt) || Date.parse(m.createdAt) >= issued.issuedAt - 1000),
          );
          if (!joined) return;
          setPhase((p) => (p === issued ? { kind: 'connected', machine: joined } : p));
          onConnectedRef.current?.(joined);
          if (store) void store.actions.loadMachines();
        },
        // A failed poll is retried on the next tick.
        () => undefined,
      );
    }, pollMs);
    return () => {
      stopped = true;
      clearInterval(tick);
      clearInterval(poll);
    };
  }, [issued, client, pollMs, store]);

  const disconnect = async (m: MachineView) => {
    if (store) {
      if (!(await store.actions.revokeMachine(m.id))) throw store.getState().lastError ?? new Error('revoke failed');
      return;
    }
    await client.revokeMachine(m.id);
  };

  let body: JSX.Element;
  if (phase.kind === 'connected') {
    body = <NewMachineNotice machine={phase.machine} onDisconnect={disconnect} />;
  } else if (phase.kind === 'issued') {
    body = (
      <>
        <p className="uc-connect-step-title uc-headless-run">{t.headlessRun}</p>
        <CopyCommand command={phase.ticket.command} />
        <p className="uc-banner uc-headless-warning" data-tone="warn" role="note">
          <ShieldAlert aria-hidden />
          <span className="uc-banner-text">{phase.ticket.warning || TICKET_WARNING}</span>
        </p>
        <p className="uc-connect-status uc-headless-status">
          <span className="uc-live-dot" aria-hidden />
          <span>{t.headlessWaiting}</span>
          <span className="uc-headless-expiry">
            {t.headlessSingleUse} <span>{t.headlessExpiresIn(clock(phase.deadline - now))}</span>
          </span>
        </p>
      </>
    );
  } else if (phase.kind === 'expired') {
    body = (
      <>
        <p className="uc-connect-muted" role="status">
          {t.headlessExpired}
        </p>
        <div>
          <button type="button" className="uc-btn uc-btn-primary" onClick={() => void issue()}>
            {t.headlessNew}
          </button>
        </div>
      </>
    );
  } else {
    body = (
      <>
        <p className="uc-connect-note uc-headless-body">{t.headlessBody}</p>
        {phase.kind === 'idle' && phase.error && (
          <p className="uc-banner" data-tone="err" role="alert">
            <span className="uc-banner-text">{phase.error}</span>
          </p>
        )}
        <div>
          <button type="button" className="uc-btn uc-btn-primary" disabled={phase.kind === 'issuing'} aria-busy={phase.kind === 'issuing' || undefined} onClick={() => void issue()}>
            {phase.kind === 'issuing' && <span className="uc-spinner" aria-hidden />}
            {t.headlessTitle}
          </button>
        </div>
      </>
    );
  }

  return (
    <div className={cx('uc-root', 'uc-headless', className)} lang={locale} {...(theme !== undefined ? { 'data-theme': theme } : {})}>
      {body}
    </div>
  );
}
