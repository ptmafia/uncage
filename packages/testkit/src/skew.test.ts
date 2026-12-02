import { PROTOCOL } from '@uncage/protocol';
import { describe, expect, it } from 'vitest';
import { runSkew } from './skew/run-skew.js';
import { previousMinors } from './skew/versions.js';

const WORKSPACE = { agentFrom: 'workspace', hubFrom: 'workspace' };
const OLDER = { min: [1, 0], max: [1, 0] } as const;
const NEWER = { min: [1, 0], max: [1, 1] } as const;

describe('previous published minors', () => {
  it('picks the newest stable patch of each of the previous two minors', () => {
    expect(previousMinors([
      '1.1.9', '1.3.2', '0.4.9', '1.3.1', '1.2.8', '1.2.10', '1.3.3-rc.0', '1.4.0', '2.0.0',
    ], '1.4.0-next.0')).toEqual(['1.3.2', '1.2.10']);
  });

  it('has no previous minors for 1.0', () => {
    expect(previousMinors(['1.0.0'], '1.0.1')).toEqual([]);
  });
});

describe('agent and hub version skew', () => {
  it('pairs and runs with current builds on both sides', async () => {
    await expect(runSkew(WORKSPACE)).resolves.toEqual({ status: 'compatible', protocol: PROTOCOL.max });
  });

  it('accepts an older agent against a newer hub', async () => {
    await expect(runSkew({ ...WORKSPACE, agentRange: OLDER, hubRange: NEWER, injectFuture: true }))
      .resolves.toEqual({ status: 'compatible', protocol: [1, 0] });
  });

  it('accepts a newer agent against an older hub', async () => {
    await expect(runSkew({ ...WORKSPACE, agentRange: NEWER, hubRange: OLDER, injectFuture: true }))
      .resolves.toEqual({ status: 'compatible', protocol: [1, 0] });
  });

  it('uses the highest of multiple shared versions', async () => {
    const hubRange = { min: [1, 0], max: [1, 2] } as const;
    await expect(runSkew({ ...WORKSPACE, agentRange: NEWER, hubRange })).resolves.toEqual({ status: 'compatible', protocol: [1, 1] });
  });

  it('reports both ranges when the majors are disjoint', async () => {
    const agentRange = { min: [2, 0], max: [2, 0] } as const;
    await expect(runSkew({ ...WORKSPACE, agentRange, hubRange: NEWER }))
      .resolves.toEqual({ status: 'incompatible', agent: agentRange, hub: NEWER });
  });
});
