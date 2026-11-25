import type { AssistantMessageItem } from '@uncage/react';
import type { JSX, ReactNode } from 'react';
import { cx, useNow, useRuntimeInfo, useTarget, useUi } from '../context.js';
import { FullFile } from './FullFile.js';
import { Markdown } from './Markdown.js';

/**
 * Name line above an answer: monogram, runtime name, optional status and elapsed time. While
 * `live`, the monogram's ring breathes — the only moving element on screen.
 */
export function Byline({ live, status, elapsed }: { live: boolean; status?: ReactNode; elapsed?: string }): JSX.Element {
  const { machineId, runtimeId } = useTarget();
  const { name } = useRuntimeInfo(machineId, runtimeId);
  return (
    <div className="uc-byline" data-live={live || undefined}>
      <span className={cx('uc-avatar', live && 'uc-breathe')} aria-hidden>
        {name.charAt(0).toUpperCase()}
      </span>
      <span className="uc-byline-name">{name}</span>
      {status !== undefined && (
        <>
          <span className="uc-sep" aria-hidden>
            ·
          </span>
          <span className="uc-byline-status">{status}</span>
        </>
      )}
      {elapsed !== undefined && (
        <>
          <span className="uc-sep" aria-hidden>
            ·
          </span>
          <span className="uc-tabular">{elapsed}</span>
        </>
      )}
    </div>
  );
}

/**
 * An assistant answer: byline (name, and elapsed time while streaming) and Markdown body. No bubble.
 * An answer too long for the event log shows its preview and a link to the whole text.
 */
export function AssistantMessage({ message }: { message: AssistantMessageItem }): JSX.Element {
  const { t } = useUi();
  const now = useNow(message.streaming);
  return (
    <div className="uc-assistant">
      <Byline live={message.streaming} {...(message.streaming ? { elapsed: t.elapsed(now - Date.parse(message.at)) } : {})} />
      <Markdown text={message.text} />
      <FullFile item={message} fields={['text']} className="uc-step-file uc-message-file" />
    </div>
  );
}
