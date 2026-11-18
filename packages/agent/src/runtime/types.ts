import type { ErrorBody, RunPermission, ToolDescriptor } from '@uncage/protocol';

// Phase-2 internal runtime seam of the agent (UNSTABLE public surface). Phase 3 replaces these types with the neutral `Runtime`
// contract in @uncage/protocol; nothing outside `src/runtime/` should define its own copy.

/** Phase-2 internal runtime interface (unstable; replaced by the protocol `Runtime` contract in phase 3). Result of probing a runtime (e.g. is the CLI installed). */
export type HostedRuntimeProbe = { available: boolean; version?: string; reason?: string };

/** Phase-2 internal runtime interface (unstable; replaced by the protocol `Runtime` contract in phase 3). What a runtime receives to execute one run. */
export type HostRunInput = {
  sessionId: string;
  runId: string;
  prompt: string;
  permission: RunPermission;
  tools: ToolDescriptor[];
  settings: Record<string, unknown>;
  /** The runtime's own session reference from an earlier run in this session, if any. */
  nativeRef?: string;
};

/** Phase-2 internal runtime interface (unstable; replaced by the protocol `Runtime` contract in phase 3). Outcome of a site tool call, as answered by the site. */
export type SiteToolOutcome = { ok: true; result: unknown } | { ok: false; error: ErrorBody };

/** Phase-2 internal runtime interface (unstable; replaced by the protocol `Runtime` contract in phase 3). Host services available to a running runtime. Both waits reject with an `AbortError` once the run is cancelled or over. */
export type HostRunContext = {
  signal: AbortSignal;
  requestApproval(req: { title: string; detail?: unknown }): Promise<'allow' | 'deny'>;
  callSiteTool(name: string, input: unknown): Promise<SiteToolOutcome>;
};

/** Phase-2 internal runtime interface (unstable; replaced by the protocol `Runtime` contract in phase 3). Events a runtime yields. The host forwards the payloads as-is; the runtime owns their shapes. */
export type HostRuntimeEvent =
  | {
      type:
        | 'message.started'
        | 'message.delta'
        | 'message.completed'
        | 'tool.started'
        | 'tool.updated'
        | 'tool.completed'
        | 'tool.failed'
        | 'system.warning';
      payload: Record<string, unknown>;
    }
  | { type: 'native.ref'; ref: string }
  | { type: 'run.failed'; error: ErrorBody };

/**
 * Phase-2 internal runtime interface (unstable; replaced by the protocol `Runtime` contract in phase 3). A local coding agent the host can drive. A normal end of the `run` iterable means the run
 * completed; a throw means `run.failed` with code `runtime_error`.
 */
export interface HostedRuntime {
  readonly id: string;
  probe(): Promise<HostedRuntimeProbe>;
  run(input: HostRunInput, ctx: HostRunContext): AsyncIterable<HostRuntimeEvent>;
}

/** Phase-2 internal runtime interface (unstable; replaced by the protocol `Runtime` contract in phase 3). Lazily loads a runtime, so a broken or missing one costs nothing until (and unless) it is loaded. */
export type RuntimeSource = { id: string; load(): Promise<HostedRuntime> };

/** Phase-2 internal runtime interface (unstable; replaced by the protocol `Runtime` contract in phase 3). What the agent tells the hub about a runtime. */
export type RuntimeInfo = { id: string; available: boolean; version?: string; reason?: string };

const isRuntime = (v: unknown): v is HostedRuntime =>
  typeof v === 'object' &&
  v !== null &&
  typeof (v as HostedRuntime).run === 'function' &&
  typeof (v as HostedRuntime).probe === 'function';

/**
 * Phase-2 internal runtime interface (unstable; replaced by the protocol `Runtime` contract in phase 3). A source that loads a runtime with `import(specifier)`. The named export (default `default`) is
 * either a `HostedRuntime` or a zero-argument, possibly async, factory returning one. Pass an
 * absolute specifier (package name or file URL): relative ones resolve against this module.
 */
export function importRuntime(id: string, specifier: string, exportName = 'default'): RuntimeSource {
  return {
    id,
    async load() {
      const mod = (await import(specifier)) as Record<string, unknown>;
      const exp = mod[exportName];
      if (exp === undefined) throw new Error(`runtime "${id}": module "${specifier}" has no export "${exportName}"`);
      const rt: unknown = typeof exp === 'function' ? await (exp as () => unknown)() : exp;
      if (!isRuntime(rt)) {
        throw new Error(
          `runtime "${id}": export "${exportName}" of "${specifier}" is not a runtime (needs run() and probe() functions)`,
        );
      }
      return rt;
    },
  };
}
