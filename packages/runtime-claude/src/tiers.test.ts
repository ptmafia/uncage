import { describe, expect, it } from 'vitest';
import { claudeTier, CLAUDE_PERMISSIONS } from './tiers.js';

const READ = ['Read', 'Glob', 'Grep', 'WebFetch', 'WebSearch', 'TodoWrite', 'Skill'];
const EDIT = ['Write', 'Edit', 'NotebookEdit'];

describe('claudeTier', () => {
  it('tier table: read/write/grant × shell → permissionMode and tools', () => {
    for (const shell of ['workspace', 'none'] as const) {
      expect(claudeTier('read', shell, 'darwin')).toEqual({ permissionMode: 'default', tools: READ });
      for (const tier of ['write', 'grant'] as const) {
        expect(claudeTier(tier, shell, 'darwin')).toEqual({ permissionMode: 'acceptEdits', tools: [...READ, ...EDIT, ...(shell === 'workspace' ? ['Bash'] : [])] });
        expect(claudeTier(tier, shell, 'win32')).toEqual({ permissionMode: 'acceptEdits', tools: [...READ, ...EDIT, ...(shell === 'workspace' ? ['PowerShell'] : [])] });
      }
    }
  });

  it('capabilities permissions name the native mode of each tier, exactly', () => {
    for (const tier of ['read', 'write', 'grant'] as const) {
      expect(CLAUDE_PERMISSIONS[tier]).toEqual({ native: claudeTier(tier, 'workspace', 'linux').permissionMode, exact: true });
    }
  });
});
