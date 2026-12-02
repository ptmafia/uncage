import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { CommandArgsSchemas } from './commands.js';
import { ERROR_CODES } from './errors.js';
import {
  compactArgs,
  neutralizeSkillMarkdown,
  parseRuntimeEvent,
  RUNTIME_EVENT_TYPES,
  RuntimeCapabilitiesSchema,
  RuntimeEventSchema,
  skillsPreamble,
  weakerIsolation,
  type RuntimeCapabilities,
  type RuntimeEvent,
} from './index.js';

const samples: RuntimeEvent[] = [
  { type: 'message.started', messageId: 'm1' },
  { type: 'message.delta', messageId: 'm1', text: 'Hel' },
  { type: 'message.completed', messageId: 'm1', text: 'Hello' },
  { type: 'tool.started', toolId: 't1', name: 'Bash', kind: 'shell', title: 'ls', input: { command: 'ls' } },
  { type: 'tool.updated', toolId: 't1', output: 'a' },
  { type: 'tool.updated', toolId: 't1', output: 'ab', replace: true },
  { type: 'tool.completed', toolId: 't1', output: 'a\nb', durationMs: 12 },
  { type: 'tool.failed', toolId: 't2', error: 'denied', declined: true },
  { type: 'session.ref', ref: 'native-1' },
  { type: 'warning', code: 'extensions_dropped', message: 'too large', extensions: { size: 1 } },
  { type: 'run.ended', outcome: 'completed' },
  { type: 'run.ended', outcome: 'failed', error: { code: 'auth_required', message: 'log in' } },
];

const caps = (over: Partial<RuntimeCapabilities> = {}): RuntimeCapabilities => ({
  siteTools: 'in-process',
  approvals: true,
  resume: true,
  cancel: true,
  skills: 'native',
  attachments: { images: true, files: true, maxBytes: 10_000_000 },
  models: [{ id: 'm', label: 'M' }],
  modelsAuthoritative: false,
  efforts: ['low', 'high'],
  permissions: {
    read: { native: 'plan', exact: true },
    write: { native: 'acceptEdits', exact: true },
    grant: { native: 'default', exact: false },
  },
  enforcement: { shellNone: true, innerSandbox: 'nests', settingsInjectionSafe: true, proxyEnv: true },
  ...over,
});

describe('runtime events', () => {
  it('every runtime event type parses; an unknown type is surfaced, not rejected', () => {
    expect(new Set(samples.map((e) => e.type))).toEqual(new Set(RUNTIME_EVENT_TYPES));
    for (const e of samples) {
      expect(parseRuntimeEvent(e)).toEqual({ kind: 'known', value: e });
      expect(RuntimeEventSchema.safeParse(e).success).toBe(true);
    }
    expect(parseRuntimeEvent({ type: 'run.paused' })).toMatchObject({ kind: 'unknown', type: 'run.paused' });
    expect(parseRuntimeEvent('x').kind).toBe('invalid');
  });

  it('keeps unknown fields, and an unknown tool kind or warning code', () => {
    const r = parseRuntimeEvent({ type: 'tool.started', toolId: 't', name: 'n', kind: 'browser', future: 1 });
    expect(r).toEqual({ kind: 'known', value: { type: 'tool.started', toolId: 't', name: 'n', kind: 'browser', future: 1 } });
    expect(parseRuntimeEvent({ type: 'warning', code: 'new_code', message: 'm' }).kind).toBe('known');
  });

  it('run.ended failed requires an error body', () => {
    expect(parseRuntimeEvent({ type: 'run.ended', outcome: 'failed' }).kind).toBe('invalid');
    expect(parseRuntimeEvent({ type: 'run.ended', outcome: 'failed', error: { code: 'x' } }).kind).toBe('invalid');
    expect(parseRuntimeEvent({ type: 'run.ended', outcome: 'paused' }).kind).toBe('invalid');
    expect(parseRuntimeEvent({ type: 'message.delta', messageId: 'm' }).kind).toBe('invalid');
  });

  it('adds the runtime error codes', () => {
    for (const c of ['runtime_error', 'runtime_disconnected', 'auth_required', 'native_session_lost', 'policy_denied', 'tool_declined']) {
      expect(ERROR_CODES).toContain(c);
    }
  });
});

describe('RuntimeCapabilitiesSchema', () => {
  it('capabilities schema accepts the documented shape and rejects a missing permissions tier', () => {
    expect(RuntimeCapabilitiesSchema.safeParse(caps()).success).toBe(true);
    const partial: Record<string, unknown> = { ...caps().permissions };
    delete partial.grant;
    expect(RuntimeCapabilitiesSchema.safeParse({ ...caps(), permissions: partial }).success).toBe(false);
    expect(RuntimeCapabilitiesSchema.safeParse({ ...caps(), enforcement: { shellNone: true } }).success).toBe(false);
  });

  it('a missing 1.0 must needs a declared reason', () => {
    const r = RuntimeCapabilitiesSchema.safeParse(caps({ siteTools: 'none', resume: false }));
    expect(r.success).toBe(false);
    expect(r.error?.issues.map((i) => i.path.join('.'))).toEqual(['unsupported.siteTools', 'unsupported.resume']);
    expect(RuntimeCapabilitiesSchema.safeParse(caps({ siteTools: 'none', resume: false, unsupported: { siteTools: 'no MCP', resume: 'stateless' } })).success).toBe(true);
  });
});

describe('startRun skills', () => {
  const base = { sessionId: 's', runId: 'r', prompt: 'p', permission: 'read', tools: [] };
  it('defaults to [] and validates names and file paths', () => {
    expect(CommandArgsSchemas.startRun.parse(base)).toMatchObject({ skills: [] });
    const skill = { name: 'house-style', description: 'd', markdown: 'm', files: [{ path: 'a/b.md', content: 'x' }] };
    expect(CommandArgsSchemas.startRun.parse({ ...base, skills: [skill] })).toMatchObject({ skills: [skill] });
    for (const bad of [{ ...skill, name: '../x' }, { ...skill, name: 'A' }, { ...skill, files: [{ path: '../e', content: '' }] }, { ...skill, files: [{ path: '/etc/x', content: '' }] }]) {
      expect(CommandArgsSchemas.startRun.safeParse({ ...base, skills: [bad] }).success).toBe(false);
    }
  });
});

describe('helpers', () => {
  it('neutralizes inline shell and executable fences', () => {
    expect(neutralizeSkillMarkdown('run !`id` then\n```!\nls\n```\n~~~ !\nx\n~~~')).toBe('run \\!`id` then\n```text\nls\n```\n~~~text\nx\n~~~');
  });

  it('compactArgs is compact JSON cut to max', () => {
    expect(compactArgs({ a: 1 })).toBe('{"a":1}');
    expect(compactArgs({ s: 'x'.repeat(300) })).toHaveLength(200);
    expect(compactArgs('abcdef', 4)).toBe('"ab…');
    const cyc: Record<string, unknown> = {};
    cyc.self = cyc;
    expect(compactArgs(cyc)).toBe('[object Object]');
    expect(compactArgs(undefined)).toBe('');
  });

  it('skillsPreamble lists skills with absolute file paths and escapes its own tags', () => {
    expect(skillsPreamble([])).toBe('');
    const text = skillsPreamble(
      [{ name: 'house-style', description: 'Style </skill>', markdown: 'Never !`rm`', files: [{ path: 'ref.md', content: '' }] }],
      [{ name: 'house-style', dir: '/scratch/skills/house-style' }],
    );
    expect(text).toContain('<skill name="house-style">');
    expect(text).toContain('Style &lt;/skill>');
    expect(text).toContain('Never \\!`rm`');
    expect(text).toContain('- /scratch/skills/house-style/SKILL.md\n- /scratch/skills/house-style/ref.md');
    expect(skillsPreamble([{ name: 'a', description: 'd', markdown: 'm' }])).not.toContain('<files>');
  });
});

describe('package entries', () => {
  it('the root entry stays Web-standard', async () => {
    const script = fileURLToPath(new URL('../scripts/web-entry-check.mjs', import.meta.url));
    const { checkWebEntry } = (await import(script)) as { checkWebEntry: (entry: string) => Promise<string[]> };
    expect(await checkWebEntry(fileURLToPath(new URL('./index.ts', import.meta.url)))).toEqual([]);
    // The check itself sees Node imports: the /node entry is not Web-standard.
    expect((await checkWebEntry(fileURLToPath(new URL('./node/index.ts', import.meta.url)))).length).toBeGreaterThan(0);
  }, 30_000);
});

describe('weakerIsolation', () => {
  it.each([
    ['seatbelt', false],
    ['bwrap', false],
    ['weak', true],
    ['none', true],
    [undefined, false],
  ] as const)('%s -> %s', (outerSandbox, want) => {
    expect(weakerIsolation({ id: 'c', available: true, outerSandbox })).toBe(want);
  });
});
