import { Brain, ChevronDown } from 'lucide-react';
import type { JSX } from 'react';
import { useUi } from '../../context.js';
import { effortLabel } from '../../i18n.js';
import type { ComposerModel } from './model.js';
import { Popover } from './Popover.js';

const DEFAULT_ID = '__default__';

/** Reasoning effort picker (brain icon) over the levels the runtime reports; hidden when it reports none. */
export function EffortMenu({ model: m, disabled = false }: { model: ComposerModel; disabled?: boolean }): JSX.Element | null {
  const { t } = useUi();
  if (m.efforts.length === 0) return null;
  const current = m.effort;
  const label = current === undefined ? t.defaultOption : effortLabel(t, current);
  return (
    <Popover
      label={t.effortTitle}
      triggerLabel={t.labelled(t.effortTitle, label)}
      trigger={
        <>
          <Brain aria-hidden />
          <span className="uc-tool-label">{current === undefined ? t.effortTitle : label}</span>
          <ChevronDown className="uc-tool-chevron" aria-hidden />
        </>
      }
      disabled={disabled}
      items={[
        { id: DEFAULT_ID, label: t.defaultOption, description: t.defaultHint, checked: current === undefined },
        ...m.efforts.map((e) => ({
          id: e,
          label: effortLabel(t, e),
          ...(t.effortHints[e] ? { description: t.effortHints[e] } : {}),
          checked: e === current,
        })),
      ]}
      onSelect={(id) => {
        const next = id === DEFAULT_ID ? undefined : id;
        if (next !== current) m.setEffort(next ?? null);
      }}
      {...(m.active ? { footnote: t.appliesNextRun } : {})}
    />
  );
}
