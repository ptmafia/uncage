import type { PermissionMapping, RunPermission } from '@uncage/protocol';

/** The built-ins every tier offers: they read, search and fetch, and never change the workspace. */
export const READ_TOOLS = ['Read', 'Glob', 'Grep', 'WebFetch', 'WebSearch', 'TodoWrite', 'Skill'] as const;
/** The built-ins that change files in the workspace (`write` and `grant`). */
export const EDIT_TOOLS = ['Write', 'Edit', 'NotebookEdit'] as const;
/** Claude Code's shell tools, on every OS. */
export const SHELL_TOOLS: ReadonlySet<string> = new Set(['Bash', 'PowerShell']);

/** The shell tool Claude Code offers on `platform`. */
export const shellTool = (platform: NodeJS.Platform): 'Bash' | 'PowerShell' => (platform === 'win32' ? 'PowerShell' : 'Bash');

export type ClaudeTier = { permissionMode: 'default' | 'acceptEdits'; tools: string[] };

/**
 * How a tier reaches Claude Code: the native permission mode and the built-in tool allowlist
 * (`Options.tools`). `read` keeps the `default` mode and only the read tools; `write` and `grant`
 * add the edit tools under `acceptEdits`, plus the shell tool unless the site has no shell. Every
 * call outside what the mode allows on its own still asks through `canUseTool`.
 */
export function claudeTier(permission: RunPermission, shell: 'none' | 'workspace', platform: NodeJS.Platform): ClaudeTier {
  if (permission === 'read') return { permissionMode: 'default', tools: [...READ_TOOLS] };
  return { permissionMode: 'acceptEdits', tools: [...READ_TOOLS, ...EDIT_TOOLS, ...(shell === 'none' ? [] : [shellTool(platform)])] };
}

/** `capabilities().permissions`: each tier's native mode; every mapping is exact. */
export const CLAUDE_PERMISSIONS: Record<RunPermission, PermissionMapping> = {
  read: { native: 'default', exact: true },
  write: { native: 'acceptEdits', exact: true },
  grant: { native: 'acceptEdits', exact: true },
};
