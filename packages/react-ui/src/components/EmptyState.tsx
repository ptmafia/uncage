import { useStoreSelector } from '@uncage/react';
import type { JSX } from 'react';
import { useChatController, useRuntimeInfo, useUi } from '../context.js';
import { ConnectMachine } from './ConnectMachine.js';
import { RuntimeSelector } from './RuntimeSelector.js';

/**
 * No session open: serif greeting, the computer's runtimes to choose from and starter prompts
 * (2-column grid). With no computer connected: "Connect your computer" (`<ConnectMachine>`, with the
 * headless ticket option).
 */
export function EmptyState(): JSX.Element {
  const { t } = useUi();
  const { machineId, runtimeId, setRuntimeId, starterPrompts, newDraft, install } = useChatController();
  const { runtime, reported, name } = useRuntimeInfo(machineId, runtimeId);
  const noMachine = useStoreSelector((s) => s.machinesLoaded && s.machines.length === 0);
  const ready = runtime?.available === true || (!reported && runtimeId !== undefined);
  if (noMachine) {
    return (
      <div className="uc-empty uc-empty-connect">
        <ConnectMachine variant="inline" {...(install ? { install } : {})} />
      </div>
    );
  }
  return (
    <div className="uc-empty">
      <h1 className="uc-empty-title">{t.startWith(name)}</h1>
      <RuntimeSelector {...(machineId !== undefined ? { machineId } : {})} {...(runtimeId !== undefined ? { value: runtimeId } : {})} onChange={setRuntimeId} />
      {starterPrompts.length > 0 && newDraft && (
        <section className="uc-starters" aria-label={t.starterPrompts}>
          {starterPrompts.map((p) => (
            <button
              key={p}
              type="button"
              className="uc-starter"
              disabled={!ready || newDraft.committing}
              onClick={() => {
                newDraft.setText(p);
                void newDraft.commit(p);
              }}
            >
              {p}
            </button>
          ))}
        </section>
      )}
    </div>
  );
}
