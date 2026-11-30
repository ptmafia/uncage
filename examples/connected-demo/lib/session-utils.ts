const ORIGIN = 'https://demo.invalid';

/** Return a same-site relative path after sign-in. */
export function safeNext(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.startsWith('/')) return '/';
  const next = URL.parse(raw, ORIGIN);
  return next?.origin === ORIGIN && !next.pathname.startsWith('//') ? `${next.pathname}${next.search}${next.hash}` : '/';
}
