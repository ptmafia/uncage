import { useConnection, useUncageError } from '@uncage/react';
import { CloudOff, RefreshCw, X } from 'lucide-react';
import type { JSX } from 'react';
import { useChatController, useUi } from '../context.js';
import { errorText } from '../i18n.js';

/**
 * Banners above the conversation: the session's stream is reconnecting, offline (the client gave
 * up after repeated failures) or failed (refused), each terminal state with Retry; or the last
 * request failed (dismissable). Renders nothing when all is well (a hidden tab's pause included).
 */
export function ConnectionBanner(): JSX.Element | null {
  const { t } = useUi();
  const { sessionId } = useChatController();
  const { state, error: streamError, reconnect } = useConnection(sessionId);
  const { error, dismiss } = useUncageError();
  const conn = sessionId && (state === 'reconnecting' || state === 'offline' || state === 'failed') ? state : undefined;
  if (!conn && !error) return null;
  const shown = error && errorText(t, error);
  return (
    <div className="uc-banners">
      {conn && (
        <div className="uc-banner" data-tone={conn === 'reconnecting' ? 'warn' : 'err'} role="status">
          {conn === 'reconnecting' ? <RefreshCw aria-hidden /> : <CloudOff aria-hidden />}
          <span className="uc-banner-text">
            {conn === 'reconnecting' ? t.reconnecting : conn === 'offline' ? t.offline : t.streamFailed(streamError ? errorText(t, streamError).message : '')}
          </span>
          {conn !== 'reconnecting' && (
            <button type="button" className="uc-btn uc-btn-secondary uc-btn-sm" onClick={reconnect}>
              {t.retry}
            </button>
          )}
        </div>
      )}
      {shown && (
        <div className="uc-banner" data-tone="err" role="alert">
          <span className="uc-banner-text">{shown.message}</span>
          <button type="button" className="uc-btn uc-btn-ghost uc-btn-icon-sm" aria-label={t.dismiss} onClick={dismiss}>
            <X aria-hidden />
          </button>
        </div>
      )}
    </div>
  );
}
