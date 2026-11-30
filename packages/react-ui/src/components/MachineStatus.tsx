import { useMachines, type MachineView } from '@uncage/react';
import { ChevronDown } from 'lucide-react';
import { useRef, type JSX } from 'react';
import { useUi } from '../context.js';
import { Popover } from './composer/Popover.js';
import { machineState } from './MachineList.js';
import { RuntimeIcon } from './RuntimeIcon.js';
import { iconOf } from './RuntimeSelector.js';

const CONNECT_ID = '__connect__';

export interface MachineStatusProps {
  /** The computer shown (the open session's, or the one new sessions start on). */
  selectedId?: string;
  /** Called after a computer is picked from the menu. */
  onSelect?(machine: MachineView): void;
  /** Adds "Connect another computer…" to the menu (`<AgentChat>` opens `<ConnectMachine>`). */
  onConnect?(): void;
}

/**
 * The computer the conversation runs on (online dot + name) as a menu button. The menu lists the
 * user's computers with their status and runtimes. Renders nothing before any computer is known.
 */
export function MachineStatus({ selectedId, onSelect, onConnect }: MachineStatusProps): JSX.Element | null {
  const { t } = useUi();
  const { machines } = useMachines();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const current = machines.find((m) => m.id === selectedId);
  if (machines.length === 0) return null;
  const now = Date.now();
  const status = (m: MachineView) => machineState(t, m, now);
  const name = current?.name ?? t.machineLabel;
  const online = current?.online === true;
  return (
    <Popover
      label={t.machinePicker}
      triggerLabel={t.machineStatus(name, online, current?.awaitingAgent)}
      triggerClassName="uc-machine-trigger"
      triggerRef={triggerRef}
      align="end"
      side="bottom"
      trigger={
        <>
          <span className="uc-machine-dot" data-online={online || undefined} aria-hidden />
          <span className="uc-machine-name">{name}</span>
          <ChevronDown className="uc-tool-chevron" aria-hidden />
        </>
      }
      items={[
        ...machines.map((m) => ({
          id: m.id,
          label: m.name,
          description: `${t.osName(m.os)} · ${status(m)}`,
          checked: m.id === current?.id,
          ...(m.runtimes && m.runtimes.length > 0
            ? {
                // The icons are decoration; screen readers get the runtime names in the description.
                srDescription: m.runtimes.map((r) => r.displayName ?? r.id).join(', '),
                extra: (
                  <span className="uc-menu-icons" aria-hidden>
                    {m.runtimes.map((r) => (
                      <RuntimeIcon key={r.id} runtime={iconOf(r)} />
                    ))}
                  </span>
                ),
              }
            : {}),
        })),
        ...(onConnect ? [{ id: CONNECT_ID, label: t.connectAnother, action: true }] : []),
      ]}
      onSelect={(id) => {
        if (id === CONNECT_ID) {
          onConnect?.();
          return;
        }
        const m = machines.find((x) => x.id === id);
        if (m) onSelect?.(m);
      }}
    />
  );
}
