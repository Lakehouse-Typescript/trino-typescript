const SQL_ERROR_CODES = {
  SYNTAX_ERROR: 1,
  FUNCTION_NOT_FOUND: 6,
  INVALID_FUNCTION_ARGUMENT: 7,
  DIVISION_BY_ZERO: 8,
  EXCEEDED_FUNCTION_MEMORY_LIMIT: 37,
  INVALID_CAST_ARGUMENT: 9,
  NOT_SUPPORTED: 13,
  INVALID_SESSION_PROPERTY: 14,
  INVALID_WINDOW_FRAME: 15,
  NUMERIC_VALUE_OUT_OF_RANGE: 19,
  SUBQUERY_MULTIPLE_ROWS: 28,
  MISSING_COLUMN_NAME: 55,
  MISMATCHED_COLUMN_ALIASES: 61,
  AMBIGUOUS_NAME: 62,
  EXPRESSION_NOT_CONSTANT: 75,
  INVALID_COLUMN_REFERENCE: 63,
  TYPE_MISMATCH: 58,
  INVALID_LITERAL: 59,
  JSON_INPUT_CONVERSION_ERROR: 114,
  JSON_OUTPUT_CONVERSION_ERROR: 115,
  PATH_EVALUATION_ERROR: 116,
  INVALID_JSON_LITERAL: 117,
  JSON_VALUE_RESULT_ERROR: 118,
  AMBIGUOUS_FUNCTION_CALL: 32,
  EXPRESSION_NOT_IN_DISTINCT: 69,
  TOO_MANY_GROUPING_SETS: 70,
  MISSING_GROUP_BY: 64,
  EXPRESSION_NOT_AGGREGATE: 73,
  EXPRESSION_NOT_SCALAR: 74,
  INVALID_ARGUMENTS: 76,
  TOO_MANY_ARGUMENTS: 77,
  INVALID_PARAMETER_USAGE: 80,
  GENERIC_INTERNAL_ERROR: 65536,
  FUNCTION_IMPLEMENTATION_MISSING: 65546,
} as const;

export type SqlErrorName = keyof typeof SQL_ERROR_CODES;

export function isSqlErrorName(value: unknown): value is SqlErrorName {
  return typeof value === 'string' && Object.hasOwn(SQL_ERROR_CODES, value);
}

export class TrinoSqlError extends Error {
  constructor(readonly errorName: SqlErrorName, message: string) {
    super(message);
    this.name = 'TrinoSqlError';
  }

  get errorCode(): number {
    return SQL_ERROR_CODES[this.errorName];
  }
}

export function isTryableError(error: unknown): boolean {
  return error instanceof TrinoSqlError && [
    'DIVISION_BY_ZERO', 'INVALID_CAST_ARGUMENT', 'INVALID_FUNCTION_ARGUMENT', 'NUMERIC_VALUE_OUT_OF_RANGE',
    'INVALID_JSON_LITERAL', 'JSON_INPUT_CONVERSION_ERROR', 'JSON_OUTPUT_CONVERSION_ERROR',
    'JSON_VALUE_RESULT_ERROR', 'PATH_EVALUATION_ERROR',
  ].includes(error.errorName);
}

/** Match TrinoSqlError and optionally narrow its errorName. */
export function isTrinoSqlError<
  Value extends TrinoSqlError['errorName'],
>(
  error: unknown, name: Value, ...others: Value[]
): error is TrinoSqlError & { readonly errorName: Value };
export function isTrinoSqlError(
  error: unknown, ...names: TrinoSqlError['errorName'][]
): error is TrinoSqlError;
export function isTrinoSqlError(
  error: unknown, ...names: TrinoSqlError['errorName'][]
): error is TrinoSqlError {
  return error instanceof TrinoSqlError &&
    (names.length === 0 || names.includes(error.errorName));
}
