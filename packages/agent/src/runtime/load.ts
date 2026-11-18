import type { Runtime } from '@uncage/protocol';

/** Lazily loads a runtime, so a broken or missing one costs nothing until (and unless) it is loaded. */
export type RuntimeSource = { id: string; load(): Promise<Runtime> };

const isFn = (v: unknown): boolean => typeof v === 'function';

/** Whether `v` has the shape of a `Runtime` (`meta.id`, `probe`, `capabilities`, `run`). */
export function isRuntime(v: unknown): v is Runtime {
  if (typeof v !== 'object' || v === null) return false;
  const rt = v as Partial<Runtime>;
  return (
    typeof rt.meta === 'object' &&
    rt.meta !== null &&
    typeof rt.meta.id === 'string' &&
    isFn(rt.probe) &&
    isFn(rt.capabilities) &&
    isFn(rt.run)
  );
}

/**
 * A source that loads a runtime with `import(specifier)`. The named export (default `default`) is
 * either a `Runtime` or a factory `(options?) => Runtime | Promise<Runtime>`, called with
 * `o.options`. Pass an absolute specifier (package name resolved by the caller, or a file URL):
 * relative ones resolve against this module. The registry makes the runtime unavailable when its
 * `meta.id` is not `id`.
 */
export function importRuntime(id: string, specifier: string, o: { exportName?: string; options?: unknown } = {}): RuntimeSource {
  const exportName = o.exportName ?? 'default';
  return {
    id,
    async load() {
      const mod = (await import(specifier)) as Record<string, unknown>;
      const exp = mod[exportName];
      if (exp === undefined) throw new Error(`runtime "${id}": module "${specifier}" has no export "${exportName}"`);
      const rt: unknown = typeof exp === 'function' ? await (exp as (options?: unknown) => unknown)(o.options) : exp;
      if (!isRuntime(rt)) {
        throw new Error(
          `runtime "${id}": export "${exportName}" of "${specifier}" is not a runtime (needs meta.id, probe(), capabilities() and run())`,
        );
      }
      return rt;
    },
  };
}
