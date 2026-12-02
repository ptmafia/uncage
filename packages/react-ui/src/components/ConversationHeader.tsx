import { weakerIsolation } from '@uncage/protocol';
import { ShieldAlert } from 'lucide-react';
import { useState, type JSX } from 'react';
import { useChatController, useRuntimeInfo, useSessionInfo, useTarget, useUi } from '../context.js';
import { ConnectMachine } from './ConnectMachine.js';
import { MachineStatus } from './MachineStatus.js';
import { RuntimeIcon } from './RuntimeIcon.js';
import { iconOf } from './RuntimeSelector.js';

/**
 * Title row: the open session's title and runtime, and the computer it runs on (with a picker for
 * new sessions). Says so when the computer's OS sandbox is weak ("Weaker isolation on this
 * computer") or when the computer does not report its runtimes ("Runtime status unknown").
 */
export function ConversationHeader(): JSX.Element | null {
  const { t } = useUi();
  const { sessionId, setMachineId, startNewSession, install } = useChatController();
  const [connecting, setConnecting] = useState(false);
  const session = useSessionInfo(sessionId);
  const { machineId, runtimeId } = useTarget();
  const { machine, runtime, reported, name } = useRuntimeInfo(machineId, runtimeId);
  const showSession = sessionId !== undefined;
  if (!showSession && !machine) return null;
  return (
    <header className="uc-header">
      {showSession && (
        <>
          <h2 className="uc-header-title" title={session?.title}>
            {session?.title ?? t.untitled}
          </h2>
          {runtimeId !== undefined && (
            <span className="uc-pill" data-tone="neutral">
              <RuntimeIcon runtime={runtime ? iconOf(runtime) : { displayName: name }} />
              {name}
            </span>
          )}
        </>
      )}
      {machine && !reported && !machine.awaitingAgent && (
        <span className="uc-pill" data-tone="neutral" title={t.runtimeUnknownHint}>
          {t.runtimeUnknown}
        </span>
      )}
      {runtime && weakerIsolation(runtime) && (
        <span className="uc-pill uc-pill-icon" data-tone="warn" title={t.weakerIsolationHint}>
          <ShieldAlert aria-hidden />
          {t.weakerIsolation}
        </span>
      )}
      <div className="uc-header-end">
        <MachineStatus
          {...(machineId !== undefined ? { selectedId: machineId } : {})}
          onSelect={(m) => {
            setMachineId(m.id);
            // Another computer for an open session: start a new one there.
            if (showSession && m.id !== machineId) startNewSession();
          }}
          onConnect={() => setConnecting(true)}
        />
      </div>
      {connecting && (
        <ConnectMachine
          variant="dialog"
          {...(install ? { install } : {})}
          onClose={() => setConnecting(false)}
          onConnected={(m) => {
            setMachineId(m.id);
            if (showSession) startNewSession();
          }}
        />
      )}
    </header>
  );
}
