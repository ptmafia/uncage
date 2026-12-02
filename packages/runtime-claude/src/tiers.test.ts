import { describe, expect, it } from 'vitest';
import { claudeTier, CLAUDE_PERMISSIONS } from './tiers.js';

const READ = ['Read', 'Glob', 'Grep', 'WebFetch', 'WebSearch', 'TodoWrite', 'Skill'];
const EDIT = ['Write', 'Edit', 'NotebookEdit'];
const NET = ['WebFetch', 'WebSearch'];

describe('claudeTier', () => {
  it('tier table: read/write/grant × shell → permissionMode and tools', () => {
    for (const shell of ['workspace', 'none'] as const) {
      expect(claudeTier('read', shell, 'darwin')).toEqual({ permissionMode: 'default', tools: READ, ask: NET });
      for (const tier of ['write', 'grant'] as const) {
        for (const [platform, sh] of [['darwin', 'Bash'], ['win32', 'PowerShell']] as const) {
          const shellTools = shell === 'workspace' ? [sh] : [];
          expect(claudeTier(tier, shell, platform)).toEqual({ permissionMode: 'acceptEdits', tools: [...READ, ...EDIT, ...shellTools], ask: [...shellTools, ...NET] });
        }
      }
    }
  });

  it('capabilities permissions name the native mode of each tier, exactly', () => {
    for (const tier of ['read', 'write', 'grant'] as const) {
      expect(CLAUDE_PERMISSIONS[tier]).toEqual({ native: claudeTier(tier, 'workspace', 'linux').permissionMode, exact: true });
    }
  });
});
