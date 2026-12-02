import type { PermissionMapping } from '@uncage/protocol';
import type { RunPermission } from '@uncage/react';
import { ChevronDown, Shield, ShieldAlert } from 'lucide-react';
import { useEffect, useId, useRef, useState, type JSX } from 'react';
import { useUi } from '../../context.js';
import type { ComposerModel } from './model.js';
import { Popover } from './Popover.js';

const GRANT: RunPermission = 'grant';

/**
 * "The agent will act without asking … Continue?" — Cancel (focused) / Enable. Modal: Esc
 * cancels and Tab cycles between the two buttons wherever focus is (also after a click on the
 * dialog's text, which focuses the dialog itself).
 */
function GrantConfirm({ onCancel, onConfirm }: { onCancel(): void; onConfirm(): void }): JSX.Element {
  const { t } = useUi();
  const id = useId();
  const dialog = useRef<HTMLDivElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const confirm = useRef<HTMLButtonElement>(null);
  const onCancelRef = useRef(onCancel);
  useEffect(() => {
    onCancelRef.current = onCancel;
  });
  useEffect(() => {
    cancel.current?.focus();
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onCancelRef.current();
      } else if (e.key === 'Tab') {
        e.preventDefault();
        const order = e.shiftKey ? [confirm, cancel] : [cancel, confirm];
        // From either button go to the other; from anywhere else start at the first.
        const next = document.activeElement === order[0]!.current ? order[1]! : order[0]!;
        next.current?.focus();
      }
    };
    // Capture phase on the document: works whatever holds focus (body, the dialog, a button).
    document.addEventListener('keydown', onKeyDown, true);
    return () => document.removeEventListener('keydown', onKeyDown, true);
  }, []);
  return (
    <div className="uc-dialog-backdrop" onPointerDown={(e) => e.target === e.currentTarget && onCancel()}>
      <div
        ref={dialog}
        role="alertdialog"
        aria-modal="true"
        aria-labelledby={`${id}-title`}
        aria-describedby={`${id}-desc`}
        className="uc-dialog"
        tabIndex={-1}
      >
        <div className="uc-dialog-head">
          <span className="uc-dialog-icon" aria-hidden>
            <ShieldAlert />
          </span>
          <h2 id={`${id}-title`} className="uc-dialog-title">
            {t.permissions.grant}
          </h2>
        </div>
        <p id={`${id}-desc`} className="uc-dialog-body">
          {t.grantConfirm}
        </p>
        <div className="uc-dialog-actions">
          <button ref={cancel} type="button" className="uc-btn uc-btn-secondary" onClick={onCancel}>
            {t.cancel}
          </button>
          <button ref={confirm} type="button" className="uc-btn uc-btn-danger" onClick={onConfirm}>
            {t.enable}
          </button>
        </div>
      </div>
    </div>
  );
}

/**
 * Permission tier picker (shield icon): `read`, `write`, `grant`, up to the site's `maxPermission`.
 * A tier the runtime maps to no exact native mode is labelled "not exact". Choosing `grant` asks for
 * confirmation. The tier applies to the next run.
 */
export function PermissionMenu({
  model: m,
  disabled = false,
  permissions,
}: {
  model: ComposerModel;
  disabled?: boolean;
  /** The runtime's tier mappings (absent: not reported). */
  permissions?: Partial<Record<RunPermission, PermissionMapping>>;
}): JSX.Element | null {
  const { t } = useUi();
  const [confirming, setConfirming] = useState(false);
  const trigger = useRef<HTMLButtonElement | null>(null);
  if (m.permissions.length === 0) return null;
  const current = m.permission;
  const full = current === GRANT;
  const label = t.permissions[current];
  const done = () => {
    setConfirming(false);
    trigger.current?.focus();
  };
  return (
    <>
      <Popover
        label={t.permissionTitle}
        triggerLabel={t.labelled(t.permissionTitle, label)}
        triggerRef={trigger}
        {...(full ? { triggerTone: 'err' as const } : {})}
        trigger={
          <>
            {full ? <ShieldAlert aria-hidden /> : <Shield aria-hidden />}
            <span className="uc-tool-label">{label}</span>
            <ChevronDown className="uc-tool-chevron" aria-hidden />
          </>
        }
        disabled={disabled}
        items={m.permissions.map((p) => {
          const inexact = permissions?.[p]?.exact === false;
          return {
            id: p,
            label: t.permissions[p],
            description: t.permissionHints[p],
            checked: p === current,
            ...(p === GRANT ? { tone: 'err' as const } : {}),
            ...(inexact
              ? {
                  srDescription: t.notExactHint,
                  extra: (
                    <span className="uc-menu-tag" title={t.notExactHint}>
                      {t.notExact}
                    </span>
                  ),
                }
              : {}),
          };
        })}
        onSelect={(id) => {
          if (id === current) return;
          if (id === GRANT) setConfirming(true);
          else m.setPermission(id as RunPermission);
        }}
        {...(m.active ? { footnote: t.appliesNextRun } : {})}
      />
      {confirming && (
        <GrantConfirm
          onCancel={done}
          onConfirm={() => {
            done();
            m.setPermission(GRANT);
          }}
        />
      )}
    </>
  );
}
