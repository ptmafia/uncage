import { RuntimeRegistry, sandboxedRunEnvironment, type CredentialBroker, type RuntimeSource, type SandboxKind } from '@uncage/agent';
import type { RuntimeInfo, RuntimeMeta } from '@uncage/protocol';
import type { CliConfig } from './config.js';
import { runtimeSources } from './runtimes.js';

/** One runtime as `uncage runtimes` and `uncage doctor` show it. */
export type RuntimeRow = Pick<RuntimeInfo, 'id' | 'displayName' | 'available' | 'version' | 'login' | 'reason' | 'hint'>;

export type ProbedRuntimes = {
  rows: RuntimeRow[];
  /** The metas of the runtimes that loaded and are available, by id (the per-site check and the sandbox rules need them). */
  metas: Map<string, RuntimeMeta>;
};

/**
 * Loads and probes every configured runtime (`runtimeSources`) as the agent does (`RuntimeRegistry`:
 * a missing package, a failed probe or a timeout makes only that runtime unavailable, with a reason),
 * except that ACP agents are only detected (PATH lookup, `--version` for Gemini CLI and OpenCode):
 * a diagnostic never starts an ACP agent (`gemini --acp`, `opencode acp`, a custom command).
 */
export async function probeRuntimes(o: {
  config: CliConfig;
  home: string;
  sources?: RuntimeSource[];
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
}): Promise<ProbedRuntimes> {
  const detect = { env: o.env ?? process.env, platform: o.platform ?? process.platform };
  const registry = new RuntimeRegistry(o.sources ?? runtimeSources(o.config, { home: o.home, detect }), undefined, o.timeoutMs !== undefined ? { timeoutMs: o.timeoutMs } : {});
  await registry.load();
  const rows: RuntimeRow[] = [];
  const metas = new Map<string, RuntimeMeta>();
  for (const info of registry.describe()) {
    rows.push({
      id: info.id,
      available: info.available,
      ...(info.displayName !== undefined && { displayName: info.displayName }),
      ...(info.version !== undefined && { version: info.version }),
      ...(info.login !== undefined && { login: info.login }),
      ...(info.reason !== undefined && { reason: info.reason }),
      ...(info.hint !== undefined && { hint: info.hint }),
    });
    const loaded = registry.get(info.id);
    if (loaded) metas.set(info.id, loaded.runtime.meta);
  }
  return { rows, metas };
}

export type SiteRuntime = { id: string; available: boolean; reason?: string; hint?: string };

/**
 * Whether each available runtime can run for each site under this computer's sandbox (spec §6.4):
 * with a real sandbox a runtime needs per-site state and a login usable there (a credential env var
 * or a credential broker such as the Claude Code keychain login on macOS, which is read, never
 * written). Asks the agent's own run environment, so the answer is the one a run would get.
 */
export async function siteAvailability(o: {
  home: string;
  sites: string[];
  metas: Map<string, RuntimeMeta>;
  sandbox: SandboxKind;
  env?: NodeJS.ProcessEnv;
  brokers?: CredentialBroker[];
  platform?: NodeJS.Platform;
}): Promise<{ site: string; runtimes: SiteRuntime[] }[]> {
  const env = sandboxedRunEnvironment({
    home: o.home,
    grants: { manifest: async () => null },
    sandbox: o.sandbox,
    ...(o.env && { env: o.env }),
    ...(o.brokers && { brokers: o.brokers }),
    ...(o.platform && { platform: o.platform }),
  });
  const metas = [...o.metas.values()];
  const out: { site: string; runtimes: SiteRuntime[] }[] = [];
  for (const site of o.sites) {
    await env.refresh(site, metas);
    out.push({
      site,
      runtimes: metas.map((m) => {
        const why = env.unavailable(site, m);
        return why ? { id: m.id, available: false, reason: why.reason, ...(why.hint !== undefined && { hint: why.hint }) } : { id: m.id, available: true };
      }),
    });
  }
  return out;
}

/** `reason. Next: hint` for a runtime that cannot run. */
export function whyText(r: { reason?: string; hint?: string }): string {
  const reason = r.reason ?? 'unavailable';
  return r.hint ? `${reason}. Next: ${r.hint}` : reason;
}
