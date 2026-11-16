export type RouteContext = { req: Request; url: URL; params: Record<string, string> };
export type RouteHandler = (ctx: RouteContext) => Promise<Response>;

type Route = { method: string; segments: string[]; handler: RouteHandler };

export type Router = {
  add(method: string, pattern: string, handler: RouteHandler): void;
  /** null when `req` is outside `basePath`; 404/405 are the caller's call via `matched`. */
  match(req: Request): { inBase: false } | { inBase: true; handler?: RouteHandler; params: Record<string, string>; pathMatched: boolean };
};

const split = (p: string): string[] => p.split('/').filter(Boolean);

export function createRouter(basePath: string): Router {
  const base = split(basePath);
  const routes: Route[] = [];
  return {
    add(method, pattern, handler) {
      routes.push({ method: method.toUpperCase(), segments: split(pattern), handler });
    },
    match(req) {
      const parts = split(new URL(req.url).pathname);
      if (base.some((s, i) => parts[i] !== s)) return { inBase: false };
      const rest = parts.slice(base.length);
      let pathMatched = false;
      for (const r of routes) {
        if (r.segments.length !== rest.length) continue;
        const params: Record<string, string> = {};
        const ok = r.segments.every((seg, i) => {
          if (seg.startsWith(':')) {
            params[seg.slice(1)] = decodeURIComponent(rest[i]!);
            return true;
          }
          return seg === rest[i];
        });
        if (!ok) continue;
        pathMatched = true;
        if (r.method === req.method.toUpperCase()) return { inBase: true, handler: r.handler, params, pathMatched };
      }
      return { inBase: true, params: {}, pathMatched };
    },
  };
}
