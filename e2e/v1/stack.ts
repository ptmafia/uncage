import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const bin = join(root, 'packages/cli/dist/bin.js');

export async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject).listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No TCP address');
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return address.port;
}

export function subprocess(args: string[], options: { cwd?: string; env?: NodeJS.ProcessEnv; input?: string; file?: string } = {}) {
  const child = spawn(options.file ?? process.execPath, args, {
    cwd: options.cwd ?? root,
    env: { ...process.env, ...options.env },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => { output += chunk; });
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => { output += chunk; });
  const done = new Promise<number>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code) => resolve(code ?? 1));
  });
  void done.catch(() => undefined);
  child.stdin.on('error', () => undefined);
  child.stdin.end(options.input);
  return {
    done,
    async waitFor(pattern: RegExp): Promise<string> {
      const deadline = Date.now() + 30_000;
      while (Date.now() < deadline && child.exitCode === null && child.signalCode === null) {
        const match = pattern.exec(output);
        if (match?.[1]) return match[1];
        await sleep(25);
      }
      throw new Error('Expected process output was unavailable: ' + output);
    },
    async check(expected = 0) {
      const code = await done;
      if (code !== expected) throw new Error(`Expected exit ${expected}, got ${code}: ${output}`);
      return output;
    },
    async stop() {
      if (child.exitCode !== null || child.signalCode !== null) return;
      child.kill('SIGTERM');
      const force = setTimeout(() => child.kill('SIGKILL'), 5000);
      try { await done; } finally { clearTimeout(force); }
    },
  };
}

export const hasGrantTerminal = existsSync('/usr/bin/expect');

export async function newComputer(live = false) {
  const home = realpathSync(await mkdtemp(join(tmpdir(), 'uncage-v1-')));
  const workspace = join(home, 'workspace');
  await mkdir(join(home, '.uncage'));
  await mkdir(workspace);
  await writeFile(join(home, '.uncage', 'config.json'), JSON.stringify({
    runtimes: {
      claude: { enabled: live },
      codex: { enabled: false },
      acp: [],
      extra: live ? [] : [{
        id: 'fake', module: '@uncage/testkit/fake-runtime',
        options: { meta: { stateEnv: 'UNCAGE_E2E_FAKE_STATE', credentialEnv: ['UNCAGE_E2E_FAKE_LOGIN'], installPaths: [process.execPath] } },
      }],
    },
  }));
  const processes: ReturnType<typeof subprocess>[] = [];
  return {
    home,
    workspace,
    cli(args: string[], input?: string, domain?: string) {
      const terminalArgs = domain === undefined ? null : [
        join(root, 'e2e/v1/accept-grant.exp'), domain, process.execPath, bin, ...args,
      ];
      const child = subprocess(terminalArgs ?? [bin, ...args], {
        input,
        ...(terminalArgs && { file: '/usr/bin/expect' }),
        env: {
          UNCAGE_HOME: home, UNCAGE_TEST: '1', UNCAGE_SECRET_STORE: 'file', UNCAGE_E2E_FAKE_LOGIN: 'test-login',
          ...(terminalArgs && { SSH_CONNECTION: 'e2e-terminal', DISPLAY: undefined, WAYLAND_DISPLAY: undefined }),
        },
      });
      processes.push(child);
      return child;
    },
    async close() {
      await Promise.all(processes.map((process) => process.stop()));
      await rm(home, { recursive: true, force: true });
    },
  };
}

export async function startDemo(options: { faas?: boolean; url?: string; port?: number; manifest?: string; secret?: string; production?: boolean; trustedOrigins?: string[] } = {}) {
  const port = options.port ?? (options.url ? Number(new URL(options.url).port) : await freePort());
  const bindUrl = `http://127.0.0.1:${port}`;
  const url = options.url ?? bindUrl;
  const cwd = join(root, 'examples/connected-demo');
  const args = options.faas
    ? [join(cwd, 'node_modules/next/dist/bin/next'), 'start', '--hostname', '127.0.0.1', '--port', String(port)]
    : ['server.ts'];
  const dataDir = await mkdtemp(join(tmpdir(), 'uncage-v1-demo-'));
  const server = subprocess(args, {
    cwd,
    env: {
      HOST: '127.0.0.1', PORT: String(port), PUBLIC_URL: url,
      DATABASE_URL: process.env.UNCAGE_E2E_PG_URL,
      REDIS_URL: process.env.UNCAGE_E2E_REDIS_URL,
      DEMO_SECRET: options.secret ?? randomBytes(32).toString('hex'),
      DEMO_DATA_DIR: dataDir,
      NEXT_TELEMETRY_DISABLED: '1',
      NODE_ENV: options.production === false ? 'development' : 'production',
      TRUSTED_ORIGINS: options.trustedOrigins?.join(','),
      UNCAGE_FAAS: options.faas ? '1' : '0',
      UNCAGE_MANIFEST: options.manifest,
    },
  });
  const close = async () => {
    await server.stop();
    await rm(dataDir, { recursive: true, force: true });
  };
  try {
    const deadline = Date.now() + 45_000;
    for (;;) {
      const response = await fetch(`${bindUrl}/login`, { signal: AbortSignal.timeout(1000) }).catch(() => undefined);
      if (response?.ok) break;
      if (Date.now() >= deadline) throw new Error('The Connected demo did not start');
      await sleep(100);
    }
    return { url, bindUrl, close };
  } catch (error) {
    await close();
    throw error;
  }
}
