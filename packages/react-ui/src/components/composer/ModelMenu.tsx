import { ChevronDown, Sparkles } from 'lucide-react';
import type { JSX } from 'react';
import { useUi } from '../../context.js';
import type { ComposerModel } from './model.js';
import { Popover } from './Popover.js';

const DEFAULT_ID = '__default__';

/**
 * Model picker (sparkle icon) over the models the runtime reports; "Default" clears the choice
 * (the runtime's own default). Hidden when the runtime reports none. Changing it updates the
 * session's settings on the hub (they apply from the next run).
 */
export function ModelMenu({ model: m, disabled = false }: { model: ComposerModel; disabled?: boolean }): JSX.Element | null {
  const { t } = useUi();
  if (m.models.length === 0) return null;
  const current = m.model;
  const label = current === undefined ? t.defaultOption : (m.models.find((x) => x.id === current)?.label ?? current);
  return (
    <Popover
      label={t.modelTitle}
      triggerLabel={t.labelled(t.modelTitle, label)}
      trigger={
        <>
          <Sparkles aria-hidden />
          <span className="uc-tool-label">{label}</span>
          <ChevronDown className="uc-tool-chevron" aria-hidden />
        </>
      }
      disabled={disabled}
      items={[
        { id: DEFAULT_ID, label: t.defaultOption, description: t.defaultHint, checked: current === undefined },
        ...m.models.map((x) => ({
          id: x.id,
          label: x.label,
          ...(x.description ? { description: x.description } : {}),
          checked: x.id === current,
        })),
      ]}
      onSelect={(id) => {
        const next = id === DEFAULT_ID ? undefined : id;
        if (next !== current) m.setModel(next ?? null);
      }}
      {...(m.active ? { footnote: t.appliesNextRun } : {})}
    />
  );
}

