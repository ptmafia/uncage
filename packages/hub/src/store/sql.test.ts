import { describe, expect, it } from 'vitest';
import { tableNames } from './sql.js';

describe('tableNames', () => {
  it('prefixes every table', () => {
    expect(tableNames('uncage_').events).toBe('uncage_events');
  });
  it('rejects prefixes that are not plain identifiers', () => {
    for (const bad of ['', 'Uncage_', 'x; DROP TABLE y', '1abc', 'a-b']) expect(() => tableNames(bad)).toThrow('tablePrefix');
  });
});
