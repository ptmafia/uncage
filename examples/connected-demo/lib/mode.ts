import { platformUrl } from './config.ts';

export type DemoMode = 'traditional' | 'faas';
export const MIN_SECRET_BYTES = 32;

export function demoMode(env = process.env): DemoMode {
  return env.UNCAGE_FAAS === '1' || env.VERCEL === '1' ? 'faas' : 'traditional';
}

/** A serverless instance must share its database and cookie key with the other instances. */
export function requireFaasEnv(env: Record<string, string | undefined> = process.env): void {
  const missing: string[] = [];
  if (!env.DATABASE_URL?.trim()) missing.push('DATABASE_URL');
  if (new TextEncoder().encode(env.DEMO_SECRET ?? '').byteLength < MIN_SECRET_BYTES) missing.push('DEMO_SECRET (at least 32 bytes)');
  if (env.NODE_ENV === 'production' && !env.PUBLIC_URL?.trim() && !platformUrl(env)) missing.push('PUBLIC_URL');
  if (missing.length) throw new Error(`Connected demo FaaS mode requires ${missing.join(', ')}`);
}
