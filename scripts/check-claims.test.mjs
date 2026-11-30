import assert from 'node:assert/strict';
import test from 'node:test';
import { checkClaims } from './check-claims.mjs';

const matrix = '| CLI | <!-- id:cli status:mock --> |';
const readme = (id, text) => [['README.md', `<!-- claim:${id} -->${text}<!-- /claim -->`]];

test('accepts a matching claim and rejects stronger, unknown, and ambiguous claims', () => {
  assert.doesNotThrow(() => checkClaims(matrix, readme('cli', 'Verified against a fake runtime.')));
  assert.throws(() => checkClaims(matrix, readme('cli', 'Live E2E passed')), /compatibility status/);
  assert.throws(() => checkClaims(matrix, readme('unknown', 'Preview')), /unknown compatibility row/);
  assert.throws(() => checkClaims(matrix + matrix, []), /Duplicate compatibility row/);
});
