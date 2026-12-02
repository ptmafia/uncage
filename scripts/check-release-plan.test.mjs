import assert from 'node:assert/strict';
import test from 'node:test';
import { checkReleasePlan } from './check-release-plan.mjs';

const forTag = (tag, version) => ({ version: 1, plan: [[{ kind: 'publish', tag, version, name: '@uncage/cli' }]] });

test('pre and stable releases must use their respective registry tags', () => {
  assert.doesNotThrow(() => checkReleasePlan(forTag('next', '1.0.0-next.0'), 'next'));
  assert.doesNotThrow(() => checkReleasePlan(forTag('latest', '1.0.0'), 'latest'));
  assert.throws(() => checkReleasePlan(forTag('latest', '1.0.0-next.0'), 'next'));
  assert.throws(() => checkReleasePlan(forTag('latest', '1.0.0-next.0'), 'latest'));
  assert.throws(() => checkReleasePlan(forTag('next', '1.0.0'), 'next'));
});

test('rejects malformed publish plans', () => {
  assert.throws(() => checkReleasePlan({ version: 1, plan: [{ kind: 'publish' }] }, 'next'), /Unsupported Changesets/);
  assert.throws(() => checkReleasePlan({ version: 1, plan: [[{ kind: 'unknown' }]] }, 'next'), /release kind/);
});
