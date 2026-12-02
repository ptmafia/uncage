import { useMachines, useStoreSelector, useUncageStore, type MachineView } from '@uncage/react';
import { CheckCircle2, ChevronRight, Laptop } from 'lucide-react';
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type JSX, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { cx, useUi } from '../context.js';
import { errorMessage } from '../i18n.js';
import { ConnectHeadless } from './ConnectHeadless.js';
import { CopyCommand } from './CopyCommand.js';

/** How often the dialog checks whether the computer came online. */
export const CONNECT_POLL_MS = 3000;

/**
 * The site's installer for a computer without the Uncage CLI (`install`: macOS / Linux, `windows`),
 * and an optional one-click `uncage://connect?…` link for a computer that has it.
 */
export interface InstallCommands {
  install: string;
  windows?: string;
  connectUrl?: string;
}

export interface ConnectMachineProps {
  /** The site's installer commands (optional: the connect command needs the CLI already installed). */
  install?: InstallCommands;
  /**
   * `'dialog'` (default): a modal with Cancel (Esc and a backdrop click also close it).
   * `'inline'`: embedded in the page, e.g. the chat's empty state; no Cancel.
   */
  variant?: 'dialog' | 'inline';
  /** Dialog: Cancel / Done, Esc or a backdrop click. */
  onClose?(): void;
  /**
   * A computer came online while this was shown (a new one, or a known one reconnecting). It is
   * selected for new sessions before this is called.
   */
  onConnected?(machine: MachineView): void;
  className?: string;
}

/** Tab stops (roving-tabindex items such as the inactive OS tab are skipped). */
const FOCUSABLE =
  'button:not([disabled]):not([tabindex="-1"]), [href]:not([tabindex="-1"]), summary:not([tabindex="-1"]), [tabindex]:not([tabindex="-1"])';

/** `useLayoutEffect` in the browser (runs before paint, so the detected tab shows without a flash); `useEffect` on the server, where layout effects warn. */
const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;

/** The visitor's OS from the browser (`userAgentData.platform`, else `platform`); macOS / Linux when unknown. */
function detectOs(nav: { platform?: string; userAgentData?: { platform?: string } } | undefined = globalThis.navigator): 'unix' | 'windows' {
  const p = nav?.userAgentData?.platform ?? nav?.platform ?? '';
  return /^win/i.test(p) ? 'windows' : 'unix';
}

/** A phone or tablet: an `uncage://` link there would open nothing useful. */
function detectMobile(nav: { userAgent?: string; platform?: string; userAgentData?: { mobile?: boolean; platform?: string } } | undefined = globalThis.navigator): boolean {
  if (nav?.userAgentData?.mobile) return true;
  return /iPhone|iPad|iPod|Android/i.test(`${nav?.userAgent ?? ''} ${nav?.platform ?? ''} ${nav?.userAgentData?.platform ?? ''}`);
}

/**
 * "Connect your computer" (spec §6.5): the command to run on the computer, `uncage connect <site>`
 * (the site's origin from `GET /site`), which opens this site's pair page in that computer's
 * browser; optionally the site's installer (OS tabs, starting on the detected OS) and a one-click
 * `uncage://connect` link. A live row switches from "Waiting for your computer…" to "Connected:
 * <name>" once a computer comes online (polls every 3 s while shown). "That computer has no
 * browser?" opens `<ConnectHeadless>` (one-time ticket). Needs an `<UncageProvider>` (or
 * `<AgentChat>`).
 */
export function ConnectMachine({ variant = 'dialog', install, onClose, onConnected, className }: ConnectMachineProps): JSX.Element {
  const { t, locale } = useUi();
  const { machines, loaded } = useMachines({ poll: CONNECT_POLL_MS });
  const store = useUncageStore();
  const origin = useStoreSelector((s) => s.site?.origin);
  // `loadSite` keeps a failure in the store's `lastError` and leaves `site` unset: shown here with Retry,
  // never an endless "Loading the command…".
  const [siteError, setSiteError] = useState<unknown>();
  const [siteLoading, setSiteLoading] = useState(false);
  const mountedRef = useRef(true);
  const loadSite = useCallback(async () => {
    if (store.getState().site !== undefined) return;
    setSiteError(undefined);
    setSiteLoading(true);
    await store.actions.loadSite();
    if (!mountedRef.current) return;
    setSiteLoading(false);
    const s = store.getState();
    if (s.site === undefined) setSiteError(s.lastError ?? new Error('GET /site failed'));
  }, [store]);
  useEffect(() => {
    mountedRef.current = true;
    void loadSite();
    return () => {
      mountedRef.current = false;
    };
  }, [loadSite]);
  const id = useId();
  const [tab, setTab] = useState<'unix' | 'windows'>('unix');
  // After mount, not in the initializer: the server render (and hydration) must match, and Node has a
  // `navigator` of its own, which describes the server. A layout effect, so the browser never paints
  // the default tab first.
  const [mobile, setMobile] = useState(false);
  useIsomorphicLayoutEffect(() => {
    setTab(detectOs());
    setMobile(detectMobile());
  }, []);
  const [joined, setJoined] = useState<MachineView>();
  /** Ids online when the dialog opened (captured from the first connected-mode list). */
  const baseline = useRef<Set<string> | null>(null);
  const onConnectedRef = useRef(onConnected);
  useEffect(() => {
    onConnectedRef.current = onConnected;
  });

  useEffect(() => {
    if (!loaded || joined) return;
    if (baseline.current === null) {
      baseline.current = new Set(machines.filter((m) => m.online).map((m) => m.id));
      return;
    }
    const known = baseline.current;
    const fresh = machines.find((m) => m.online && !known.has(m.id));
    if (!fresh) {
      // A known computer that went offline counts as new when it comes back.
      for (const m of machines) if (!m.online) known.delete(m.id);
      return;
    }
    setJoined(fresh);
    onConnectedRef.current?.(fresh);
  }, [loaded, machines, joined]);

  const dialog = variant === 'dialog';
  const panel = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  useEffect(() => {
    onCloseRef.current = onClose;
  });
  useEffect(() => {
    if (!dialog) return;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    panel.current?.focus();
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onCloseRef.current?.();
      }
    };
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('keydown', onKeyDown, true);
      previous?.focus();
    };
  }, [dialog]);

  /** Keeps Tab inside the dialog. */
  const trapTab = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (!dialog || e.key !== 'Tab' || !panel.current) return;
    const nodes = Array.from(panel.current.querySelectorAll<HTMLElement>(FOCUSABLE));
    if (nodes.length === 0) return;
    const first = nodes[0]!;
    const last = nodes[nodes.length - 1]!;
    if (e.shiftKey && (document.activeElement === first || document.activeElement === panel.current)) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  };

  const onTabKey = (e: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight' && e.key !== 'Home' && e.key !== 'End') return;
    e.preventDefault();
    const next = tab === 'unix' ? 'windows' : 'unix';
    const to = e.key === 'Home' ? 'unix' : e.key === 'End' ? 'windows' : next;
    setTab(to);
    document.getElementById(`${id}-tab-${to}`)?.focus();
  };


  const body = (
    <div
      ref={panel}
      className={cx('uc-connect', dialog ? 'uc-dialog uc-connect-dialog' : 'uc-connect-inline', className)}
      {...(dialog ? { role: 'dialog', 'aria-modal': true, tabIndex: -1 } : { role: 'region' })}
      aria-labelledby={`${id}-title`}
      aria-describedby={`${id}-desc`}
      lang={locale}
      onKeyDown={trapTab}
    >
      <div className="uc-connect-head">
        <span className="uc-connect-icon" aria-hidden>
          <Laptop />
        </span>
        <div className="uc-connect-heading">
          <h2 id={`${id}-title`} className="uc-connect-title">
            {t.connectTitle}
          </h2>
          <p id={`${id}-desc`} className="uc-connect-subtitle">
            {t.connectSubtitle}
          </p>
        </div>
      </div>

      <div className="uc-connect-steps">
        <div className="uc-connect-step">
          <div className="uc-connect-step-body">
            <h3 className="uc-connect-step-title">{t.connectOneCommand}</h3>
            {origin ? (
              <CopyCommand command={`uncage connect ${origin}`} />
            ) : siteError !== undefined ? (
              <div className="uc-banner" data-tone="err" role="alert">
                <span className="uc-banner-text">{t.siteLoadFailed(errorMessage(t, siteError))}</span>
                <button type="button" className="uc-btn uc-btn-secondary uc-btn-sm" disabled={siteLoading} onClick={() => void loadSite()}>
                  {t.retry}
                </button>
              </div>
            ) : (
              <p className="uc-connect-muted">{t.loadingCommands}</p>
            )}
            <p className="uc-connect-note">{t.connectOneCommandNote}</p>
            {install?.connectUrl && /^uncage:\/\/connect\?/i.test(install.connectUrl) && !mobile && (
              <p className="uc-connect-oneclick">
                <a className="uc-connect-oneclick-link" href={install.connectUrl}>
                  {t.connectOneClick}
                </a>
                <span className="uc-connect-note">{t.connectOneClickHint}</span>
              </p>
            )}
            {install && (
              <div className="uc-connect-alt">
                <p className="uc-connect-note">{t.connectInstallFirst}</p>
                <div className="uc-tabs" role="tablist" aria-label={t.osTabs}>
                  {(['unix', 'windows'] as const).map((k) => (
                    <button
                      key={k}
                      id={`${id}-tab-${k}`}
                      type="button"
                      role="tab"
                      className="uc-tab"
                      aria-selected={tab === k}
                      aria-controls={`${id}-panel`}
                      tabIndex={tab === k ? 0 : -1}
                      onClick={() => setTab(k)}
                      onKeyDown={onTabKey}
                    >
                      {k === 'unix' ? t.osUnix : t.osWindows}
                    </button>
                  ))}
                </div>
                <div id={`${id}-panel`} role="tabpanel" aria-labelledby={`${id}-tab-${tab}`} className="uc-tabpanel">
                  {tab === 'unix' ? (
                    <CopyCommand command={install.install} />
                  ) : install.windows ? (
                    <CopyCommand command={install.windows} />
                  ) : (
                    // A site without a Windows installer: its choice, not a promise.
                    <p className="uc-connect-muted">{t.windowsNotOffered}</p>
                  )}
                </div>
              </div>
            )}
          </div>
        </div>
      </div>

      <p className="uc-connect-status" role="status" data-state={joined ? 'connected' : 'waiting'}>
        {joined ? <CheckCircle2 className="uc-connect-ok" aria-hidden /> : <span className="uc-live-dot" aria-hidden />}
        <span>{joined ? t.computerConnected(joined.name) : t.waitingForComputer}</span>
      </p>

      <details className="uc-connect-more">
        <summary>
          <ChevronRight className="uc-connect-chevron" aria-hidden />
          <span>{t.noBrowserTitle}</span>
        </summary>
        <div className="uc-connect-more-body">
          <ConnectHeadless />
        </div>
      </details>

      {dialog && (
        <div className="uc-dialog-actions">
          <button type="button" className={cx('uc-btn', joined ? 'uc-btn-primary' : 'uc-btn-secondary')} onClick={() => onClose?.()}>
            {joined ? t.done : t.cancel}
          </button>
        </div>
      )}
    </div>
  );

  if (!dialog) return body;
  return (
    <div className="uc-dialog-backdrop" onPointerDown={(e) => e.target === e.currentTarget && onClose?.()}>
      {body}
    </div>
  );
}
