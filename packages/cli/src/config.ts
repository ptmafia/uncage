import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { agentDir } from '@uncage/agent';
import { z } from 'zod';
import { CliError } from './output.js';

/** The ACP presets `@uncage/runtime-acp` knows (its `ACP_PRESETS` ids). */
export const ACP_PRESET_IDS = ['claude', 'gemini', 'opencode'] as const;

const AcpPresetEntry = z.object({ preset: z.enum(ACP_PRESET_IDS) }).strict();
const AcpCustomEntry = z
  .object({
    /** `acp-<name>` (the runtime id sites see). */
    id: z.string().regex(/^acp-[a-z0-9][a-z0-9-]{0,62}$/, 'must be acp-<name> (lowercase letters, digits, dashes)'),
    displayName: z.string().min(1).max(100),
    /** The agent's argv; the first entry is found on PATH (no shell). */
    command: z.array(z.string().min(1)).min(1),
    env: z.record(z.string(), z.string()).optional(),
  })
  .strict();

const ExtraRuntime = z
  .object({
    /** The runtime's id (`meta.id` must match, else the runtime is unavailable). */
    id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/),
    /**
     * The module to import: a package name, an absolute path, a `file:` URL, or a path relative to
     * `~/.uncage`. Its export (`export`, default `default`) is a `Runtime` or a factory called with `options`.
     */
    module: z.string().min(1),
    export: z.string().min(1).optional(),
    options: z.unknown().optional(),
  })
  .strict();

/** `<home>/.uncage/config.json`. Every object level is strict: unknown keys are rejected. */
export const CliConfigSchema = z
  .object({
    runtimes: z
      .object({
        claude: z.object({ enabled: z.boolean() }).strict().default({ enabled: true }),
        codex: z.object({ enabled: z.boolean() }).strict().default({ enabled: true }),
        /** ACP agents offered besides Claude Code and Codex: presets or custom commands. */
        acp: z.array(z.union([AcpPresetEntry, AcpCustomEntry])).default([{ preset: 'gemini' }, { preset: 'opencode' }]),
        /** Further runtime modules (a runtime package of your own; the e2e suite loads the testkit fake). */
        extra: z.array(ExtraRuntime).default([]),
      })
      .strict()
      .default({ claude: { enabled: true }, codex: { enabled: true }, acp: [{ preset: 'gemini' }, { preset: 'opencode' }], extra: [] }),
    dashboard: z
      .object({ port: z.number().int().min(0).max(65535).optional() })
      .strict()
      .default({}),
  })
  .strict();

export type CliConfig = z.infer<typeof CliConfigSchema>;
export type AcpConfigEntry = CliConfig['runtimes']['acp'][number];
export type ExtraRuntimeConfig = CliConfig['runtimes']['extra'][number];

/** The CLI's config file of `home`. */
export const configFile = (home: string): string => join(agentDir(home), 'config.json');

function formatIssues(file: string, err: z.ZodError): string {
  const lines = err.issues.map((i) => {
    if (i.code === 'unrecognized_keys') {
      const base = i.path.join('.');
      return i.keys.map((k) => `  - unknown key "${base ? `${base}.` : ''}${k}"`).join('\n');
    }
    return `  - ${i.path.join('.') || '(root)'}: ${i.message}`;
  });
  return `${file} is not valid:\n${lines.join('\n')}\nFix or remove it, then run the command again.`;
}

/** Reads `<home>/.uncage/config.json` with defaults (all defaults when it does not exist). */
export async function loadConfig(home: string): Promise<CliConfig> {
  const file = configFile(home);
  let raw: unknown = {};
  try {
    raw = JSON.parse(await readFile(file, 'utf8'));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw new CliError('config_invalid', `Could not read ${file}: ${e instanceof Error ? e.message : String(e)}. Fix or remove it, then run the command again.`);
    }
  }
  const parsed = CliConfigSchema.safeParse(raw);
  if (!parsed.success) throw new CliError('config_invalid', formatIssues(file, parsed.error));
  return parsed.data;
}

/**
 * Writes `config` (validated) to `<home>/.uncage/config.json` (0600, atomically). Keys left at their
 * defaults are written too.
 */
export async function saveConfig(home: string, config: CliConfig): Promise<void> {
  const parsed = CliConfigSchema.parse(config);
  const file = configFile(home);
  await mkdir(agentDir(home), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    await writeFile(tmp, `${JSON.stringify(parsed, null, 2)}\n`, { mode: 0o600 });
    await rename(tmp, file);
  } catch (e) {
    await rm(tmp, { force: true });
    throw e;
  }
}
