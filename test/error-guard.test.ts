import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  TrinoSqlError, isTrinoSqlError,
} from '../src/error-catalog.js';

test('isTrinoSqlError matches the public class and errorName', () => {
  const error: unknown = new TrinoSqlError('SYNTAX_ERROR', 'Unexpected token');
  assert.ok(isTrinoSqlError(error));
  assert.ok(isTrinoSqlError(error, 'SYNTAX_ERROR'));
  assert.ok(isTrinoSqlError(error, 'INVALID_LITERAL', 'SYNTAX_ERROR'));
  assert.equal(isTrinoSqlError(error, 'INVALID_LITERAL'), false);
  assert.equal(isTrinoSqlError({ errorName: 'SYNTAX_ERROR' }), false);
  assert.equal(isTrinoSqlError(null), false);
});
