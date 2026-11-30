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

/** A ticket being shown: everything the poll needs, kept from issue to the end of the grace period. */
type Issued = {
  ticket: TicketIssueResponse;
  /** Local clock: request start plus the lifetime reported by the hub. */
  deadline: number;
  /** Ids on the account before the ticket existed. */
  baseline: Set<string>;
  /** Hub clock: when the hub issued the ticket. */
  issuedAt: number;
};

type Phase =
  | { kind: 'idle'; error?: string }
  | { kind: 'issuing' }
  | { kind: 'issued'; issued: Issued }
  /** `settled` once the grace period after expiry passed with no computer. */
  | { kind: 'expired'; issued: Issued; settled: boolean }
  | { kind: 'connected'; machine: MachineView };

/**
 * After the countdown ends the flow keeps checking this long: an exchange that the hub accepted just
 * before expiry (or while this clock ran ahead) still shows its notice instead of "Nothing was connected".
 */
export const TICKET_GRACE_MS = 30_000;
/** Hub clock: a computer created up to this long before the hub's issue time still counts (nodes of a multi-node hub disagree a little). */
const CREATED_SKEW_MS = 5_000;

/**
 * The ticket machine, if it joined: not on the account before, joined by ticket and created (hub
 * clock) at or after the hub issued the ticket (both sides of that comparison are hub time).
 */
function ticketMachine(machines: MachineView[], issued: Issued): MachineView | undefined {
  return machines.find((m) => {
    if (issued.baseline.has(m.id) || m.connectedVia !== 'ticket') return false;
    // Unknown on an older hub: the baseline decides.
    if (m.createdAt === undefined || !Number.isFinite(issued.issuedAt)) return true;
    const created = Date.parse(m.createdAt);
    return !Number.isFinite(created) || created >= issued.issuedAt - CREATED_SKEW_MS;
  });
}

const clock = (ms: number) => {
  const s = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};

/**
 * "Connect a headless computer" (spec §6.5 ticket flow, for SSH servers, CI, WSL, remote dev
 * machines): issues a single-use ticket bound to the account
 * and shows `uncage connect <site> --ticket …` with a copy button, the hub's warning ("Do not send
 * this command to anyone, including support.") in an amber block and a countdown. Polls
 * `machines()` every 3 s until the ticket expires and for 30 s after (an exchange just before expiry
 * still shows); a computer that joined by ticket since then shows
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
  const lifetime = useRef<AbortSignal>(undefined);
  useEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller.signal;
    return () => controller.abort();
  }, [client]);

  const issue = async () => {
    const signal = lifetime.current;
    if (!signal || signal.aborted) return;
    setPhase({ kind: 'issuing' });
    try {
      // Computers already on the account are not the ticket's.
      const before = await client.machines({ signal });
      if (signal.aborted) return;
      const sent = Date.now();
      const ticket = await client.issueTicket({ signal });
      if (signal.aborted) return;
      // Use the hub's two timestamps to compute a lifetime on the local clock, even if it is skewed.
      const expiresAt = Date.parse(ticket.expiresAt);
      const hubIssuedAt = Date.parse(ticket.issuedAt ?? '');
      const lifetime = expiresAt - hubIssuedAt;
      const deadline = sent + (Number.isFinite(lifetime) ? Math.max(0, lifetime) : TICKET_TTL_MS);
      const issuedAt = Number.isFinite(hubIssuedAt) ? hubIssuedAt : expiresAt - TICKET_TTL_MS;
      const issued = { ticket, deadline, baseline: new Set(before.map((m) => m.id)), issuedAt };
      const shownAt = Date.now();
      setNow(shownAt);
      setPhase(shownAt < deadline ? { kind: 'issued', issued } : { kind: 'expired', issued, settled: false });
    } catch (e) {
      if (!signal.aborted) setPhase({ kind: 'idle', error: t.headlessFailed(errorMessage(t, e)) });
    }
  };

  // Countdown, polling and expiry from issue until the grace period after expiry ends.
  const issued = phase.kind === 'issued' || phase.kind === 'expired' ? phase.issued : undefined;
  useEffect(() => {
    if (!issued) return;
    const controller = new AbortController();
    let stopped = false;
    const ours = (p: Phase) => (p.kind === 'issued' || p.kind === 'expired') && p.issued === issued;
    const check = () =>
      client.machines({ signal: controller.signal }).then(
        (machines) => {
          if (stopped) return;
          const joined = ticketMachine(machines, issued);
          if (!joined) return;
          stopped = true;
          setPhase((p) => (ours(p) ? { kind: 'connected', machine: joined } : p));
          onConnectedRef.current?.(joined);
          if (store) void store.actions.loadMachines();
        },
        // A failed poll is retried on the next tick.
        () => undefined,
      );
    const poll = setInterval(() => {
      if (!stopped) void check();
    }, pollMs);
    const tick = setInterval(() => {
      const n = Date.now();
      setNow(n);
      if (n >= issued.deadline + TICKET_GRACE_MS) {
        clearInterval(tick);
        clearInterval(poll);
        // One last look before saying nothing connected.
        void check().then(() => {
          if (!stopped) setPhase((p) => (ours(p) ? { kind: 'expired', issued, settled: true } : p));
        });
      } else if (n >= issued.deadline) {
        setPhase((p) => (p.kind === 'issued' && p.issued === issued ? { kind: 'expired', issued, settled: false } : p));
      }
    }, 1000);
    return () => {
      stopped = true;
      controller.abort();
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
        <CopyCommand command={phase.issued.ticket.command} />
        <p className="uc-banner uc-headless-warning" data-tone="warn" role="note">
          <ShieldAlert aria-hidden />
          <span className="uc-banner-text">{phase.issued.ticket.warning || TICKET_WARNING}</span>
        </p>
        <p className="uc-connect-status uc-headless-status">
          <span className="uc-live-dot" aria-hidden />
          <span>{t.headlessWaiting}</span>
          <span className="uc-headless-expiry">
            {t.headlessSingleUse} <span>{t.headlessExpiresIn(clock(phase.issued.deadline - now))}</span>
          </span>
        </p>
      </>
    );
  } else if (phase.kind === 'expired') {
    body = (
      <>
        <p className="uc-connect-muted" role="status" data-state={phase.settled ? 'expired' : 'checking'}>
          {phase.settled ? t.headlessExpired : t.headlessExpiredChecking}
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
