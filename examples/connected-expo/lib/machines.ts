/**
 * How the app shows a computer and its runtimes, with no silent downgrade (spec §6.4): an
 * unavailable runtime is listed disabled with its `reason` / `hint`; a weak or absent OS sandbox
 * says "Weaker isolation on this computer"; a computer that reports no runtimes (an older agent)
 * says "Runtime status unknown" and the agent decides.
 */
import type { MachineView, RuntimeView } from '@uncage/react';

export const WEAKER_ISOLATION = 'Weaker isolation on this computer';
export const RUNTIME_STATUS_UNKNOWN = 'Runtime status unknown';

export interface RuntimeRow {
  id: string;
  label: string;
  available: boolean;
  /** Version when available; reason · hint when not. */
  detail?: string;
  notes: string[];
}

const label = (r: RuntimeView) => r.displayName ?? r.id;
const detail = (r: RuntimeView) => (r.available ? r.version : [r.reason, r.hint].filter(Boolean).join(' · ') || 'Unavailable');

export function runtimeRows(m: MachineView): { unknown: boolean; rows: RuntimeRow[] } {
  if (!m.runtimes) return { unknown: true, rows: [] };
  return {
    unknown: false,
    rows: m.runtimes.map((r) => {
      const d = detail(r);
      return {
        id: r.id,
        label: label(r),
        available: r.available,
        ...(d ? { detail: d } : {}),
        notes: r.outerSandbox === 'weak' || r.outerSandbox === 'none' ? [WEAKER_ISOLATION] : [],
      };
    }),
  };
}

/** Picker options for "New chat" on a computer: unavailable runtimes disabled with why. */
export function runtimeOptions(m: MachineView | undefined): Array<{ value: string; label: string; hint?: string; disabled: boolean }> {
  return (m?.runtimes ?? []).map((r) => {
    const d = detail(r);
    return { value: r.id, label: label(r), ...(d ? { hint: d } : {}), disabled: !r.available };
  });
}

export function machineStatus(m: MachineView): string {
  if (m.online) return 'Online';
  return m.awaitingAgent ? 'Not connected yet' : 'Offline';
}
