import assert from 'node:assert/strict';
import { formatSqlIdentifier } from '../src/sql/identifiers.ts';

assert.equal(formatSqlIdentifier('order_id'), 'order_id');
assert.equal(formatSqlIdentifier('select'), '"select"');
assert.equal(formatSqlIdentifier('a"b'), '"a""b"');
