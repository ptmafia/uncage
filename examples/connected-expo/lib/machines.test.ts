import type { MachineView } from '@uncage/react';
import { describe, expect, it } from 'vitest';
import { machineStatus, runtimeOptions, runtimeRows, WEAKER_ISOLATION, RUNTIME_STATUS_UNKNOWN } from './machines';

const machine = (over: Partial<MachineView> = {}): MachineView => ({
  id: 'm1',
  name: 'mac',
  os: 'darwin',
  lastSeenAt: '2026-11-19T12:00:00.000Z',
  online: true,
  runtimes: [
    { id: 'claude', displayName: 'Claude Code', available: true, version: '2.1.318', outerSandbox: 'seatbelt' },
    { id: 'codex', displayName: 'Codex', available: false, reason: 'not_installed', hint: 'npm i -g @openai/codex && codex login' },
  ],
  ...over,
});

describe('no silent downgrade', () => {
  it('lists unavailable runtimes disabled with their reason and hint', () => {
    expect(runtimeOptions(machine())).toEqual([
      { value: 'claude', label: 'Claude Code', hint: '2.1.318', disabled: false },
      { value: 'codex', label: 'Codex', hint: 'not_installed · npm i -g @openai/codex && codex login', disabled: true },
    ]);
  });

  it('a weak or absent OS sandbox says "Weaker isolation on this computer"', () => {
    for (const outerSandbox of ['weak', 'none'] as const) {
      const rows = runtimeRows(machine({ runtimes: [{ id: 'claude', available: true, outerSandbox }] }));
      expect(rows.rows[0]!.notes).toContain(WEAKER_ISOLATION);
    }
    expect(runtimeRows(machine()).rows[0]!.notes).not.toContain(WEAKER_ISOLATION);
  });

  it('a computer that reports no runtimes (an older agent) says "Runtime status unknown"', () => {
    const { unknown, rows } = runtimeRows(machine({ runtimes: undefined }));
    expect(unknown).toBe(true);
    expect(rows).toEqual([]);
    expect(RUNTIME_STATUS_UNKNOWN).toBe('Runtime status unknown');
    expect(runtimeOptions(machine({ runtimes: undefined }))).toEqual([]);
  });

  it('machine status: online, offline, or not connected yet', () => {
    expect(machineStatus(machine())).toBe('Online');
    expect(machineStatus(machine({ online: false }))).toBe('Offline');
    expect(machineStatus(machine({ online: false, awaitingAgent: true }))).toBe('Not connected yet');
  });
});
