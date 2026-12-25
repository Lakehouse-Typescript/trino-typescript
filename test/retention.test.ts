import assert from 'node:assert/strict';
import { test } from 'node:test';
import { retentionMilliseconds } from '../src/index.js';

test('branch retention uses whole milliseconds within the connector range', () => {
  assert.equal(retentionMilliseconds(7, 'days'), 604_800_000n);
  assert.equal(retentionMilliseconds(24n, 'hours'), retentionMilliseconds(1, 'days'));
  assert.equal(retentionMilliseconds(9_007_199_254_740_993n, 'ms'), 9_007_199_254_740_993n);
  for (const value of [0, -1, 1.1, Infinity, Number.MAX_SAFE_INTEGER + 1, 2n ** 63n]) {
    assert.throws(() => retentionMilliseconds(value, 'ms'), RangeError);
  }
});
