import type { PairInfoResponse, UncageClient } from '@uncage/client';
import { isLoopbackCallback } from '@uncage/protocol';
import { CheckCircle2, Laptop, XCircle } from 'lucide-react';
import { useEffect, useId, useRef, useState, type JSX } from 'react';
import { cx, UncageUIProvider, useUi } from '../context.js';
import { errorMessage, type Locale, type Strings } from '../i18n.js';
import { useClientOf } from './with-store.js';

/** The query of the pair link the computer opened (`?challenge=…&callback=…&state=…`). Missing values are sent as empty, and the hub says what is wrong. */
export interface PairParams {
  challenge?: string | null;
  callback?: string | null;
  state?: string | null;
}

export interface PairPageProps {
  /** The hub client (else the surrounding `<UncageProvider>`'s). */
  client?: UncageClient;
  /** From the page URL, e.g. `Object.fromEntries(new URLSearchParams(location.search))`. */
  params: PairParams;
  /** "Switch account" link (the site's sign-out / account chooser); also "Sign in" when signed out. */
  switchAccountHref?: string;
  /** Called with the hub's loopback redirect after approval. Default: `location.assign(url)`. */
  onRedirect?(url: string): void;
  /** Called after Cancel (nothing is approved). */
  onCancel?(): void;
  locale?: Locale;
  /** Sets `data-theme` on the root (default `'auto'`). */
  theme?: 'light' | 'dark' | 'auto';
  className?: string;
}

type Phase =
  | { kind: 'loading' }
  | { kind: 'error'; message: string; signedOut: boolean }
  | { kind: 'ready'; info: PairInfoResponse; approving: boolean; error?: string }
  | { kind: 'approved' }
  | { kind: 'cancelled' };

const asError = (t: Strings, e: unknown): { message: string; signedOut: boolean } => ({
  message: errorMessage(t, e),
  signedOut: (e as { status?: unknown } | null)?.status === 401,
});

/**
 * The site's pair page (`<basePath>/pair`, RFC 8252 loopback flow): the computer that ran
 * `uncage connect <site>` opened it. Shows the signed-in account ("Signed in as …", with a switch
 * link), the site origin and what its manifest lets it ask of the computer, then "Connect this
 * computer" → `approvePair` → the hub's one-time `http://127.0.0.1:<port>/cb?code=…` redirect. The
 * hub refuses any other callback; that error (and an expired or malformed request) is shown as the
 * hub words it. Serve it on the site's own origin, behind the normal sign-in, and refuse framing
 * (`frame-ancestors 'none'`).
 */
export function PairPage(props: PairPageProps): JSX.Element {
  if (props.locale === undefined) return <PairPageView {...props} />;
  return (
    <UncageUIProvider locale={props.locale}>
      <PairPageView {...props} />
    </UncageUIProvider>
  );
}

/** `http://127.0.0.1:<port>/cb?…`: the callback the hub accepts, with its query. */
function isLoopbackRedirect(url: string): boolean {
  try {
    const u = new URL(url);
    return u.hash === '' && u.username === '' && u.password === '' && isLoopbackCallback(`${u.protocol}//${u.host}${u.pathname}`);
  } catch {
    return false;
  }
}

function PairPageView({ client: clientProp, params, switchAccountHref, onRedirect, onCancel, theme = 'auto', className }: PairPageProps): JSX.Element {
  const { t, locale } = useUi();
  const client = useClientOf(clientProp, 'PairPage');
  const titleId = useId();
  const req = { challenge: params.challenge ?? '', callback: params.callback ?? '', state: params.state ?? '' };
  const key = `${req.challenge}\n${req.callback}\n${req.state}`;
  const [phase, setPhase] = useState<Phase>({ kind: 'loading' });
  const tRef = useRef(t);
  tRef.current = t;

  useEffect(() => {
    let live = true;
    setPhase({ kind: 'loading' });
    const [challenge, callback, state] = key.split('\n') as [string, string, string];
    client.pairInfo({ challenge, callback, state }).then(
      (info) => live && setPhase({ kind: 'ready', info, approving: false }),
      (e: unknown) => live && setPhase({ kind: 'error', ...asError(tRef.current, e) }),
    );
    return () => {
      live = false;
    };
  }, [client, key]);

  // Two clicks in one frame both see `approving: false` in their render's closure: the ref stops the second.
  const approving = useRef(false);
  const approve = async () => {
    if (phase.kind !== 'ready' || phase.approving || approving.current) return;
    approving.current = true;
    setPhase({ ...phase, approving: true, error: undefined } as Phase);
    try {
      const { redirect } = await client.approvePair(req);
      // Defense in depth (the hub already checks): only ever navigate to the loopback callback.
      if (!isLoopbackRedirect(redirect)) throw new Error(t.pairBadRedirect);
      setPhase({ kind: 'approved' });
      (onRedirect ?? ((url: string) => window.location.assign(url)))(redirect);
    } catch (e) {
      setPhase({ kind: 'ready', info: phase.info, approving: false, error: asError(t, e).message });
    } finally {
      approving.current = false;
    }
  };

  let content: JSX.Element;
  if (phase.kind === 'loading') {
    content = (
      <p className="uc-connect-muted" role="status">
        {t.pairLoading}
      </p>
    );
  } else if (phase.kind === 'error') {
    content = (
      <>
        <p className="uc-approve-result" role="alert" data-tone="err">
          <XCircle aria-hidden />
          <span>{phase.message}</span>
        </p>
        {phase.signedOut && switchAccountHref && (
          <div className="uc-dialog-actions">
            <a className="uc-btn uc-btn-primary" href={switchAccountHref}>
              {t.pairSignIn}
            </a>
          </div>
        )}
      </>
    );
  } else if (phase.kind === 'approved') {
    content = (
      <p className="uc-approve-result" role="status" data-tone="ok">
        <CheckCircle2 aria-hidden />
        <span>{t.pairApproved}</span>
      </p>
    );
  } else if (phase.kind === 'cancelled') {
    content = (
      <p className="uc-approve-result" role="status" data-tone="neutral">
        <XCircle aria-hidden />
        <span>{t.pairCancelled}</span>
      </p>
    );
  } else {
    const { info } = phase;
    const m = info.manifest;
    const account = info.account ? (info.account.label || info.account.id) : undefined;
    const list = (items: string[]) =>
      items.length === 0 ? (
        t.pairNone
      ) : (
        <span className="uc-pair-chips">
          {items.map((x) => (
            <code key={x} className="uc-pair-chip">
              {x}
            </code>
          ))}
        </span>
      );
    content = (
      <>
        <p className="uc-approve-body">
          {t.pairIntro} <strong className="uc-pair-origin">{info.origin}</strong>.
        </p>
        {account === undefined ? (
          // An older hub (or a label it could not read): say so rather than drop the account check.
          <p className="uc-pair-account" data-unknown="true" role="note">
            <span>{t.pairAccountUnknown}</span>
            {switchAccountHref && (
              <a className="uc-pair-link" href={switchAccountHref}>
                {t.pairSwitch}
              </a>
            )}
          </p>
        ) : (
          <p className="uc-pair-account">
            <span>{t.pairSignedInAs(account)}</span>
            {switchAccountHref && (
              <a className="uc-pair-link" href={switchAccountHref}>
                {t.pairSwitch}
              </a>
            )}
          </p>
        )}
        <section className="uc-pair-allow" aria-labelledby={`${titleId}-allow`}>
          <h2 id={`${titleId}-allow`} className="uc-pair-allow-title">
            {t.pairAllowTitle}
          </h2>
          <dl className="uc-pair-manifest">
            <dt>{t.pairFiles}</dt>
            <dd>{m.files === 'workspace' ? t.pairFilesWorkspace : String(m.files)}</dd>
            <dt>{t.pairNetwork}</dt>
            <dd>{m.network.allow.length === 0 ? t.pairNetworkNone : list(m.network.allow)}</dd>
            <dt>{t.pairShell}</dt>
            <dd>{m.shell === 'none' ? t.pairShellNone : m.shell === 'workspace' ? t.pairShellWorkspace : String(m.shell)}</dd>
            <dt>{t.pairTools}</dt>
            <dd>{list(m.tools)}</dd>
            <dt>{t.pairSkills}</dt>
            <dd>{list(m.skills)}</dd>
            <dt>{t.pairMaxPermission}</dt>
            <dd>{t.permissions[m.maxPermission] ?? String(m.maxPermission)}</dd>
          </dl>
          <p className="uc-connect-note">{t.pairConfirmNote}</p>
        </section>
        {phase.error && (
          <p className="uc-banner" data-tone="err" role="alert">
            <span className="uc-banner-text">{phase.error}</span>
          </p>
        )}
        <div className="uc-dialog-actions">
          <button
            type="button"
            className="uc-btn uc-btn-secondary"
            disabled={phase.approving}
            onClick={() => {
              setPhase({ kind: 'cancelled' });
              onCancel?.();
            }}
          >
            {t.cancel}
          </button>
          <button type="button" className="uc-btn uc-btn-primary" disabled={phase.approving} aria-busy={phase.approving || undefined} onClick={() => void approve()}>
            {phase.approving && <span className="uc-spinner" aria-hidden />}
            {t.pairConnect}
          </button>
        </div>
      </>
    );
  }

  return (
    <div className={cx('uc-root', 'uc-approve-page', 'uc-pair-page', className)} data-theme={theme} lang={locale}>
      <section className="uc-dialog uc-approve uc-pair" aria-labelledby={titleId}>
        <div className="uc-dialog-head">
          <span className="uc-connect-icon" aria-hidden>
            <Laptop />
          </span>
          <h1 id={titleId} className="uc-dialog-title">
            {t.pairTitle}
          </h1>
        </div>
        {content}
      </section>
    </div>
  );
}
