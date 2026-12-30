import { isTryableError, TrinoSqlError } from './errors.js';
import { canCastType, canDecodeJson, canEncodeJson } from './casts.js';
import { variantFromSql, variantSubscript, variantToSql } from './variant-casts.js';
import { variantIsNull, variantFromBinary } from './variant-codec.js';
import { variantEquals } from './variant-key.js';
import { parseDataSize } from './data-size.js';
import { evaluateUrlFunction, isUrlFunction, urlFunctionType } from './url-functions.js';
import { evaluateTextFunction, isTextFunction, textFunctionType } from './text-functions.js';
import { formatFunctionType, formatNumber, formatSql } from './format-functions.js';
import { isPairedStatistic, isSingleStatistic } from './aggregates.js';
import type {
  Expression,
  JsonFunctionBehavior,
  JsonFunctionSpecification,
  JsonTableColumn,
  JsonTableOnEmpty,
  JsonTableOnError,
  JsonTablePlanNode,
  JsonTableReference,
  JsonTableValueColumn,
  InlineFunctionDefinition,
  InlineFunctionStatement,
  QuantifiedComparisonExpression,
  QueryStatement,
  SortItem,
} from './ast.js';
import { aggregateCallChildren } from './ast.js';
import type { ArrayValue, Column, DecimalValue, IntegerTrinoType, JsonNode, NumberValue, QueryEvaluationContext, Row, TemporalValue, TrinoType, TrinoValue } from '../types.js';
import {
  characterTypeParameters,
  charType,
  commonCharacterType,
  commonIntegerType,
  decimalType,
  decimalTypeParameters,
  integerDecimalPrecision,
  inferType,
  isArrayValue,
  isBingTileValue,
  isKdbTreeValue,
  isColorValue,
  isCharValue,
  isCharacterType,
  isDecimalValue,
  isGeometryValue,
  isIntegerType,
  isIntervalValue,
  isJsonValue,
  isMapValue,
  isNumberValue,
  isRowValue,
  isTemporalValue,
  isVariantValue,
  isVarcharType,
  quantileDigestValueType,
  varcharType,
} from '../types.js';
import { codePointLength, compareText, MAX_VARCHAR_LENGTH, normalizeCharacterValue, simpleUnicodeCase, trimCharPadding } from './characters.js';
import { normalizeName } from '../connectors/connector.js';
import {
  decimalArithmetic,
  decimalArithmeticType,
  decimalAverage,
  decimalCompare,
  decimalCommonType,
  createDecimalValue,
  decimalFromBigInt,
  decimalFromString,
  decimalNegate,
  decimalRound,
  decimalRescale,
  decimalRoundToInteger,
  decimalToString,
} from './decimal.js';
import {
  numberAbs,
  numberArithmetic,
  numberCanonicalString,
  numberCompare,
  numberEquals,
  numberFromString,
  numberFromParts,
  numberNegate,
  numberRound,
  numberToBigInt,
  numberToDouble,
  numberToString,
} from './number.js';
import { checkedInteger, compareBytes, normalizeUuid, uuidFromBytes } from './primitives.js';
import { formatFloatingPointCast } from './floating-point.js';
import { trinoCos, trinoExp, trinoLog, trinoLog10, trinoSin, trinoTan } from './transcendentals.js';
import { statisticalFunction, wilsonInterval } from './statistics.js';
import { HyperLogLog } from '../execution/hyperloglog.js';
import { TDigest } from '../execution/tdigest.js';
import { QuantileDigest, longToQuantile, quantileToLong } from '../execution/quantile-digest.js';
import { evaluateSpatialFunction, isSpatialFunction, spatialFunctionType } from './geometry-functions.js';
import { geometryBytes } from './geometry-io.js';
import { parseKdbTree } from './kdb-tree.js';
import { colorFunctionType, evaluateColorFunction, isColorFunction } from './color-functions.js';
import { evaluateBingFunction, isBingFunction, bingFunctionType } from './bing-tiles.js';
import { SetDigest, supportsSetDigestInput } from '../execution/set-digest.js';
import { formatDateTime, parseDateTime } from './joda-datetime-functions.js';
import { dateFormat, dateParse } from './mysql-date-functions.js';
import { commonTemporalType, formatTemporalValue, isTemporalType, temporalAtTimeZone, temporalComparisonKey, temporalLocalValue, temporalTimeZone, temporalTimeZoneOffset, temporalType, temporalTypeParameters, temporalValue, temporalWithTimeZone } from './temporal.js';
import {
  dateAdd,
  dateDiff,
  dateTrunc,
  extractCalendarDateField,
  fromIso8601Date,
  fromIso8601Timestamp,
  fromUnixTime,
  fromUnixTimeNanos,
  humanReadableSeconds,
  lastDayOfMonth,
  parseDuration,
  toIso8601,
  toUnixTime,
  timestampEpochMillis,
} from './temporal-functions.js';
import {
  evaluateSqlJsonPath,
  jsonFormat,
  jsonNodeScalarText,
  jsonNodeToPlainValue,
  jsonNodesEqual,
  jsonPathValue,
  jsonValueFromNode,
  jsonValueFromSqlValue,
  parseJsonText,
} from './json.js';
import {
  castInterval,
  commonIntervalType,
  derivedIntervalType,
  intervalArithmetic,
  intervalFieldValue,
  intervalCompare,
  intervalToMilliseconds,
  intervalToString,
  intervalTypeFromParts,
  intervalTypeParameters,
  isIntervalType,
  temporalIntervalArithmetic,
  validateIntervalField,
} from './interval.js';
import {
  arrayType,
  commonComplexType,
  compareComplexValues,
  containsVariantNaN,
  coerceNestedValue,
  complexValueToString,
  mapType,
  parseComplexType,
  rowField,
  rowFieldType,
  rowType,
  subscriptValue,
  trinoGroupingValueKey,
  trinoValueKey,
} from './complex.js';
import { padSqlString, splitSqlString, splitSqlStringPart } from './string-functions.js';
import { bitwiseAggregateValues, evaluateBitwiseFunction, isBitwiseAggregate } from './bitwise.js';
import { isAggregateFunction } from './aggregates.js';
import {
  binaryFunctionType,
  binarySubstring,
  evaluateBinaryFunction,
  isBinaryFunction,
  padBinary,
  reverseBinary,
} from './binary-functions.js';
import {
  regexpCount,
  regexpExtract,
  regexpExtractAll,
  regexpLike,
  regexpPosition,
  regexpReplace,
  regexpSplit,
} from './regular-expression.js';

const bitwiseShiftInputTypes = new WeakMap<Expression, IntegerTrinoType>();

type LambdaFunctionExpression = Extract<Expression, { readonly kind: 'call' }> & {
  readonly lambdaParameters: readonly string[];
  lambdaParameterTypes?: readonly TrinoType[];
  lambdaReturnType?: TrinoType;
};

export function evaluateSqlLambda(
  expression: Expression | undefined,
  values: readonly TrinoValue[],
  context?: QueryEvaluationContext,
): TrinoValue {
  if (expression?.kind !== 'call' || expression.lambdaParameters === undefined
    || expression.lambdaParameters.length !== values.length || expression.arguments[0] === undefined) {
    throw new TrinoSqlError('INVALID_PARAMETER_USAGE', 'Invalid lambda expression');
  }
  const scope = Object.fromEntries(expression.lambdaParameters.map((name, index) => [name, values[index] ?? null]));
  try {
    return evaluate(expression.arguments[0], scope, context);
  } catch (error) {
    if (error instanceof Error && error.message.includes('cannot be resolved')) {
      throw new TrinoSqlError('GENERIC_INTERNAL_ERROR', 'Internal error');
    }
    throw error;
  }
}

interface LambdaRuntime {
  readonly invoke: (lambda: LambdaFunctionExpression, values: readonly TrinoValue[]) => TrinoValue;
  readonly resultType: (lambda: LambdaFunctionExpression, parameterTypes: readonly TrinoType[]) => TrinoType;
}

export function evaluate(
  expression: Expression,
  row: Row,
  context: QueryEvaluationContext = { queryStartTime: Date.now(), timeZone: 'UTC' },
): TrinoValue {
  switch (expression.kind) {
    case 'literal':
      return expression.value;
    case 'column': {
      const name = expression.parts.at(-1);
      if (name === undefined) throw new Error('Column reference is empty');
      if (Object.hasOwn(row, name)) { return row[name] ?? null; }
      const normalized = normalizeName(name);
      const key = Object.keys(row).find((candidate) => normalizeName(candidate) === normalized);
      if (key === undefined) throw new Error(`Column ${expression.parts.join('.')} cannot be resolved`);
      return row[key] ?? null;
    }
    case 'star':
      throw new Error('A * expression must be expanded during planning');
    case 'unary':
      return checkedIntegerResult(evaluateUnary(expression.operator, evaluate(expression.expression, row, context)), expression.resolvedIntegerType);
    case 'isNull': {
      const isNull = evaluate(expression.expression, row, context) === null;
      return expression.negated ? !isNull : isNull;
    }
    case 'isDistinctFrom':
      return evaluateDistinctFrom(evaluate(expression.left, row, context), evaluate(expression.right, row, context),
        expression.negated, expression.resolvedOperandTypes);
    case 'between':
      return evaluateBetween(
        evaluate(expression.value, row, context),
        evaluate(expression.lower, row, context),
        evaluate(expression.upper, row, context),
        expression.negated,
        expression.symmetric,
        expression.resolvedComparisonType,
      );
    case 'in':
      return evaluateIn(expression.value, expression.values, expression.negated, (child) => evaluate(child, row, context),
        expression.resolvedComparisonType);
    case 'inSubquery': {
      const rows = subqueryRows(row, queryKey(expression.query));
      if (rows.length === 0) return expression.negated;
      return evaluateIn(
        expression.value,
        rows.map((values) => ({ kind: 'literal', value: values[0] ?? null })),
        expression.negated,
        (child) => evaluate(child, row, context),
        expression.resolvedComparisonType,
      );
    }
    case 'quantifiedComparison':
      return evaluateQuantifiedComparison(expression, row, (child) => evaluate(child, row, context));
    case 'existsSubquery':
      return subqueryRows(row, queryKey(expression.query)).length > 0;
    case 'scalarSubquery': {
      const rows = subqueryRows(row, queryKey(expression.query));
      if (rows.length > 1) throw new TrinoSqlError('SUBQUERY_MULTIPLE_ROWS', 'Scalar subquery returned more than one row');
      return rows[0]?.[0] ?? null;
    }
    case 'like':
      return evaluateLike(
        evaluate(expression.value, row, context),
        evaluate(expression.pattern, row, context),
        expression.escape === undefined ? undefined : evaluate(expression.escape, row, context),
        expression.negated,
      );
    case 'case':
      return evaluateCase(expression, (child) => evaluate(child, row, context), context);
    case 'binary':
      return evaluateBinaryExpression(expression, (child) => evaluate(child, row, context));
    case 'call': {
      if (expression.lambdaParameters !== undefined) {
        throw new Error('Lambda expressions can only be passed to higher-order functions');
      }
      if (expression.name.toLowerCase() === 'typeof') {
        return typeOfExpression(expression, row);
      }
      if (expression.castType !== undefined) {
        const value = expression.arguments[0];
        if (value === undefined) throw new Error('CAST requires one value');
        const input = evaluate(value, row, context);
        try {
          return castValue(input, expression.castType, context, expression.resolvedCastSourceType);
        } catch (error) {
          if (expression.tryCast) return null;
          throw error;
        }
      }
      if (expression.inlineFunctions !== undefined) {
        return evaluateInlineFunctionCall(
          expression,
          (argument) => evaluate(argument, row, context),
          context,
          row,
        );
      }
      if (expression.jsonFunction !== undefined) {
        return evaluateJsonFunction(expression, (argument) => evaluate(argument, row, context));
      }
      if (expression.over !== undefined) throw new Error('Window functions must be evaluated by the query engine');
      if (expression.resolvedInlineFunction === undefined && isAggregateFunction(expression.name)) {
        throw new Error(`Aggregate ${expression.name} requires a grouped query`);
      }
      return checkedIntegerResult(coerceResult(evaluateCallExpression(
        expression.name,
        expression.arguments,
        (argument) => evaluate(argument, row, context),
        createLambdaRuntime(row, context),
        context,
        expression.resolvedOperandTypes,
        expression.resolvedInputType,
        expression.resolvedResultType,
        expression.resolvedArgumentTypes,
      ), expression.resolvedResultType, context), expression.resolvedIntegerType);
    }
  }
}

export function expressionType(
  expression: Expression,
  columns: readonly Column[],
  subqueryTypes: ReadonlyMap<string, TrinoType> = new Map(),
): TrinoType {
  switch (expression.kind) {
    case 'literal':
      return expression.type ?? inferType(expression.value);
    case 'column': {
      const name = expression.parts.at(-1);
      return expression.outerType
        ?? columns.find((column) => name !== undefined && normalizeName(column.name) === normalizeName(name))?.type
        ?? 'unknown';
    }
    case 'star':
      return 'unknown';
    case 'isNull':
      return 'boolean';
    case 'isDistinctFrom': {
      const left = expressionType(expression.left, columns, subqueryTypes);
      const right = expressionType(expression.right, columns, subqueryTypes);
      if (!isComparableType(left) || !isComparableType(right)) {
        throw new TrinoSqlError('TYPE_MISMATCH', 'IS DISTINCT FROM requires comparable types');
      }
      assertNumberCompatibility(left, right, 'IS DISTINCT FROM');
      expression.resolvedOperandTypes = [left, right];
      return 'boolean';
    }
    case 'between': {
      const types = [expression.value, expression.lower, expression.upper].map((item) => expressionType(item, columns, subqueryTypes));
      assertNumberCompatibility(types[0]!, types[1]!, 'BETWEEN');
      assertNumberCompatibility(types[0]!, types[2]!, 'BETWEEN');
      const common = floatingComparisonType(types);
      if (common !== undefined) expression.resolvedComparisonType = common;
      return 'boolean';
    }
    case 'in': {
      const valueType = expressionType(expression.value, columns, subqueryTypes);
      const types = [valueType];
      for (const candidate of expression.values) {
        const type = expressionType(candidate, columns, subqueryTypes);
        assertNumberCompatibility(valueType, type, 'IN');
        types.push(type);
      }
      const common = floatingComparisonType(types);
      if (common !== undefined) expression.resolvedComparisonType = common;
      return 'boolean';
    }
    case 'inSubquery': {
      const valueType = expressionType(expression.value, columns, subqueryTypes);
      const candidateType = subqueryTypes.get(queryKey(expression.query)) ?? 'unknown';
      assertNumberCompatibility(valueType, candidateType, 'IN');
      const common = floatingComparisonType([valueType, candidateType]);
      if (common !== undefined) expression.resolvedComparisonType = common;
      return 'boolean';
    }
    case 'quantifiedComparison': {
      const valueType = expressionType(expression.value, columns, subqueryTypes);
      const candidateTypes = expression.source.kind === 'query'
        ? [subqueryTypes.get(queryKey(expression.source.query)) ?? 'unknown']
        : expression.source.values.map((candidate) => expressionType(candidate, columns, subqueryTypes));
      for (const candidateType of candidateTypes) {
        assertNumberCompatibility(valueType, candidateType, expression.operator);
      }
      const common = floatingComparisonType([valueType, ...candidateTypes]);
      if (common !== undefined) expression.resolvedComparisonType = common;
      return 'boolean';
    }
    case 'existsSubquery':
    case 'like':
      return 'boolean';
    case 'scalarSubquery':
      return subqueryTypes.get(queryKey(expression.query)) ?? 'unknown';
    case 'case': {
      if (expression.operand !== undefined) {
        const operandType = expressionType(expression.operand, columns, subqueryTypes);
        const comparisonTypes = [operandType];
        for (const branch of expression.branches) {
          const type = expressionType(branch.condition, columns, subqueryTypes);
          assertNumberCompatibility(operandType, type, 'CASE');
          comparisonTypes.push(type);
        }
        const common = floatingComparisonType(comparisonTypes);
        if (common !== undefined) expression.resolvedComparisonType = common;
      }
      const result = commonResultType([
        ...expression.branches.map((branch) => expressionType(branch.result, columns, subqueryTypes)),
        ...(expression.elseExpression === undefined ? ['unknown' as const] : [expressionType(expression.elseExpression, columns, subqueryTypes)]),
      ]);
      expression.resolvedResultType = result;
      return result;
    }
    case 'unary': {
      if (expression.operator === 'NOT') return 'boolean';
      const type = expressionType(expression.expression, columns, subqueryTypes);
      if (isIntegerType(type)) expression.resolvedIntegerType = type;
      return type;
    }
    case 'binary':
      if (['=', '<>', '!=', '<', '>', '<=', '>=', 'AND', 'OR'].includes(expression.operator)) {
        const leftType = expressionType(expression.left, columns, subqueryTypes);
        const rightType = expressionType(expression.right, columns, subqueryTypes);
        if (['=', '<>', '!='].includes(expression.operator)
          && (!isComparableType(leftType) || !isComparableType(rightType))) {
          throw new TrinoSqlError('TYPE_MISMATCH', 'Comparison requires comparable types');
        }
        if (['<', '>', '<=', '>='].includes(expression.operator)
          && (!isOrderableType(leftType) || !isOrderableType(rightType))) {
          throw new TrinoSqlError('TYPE_MISMATCH', 'Comparison requires orderable types');
        }
        assertNumberCompatibility(leftType, rightType, expression.operator);
        if (expression.operator !== 'AND' && expression.operator !== 'OR') {
          expression.resolvedOperandTypes = [leftType, rightType];
        }
        return 'boolean';
      }
      if (expression.operator === '||') {
        const leftType = expressionType(expression.left, columns, subqueryTypes);
        const rightType = expressionType(expression.right, columns, subqueryTypes);
        if (leftType === 'unknown') return rightType;
        if (rightType === 'unknown') return leftType;
        const arrayResult = arrayConcatenationType(leftType, rightType);
        if (arrayResult !== undefined) return arrayResult;
        if (leftType === 'varbinary' || rightType === 'varbinary') {
          if (leftType === 'varbinary' && rightType === 'varbinary') return 'varbinary';
          throw new Error('Binary concatenation requires two VARBINARY values');
        }
        const leftCharacter = characterTypeParameters(leftType);
        const rightCharacter = characterTypeParameters(rightType);
        if (leftCharacter?.kind === 'char' && rightCharacter?.kind === 'char') {
          return concatenatedCharacterType([leftType, rightType]);
        }
        return 'varchar';
      }
      {
        const leftType = expressionType(expression.left, columns, subqueryTypes);
        const rightType = expressionType(expression.right, columns, subqueryTypes);
        expression.resolvedOperandTypes = [leftType, rightType];
        const nullDecimalType = decimalArithmeticWithUnknown(expression.operator, leftType, rightType);
        if (nullDecimalType !== undefined) return nullDecimalType;
        if (leftType === 'unknown') return rightType;
        if (rightType === 'unknown') return leftType;
        const arithmeticType = arithmeticExpressionType(expression.operator, leftType, rightType);
        if (arithmeticType !== undefined) return arithmeticType;
        const common = commonNumericType([leftType, rightType]);
        if (common === undefined) {
          throw new TrinoSqlError('TYPE_MISMATCH', `Operator ${expression.operator} cannot be applied to ${leftType} and ${rightType}`);
        }
        if (common === 'number' || common === 'double' || common === 'real' || isIntegerType(common)) {
          if (isIntegerType(common)) expression.resolvedIntegerType = common;
          return common;
        }
        const leftDecimal = numericParameters(leftType);
        const rightDecimal = numericParameters(rightType);
        if (leftDecimal !== undefined && rightDecimal !== undefined) {
          return decimalArithmeticType(
            expression.operator === '/' ? '/' : expression.operator === '*' ? '*' : expression.operator === '%' ? '%' : expression.operator === '-' ? '-' : '+',
            leftDecimal,
            rightDecimal,
          );
        }
        return 'bigint';
      }
    case 'call':
      if (expression.lambdaParameters !== undefined) {
        throw new Error('Lambda expressions can only be passed to higher-order functions');
      }
      if (expression.name.toLowerCase() === 'typeof') {
        if (expression.arguments.length !== 1) throw new Error('typeof requires one argument');
        expression.resolvedTypeOf = expressionType(expression.arguments[0]!, columns, subqueryTypes);
        return 'varchar';
      }
      if (['approx_distinct', 'approx_set', 'make_set_digest', 'qdigest_agg', 'cardinality', 'checksum', 'truncate', 'round', 'json_scalar', 'value_at_quantile', 'values_at_quantiles', 'quantile_at_value'].includes(expression.name.toLowerCase()) && expression.arguments[0] !== undefined) {
        expression.resolvedInputType = expressionType(expression.arguments[0], columns, subqueryTypes);
      }
      if (['format', 'format_number', 'concat_ws'].includes(expression.name.toLowerCase())
        || isSpatialFunction(expression.name) || isBingFunction(expression.name) || isColorFunction(expression.name)) {
        expression.resolvedArgumentTypes = expression.arguments.map((argument) => expressionType(argument, columns, subqueryTypes));
      }
      if (['mod', 'nullif'].includes(expression.name.toLowerCase()) && expression.arguments.length === 2) {
        expression.resolvedOperandTypes = [
          expressionType(expression.arguments[0]!, columns, subqueryTypes),
          expressionType(expression.arguments[1]!, columns, subqueryTypes),
        ];
      }
      if (expression.castType !== undefined) {
        if (expression.arguments[0] !== undefined) {
          expression.resolvedCastSourceType = expressionType(expression.arguments[0], columns, subqueryTypes);
          if (!canCastType(expression.resolvedCastSourceType, expression.castType)) {
            throw new TrinoSqlError('TYPE_MISMATCH', `Cannot cast ${expression.resolvedCastSourceType} to ${expression.castType}`);
          }
        }
        if (expression.intervalQualifierCast === true) {
          const subtraction = expression.arguments[0];
          if (subtraction?.kind !== 'binary' || subtraction.operator !== '-') {
            throw new Error('An interval qualifier requires datetime subtraction');
          }
          const leftType = expressionType(subtraction.left, columns, subqueryTypes);
          const rightType = expressionType(subtraction.right, columns, subqueryTypes);
          const differenceType = arithmeticExpressionType('-', leftType, rightType);
          if (differenceType === undefined || intervalTypeParameters(differenceType)?.family !== 'dayTime') {
            throw new Error('An interval qualifier requires datetime subtraction');
          }
        }
        return expression.castType;
      }
      if (expression.inlineFunctions !== undefined) {
        const definition = expression.resolvedInlineFunction ?? resolveInlineFunctionDefinition(
          expression.name,
          expression.inlineFunctions,
          expression.arguments.map((argument) => expressionType(argument, columns, subqueryTypes)),
        );
        return definition.returnType;
      }
      if (expression.jsonFunction !== undefined) {
        return jsonFunctionType(expression, columns, subqueryTypes);
      }
      if (expression.over !== undefined) {
        const name = expression.name.toLowerCase();
        if ((name === 'lead' || name === 'lag') && expression.arguments.length === 3) {
          const types = expression.arguments.map((argument) => expressionType(argument, columns, subqueryTypes));
          expression.resolvedArgumentTypes = types;
          try {
            expression.resolvedResultType = commonResultType([types[0]!, types[2]!]);
          } catch {
            throw new TrinoSqlError('FUNCTION_NOT_FOUND', `No matching function for ${name}(${types.join(', ')})`);
          }
          return expression.resolvedResultType;
        }
        if (['row_number', 'rank', 'dense_rank', 'ntile', 'count'].includes(name)) return 'bigint';
        if (name === 'percent_rank' || name === 'cume_dist') return 'double';
        if (isAggregateFunction(name)) {
          if (['approx_distinct', 'approx_set', 'make_set_digest', 'qdigest_agg', 'checksum'].includes(name) && expression.arguments[0] !== undefined) {
            expression.resolvedInputType = expressionType(expression.arguments[0], columns, subqueryTypes);
          }
          const result = functionType(expression.name, expression.arguments, columns, subqueryTypes);
          expression.resolvedResultType = result;
          return result;
        }
        return expression.arguments[0] === undefined
          ? 'unknown'
          : expressionType(expression.arguments[0], columns, subqueryTypes);
      }
      {
        const type = functionType(expression.name, expression.arguments, columns, subqueryTypes);
        const name = expression.name.toLowerCase();
        if (['if', 'coalesce', 'greatest', 'least'].includes(name) || isPairedStatistic(name) || isSingleStatistic(name)) {
          expression.resolvedResultType = type;
        }
        if (isIntegerType(type)) expression.resolvedIntegerType = type;
        return type;
      }
  }
}

export function expressionName(expression: Expression, index: number): string {
  if (expression.kind === 'column') return expression.parts.at(-1) ?? `_col${index}`;
  return `_col${index}`;
}

export function containsAggregate(expression: Expression): boolean {
  switch (expression.kind) {
    case 'call':
      return expression.over === undefined
        ? expression.inlineFunctions === undefined && isAggregateFunction(expression.name)
          || aggregateCallChildren(expression).some(containsAggregate)
        : aggregateCallChildren(expression).some(containsAggregate)
          || (expression.over.kind === 'specification' && windowSpecificationExpressions(expression.over.specification).some(containsAggregate));
    case 'binary':
      return containsAggregate(expression.left) || containsAggregate(expression.right);
    case 'isDistinctFrom':
      return containsAggregate(expression.left) || containsAggregate(expression.right);
    case 'between':
      return containsAggregate(expression.value) || containsAggregate(expression.lower) || containsAggregate(expression.upper);
    case 'in':
      return containsAggregate(expression.value) || expression.values.some(containsAggregate);
    case 'inSubquery':
      return containsAggregate(expression.value);
    case 'quantifiedComparison':
      return containsAggregate(expression.value)
        || (expression.source.kind === 'values' && expression.source.values.some(containsAggregate));
    case 'like':
      return containsAggregate(expression.value)
        || containsAggregate(expression.pattern)
        || (expression.escape !== undefined && containsAggregate(expression.escape));
    case 'case':
      return (expression.operand !== undefined && containsAggregate(expression.operand))
        || expression.branches.some((branch) => containsAggregate(branch.condition) || containsAggregate(branch.result))
        || (expression.elseExpression !== undefined && containsAggregate(expression.elseExpression));
    case 'unary':
    case 'isNull':
      return containsAggregate(expression.expression);
    case 'existsSubquery':
    case 'scalarSubquery':
      return false;
    default:
      return false;
  }
}

// Grouped expressions are fully bound before evaluation. Reuse their
// structural keys across groups without retaining completed query plans.
const groupedExpressionKeys = new WeakMap<Expression, string>();

export function evaluateGrouped(
  expression: Expression,
  rows: readonly Row[],
  aggregateValues: ReadonlyMap<string, TrinoValue> = new Map(),
  groupedValues: ReadonlyMap<string, TrinoValue> = new Map(),
  context: QueryEvaluationContext = { queryStartTime: Date.now(), timeZone: 'UTC' },
): TrinoValue {
  let key = groupedExpressionKeys.get(expression);
  if (key === undefined) {
    key = expressionKey(expression);
    groupedExpressionKeys.set(expression, key);
  }
  if (groupedValues.has(key)) return groupedValues.get(key) ?? null;
  switch (expression.kind) {
    case 'literal':
      return expression.value;
    case 'column':
      return evaluate(expression, rows[0] ?? {}, context);
    case 'star':
      throw new Error('A * expression must be used by an aggregate function');
    case 'unary':
      return checkedIntegerResult(evaluateUnary(expression.operator, evaluateGrouped(expression.expression, rows, aggregateValues, groupedValues, context)),
        expression.resolvedIntegerType);
    case 'isNull': {
      const isNull = evaluateGrouped(expression.expression, rows, aggregateValues, groupedValues, context) === null;
      return expression.negated ? !isNull : isNull;
    }
    case 'isDistinctFrom':
      return evaluateDistinctFrom(
        evaluateGrouped(expression.left, rows, aggregateValues, groupedValues, context),
        evaluateGrouped(expression.right, rows, aggregateValues, groupedValues, context),
        expression.negated,
        expression.resolvedOperandTypes,
      );
    case 'between':
      return evaluateBetween(
        evaluateGrouped(expression.value, rows, aggregateValues, groupedValues, context),
        evaluateGrouped(expression.lower, rows, aggregateValues, groupedValues, context),
        evaluateGrouped(expression.upper, rows, aggregateValues, groupedValues, context),
        expression.negated,
        expression.symmetric,
        expression.resolvedComparisonType,
      );
    case 'in':
      return evaluateIn(expression.value, expression.values, expression.negated, (child) =>
        evaluateGrouped(child, rows, aggregateValues, groupedValues, context), expression.resolvedComparisonType);
    case 'quantifiedComparison':
      return evaluateQuantifiedComparison(expression, rows[0] ?? {}, (child) =>
        evaluateGrouped(child, rows, aggregateValues, groupedValues, context));
    case 'inSubquery':
    case 'existsSubquery':
    case 'scalarSubquery':
      return evaluate(expression, rows[0] ?? {}, context);
    case 'like':
      return evaluateLike(
        evaluateGrouped(expression.value, rows, aggregateValues, groupedValues, context),
        evaluateGrouped(expression.pattern, rows, aggregateValues, groupedValues, context),
        expression.escape === undefined ? undefined : evaluateGrouped(expression.escape, rows, aggregateValues, groupedValues, context),
        expression.negated,
      );
    case 'case':
      return evaluateCase(expression, (child) => evaluateGrouped(child, rows, aggregateValues, groupedValues, context), context);
    case 'binary':
      return evaluateBinaryExpression(expression, (child) =>
        evaluateGrouped(child, rows, aggregateValues, groupedValues, context));
    case 'call': {
      if (expression.lambdaParameters !== undefined) {
        throw new Error('Lambda expressions can only be passed to higher-order functions');
      }
      if (expression.name.toLowerCase() === 'typeof') {
        return typeOfExpression(expression, rows[0] ?? {});
      }
      if (expression.over !== undefined) throw new Error('Window functions must be evaluated by the query engine');
      if (expression.castType !== undefined) {
        const argument = expression.arguments[0];
        if (argument === undefined) throw new Error('CAST requires one value');
        const input = evaluateGrouped(argument, rows, aggregateValues, groupedValues, context);
        try {
          return castValue(input, expression.castType, context, expression.resolvedCastSourceType);
        } catch (error) {
          if (expression.tryCast) return null;
          throw error;
        }
      }
      if (expression.inlineFunctions !== undefined) {
        return evaluateInlineFunctionCall(
          expression,
          (argument) => evaluateGrouped(argument, rows, aggregateValues, groupedValues, context),
          context,
          rows[0] ?? {},
        );
      }
      if (expression.jsonFunction !== undefined) {
        return evaluateJsonFunction(expression, (argument) =>
          evaluateGrouped(argument, rows, aggregateValues, groupedValues, context));
      }
      if (isAggregateFunction(expression.name)) {
        if (!aggregateValues.has(key)) throw new Error(`Aggregate ${expression.name} has no final state`);
        return aggregateValues.get(key) ?? null;
      }
      return checkedIntegerResult(coerceResult(evaluateCallExpression(
        expression.name,
        expression.arguments,
        (argument) => evaluateGrouped(argument, rows, aggregateValues, groupedValues, context),
        createLambdaRuntime(rows[0] ?? {}, context),
        context,
        expression.resolvedOperandTypes,
        expression.resolvedInputType,
        expression.resolvedResultType,
        expression.resolvedArgumentTypes,
      ), expression.resolvedResultType, context), expression.resolvedIntegerType);
    }
  }
}

function evaluateDistinctFrom(
  left: TrinoValue,
  right: TrinoValue,
  negated: boolean,
  operandTypes?: readonly [TrinoType, TrinoType],
): boolean {
  [left, right] = coerceNumericComparison(left, right, operandTypes);
  const equal = left === right && isVariantValue(left) ? true : left === null
    ? right === null
    : right !== null && valuesIdentical(left, right);
  return negated ? equal : !equal;
}

function evaluateBetween(
  value: TrinoValue,
  lower: TrinoValue,
  upper: TrinoValue,
  negated: boolean,
  symmetric: boolean,
  comparisonType?: TrinoType,
): TrinoValue {
  value = coerceComparisonValue(value, comparisonType);
  lower = coerceComparisonValue(lower, comparisonType);
  upper = coerceComparisonValue(upper, comparisonType);
  const ascending = and(
    evaluateBinary('>=', value, lower),
    evaluateBinary('<=', value, upper),
  );
  const result = symmetric
    ? or(ascending, and(
      evaluateBinary('>=', value, upper),
      evaluateBinary('<=', value, lower),
    ))
    : ascending;
  return negated ? (result === null ? null : !result) : result;
}

function evaluateIn(
  valueExpression: Expression,
  candidates: readonly Expression[],
  negated: boolean,
  evaluateChild: (expression: Expression) => TrinoValue,
  comparisonType?: TrinoType,
): TrinoValue {
  const value = coerceComparisonValue(evaluateChild(valueExpression), comparisonType);
  if (value === null) return null;
  let unknown = false;
  for (const candidateExpression of candidates) {
    const comparison = evaluateBinary('=', value, coerceComparisonValue(evaluateChild(candidateExpression), comparisonType));
    if (comparison === true) return !negated;
    if (comparison === null) unknown = true;
  }
  const result = unknown ? null : false;
  return negated ? (result === null ? null : !result) : result;
}

function evaluateQuantifiedComparison(
  expression: QuantifiedComparisonExpression,
  row: Row,
  evaluateChild: (child: Expression) => TrinoValue,
): boolean | null {
  const { source, operator, quantifier, resolvedComparisonType: comparisonType } = expression;
  const value = coerceComparisonValue(evaluateChild(expression.value), comparisonType);
  const candidates = source.kind === 'query'
    ? subqueryRows(row, queryKey(source.query)).map((values) => values[0] ?? null)
    : source.values.map(evaluateChild);
  let unknown = false;
  for (const candidate of candidates) {
    const result = evaluateBinary(operator, value, coerceComparisonValue(candidate, comparisonType));
    if (quantifier === 'ANY' && result === true) return true;
    if (quantifier === 'ALL' && result === false) return false;
    if (result === null) unknown = true;
  }
  if (unknown) return null;
  return quantifier === 'ALL';
}

function evaluateLike(
  value: TrinoValue,
  pattern: TrinoValue,
  escape: TrinoValue | undefined,
  negated: boolean,
): TrinoValue {
  if (value === null || pattern === null || escape === null) return null;
  const valueText = stringFunctionArgument('LIKE', [value], 0);
  const patternText = stringFunctionArgument('LIKE', [pattern], 0);
  const escapeCharacter = escape === undefined ? undefined : stringFunctionArgument('LIKE', [escape], 0);
  if (escapeCharacter !== undefined && [...escapeCharacter].length !== 1) {
    throw new Error('LIKE ESCAPE must be a single character');
  }
  const characters = [...patternText];
  const tokens: ({ readonly kind: 'many' | 'any' } | { readonly kind: 'literal'; readonly value: string })[] = [];
  for (let index = 0; index < characters.length; index++) {
    const character = characters[index]!;
    if (escapeCharacter !== undefined && character === escapeCharacter) {
      index++;
      const escaped = characters[index];
      if (escaped === undefined) throw new Error('LIKE pattern ends with the escape character');
      tokens.push({ kind: 'literal', value: escaped });
    } else if (character === '%') {
      if (tokens.at(-1)?.kind !== 'many') tokens.push({ kind: 'many' });
    } else if (character === '_') {
      tokens.push({ kind: 'any' });
    } else {
      tokens.push({ kind: 'literal', value: character });
    }
  }

  const charactersInValue = [...valueText];
  let valueIndex = 0;
  let patternIndex = 0;
  let lastManyIndex = -1;
  let valueAfterMany = 0;
  while (valueIndex < charactersInValue.length) {
    const token = tokens[patternIndex];
    const character = charactersInValue[valueIndex];
    if (token?.kind === 'literal' && token.value === character || token?.kind === 'any') {
      valueIndex++;
      patternIndex++;
    } else if (token?.kind === 'many') {
      lastManyIndex = patternIndex++;
      valueAfterMany = valueIndex;
    } else if (lastManyIndex >= 0) {
      patternIndex = lastManyIndex + 1;
      valueIndex = ++valueAfterMany;
    } else {
      return negated;
    }
  }
  while (tokens[patternIndex]?.kind === 'many') patternIndex++;
  const matches = patternIndex === tokens.length;
  return negated ? !matches : matches;
}

function evaluateCase(
  expression: Extract<Expression, { readonly kind: 'case' }>,
  evaluateChild: (child: Expression) => TrinoValue,
  context: QueryEvaluationContext,
): TrinoValue {
  const operand = expression.operand === undefined ? undefined
    : coerceComparisonValue(evaluateChild(expression.operand), expression.resolvedComparisonType);
  for (const branch of expression.branches) {
    const condition = coerceComparisonValue(evaluateChild(branch.condition), expression.resolvedComparisonType);
    const matches = operand === undefined
      ? condition === true
      : operand !== null && condition !== null && sqlValuesEqual(operand, condition) === true;
    if (matches) return coerceResult(evaluateChild(branch.result), expression.resolvedResultType, context);
  }
  return expression.elseExpression === undefined ? null
    : coerceResult(evaluateChild(expression.elseExpression), expression.resolvedResultType, context);
}

function coerceResult(value: TrinoValue, type: TrinoType | undefined, context: QueryEvaluationContext): TrinoValue {
  return value === null || type === undefined || type === 'unknown' ? value : castValue(value, type, context);
}

function isExactNumericType(type: TrinoType): boolean {
  return type === 'number' || isIntegerType(type) || decimalTypeParameters(type) !== undefined;
}

function assertNumberCompatibility(left: TrinoType, right: TrinoType, operator: string): void {
  if (left === 'unknown' || right === 'unknown') return;
  if (left === right) return;
  if (commonTemporalType([left, right]) !== undefined) return;
  if (commonIntervalType([left, right]) !== undefined) return;
  if (commonCharacterType([left, right]) !== undefined) return;
  if (commonComplexType([left, right]) !== undefined) return;
  if (isExactNumericType(left) && isExactNumericType(right)) return;
  const supportsFloating = (type: TrinoType): boolean => isIntegerType(type)
    || type === 'real' || type === 'double' || decimalTypeParameters(type) !== undefined;
  if (left !== 'number' && right !== 'number' && supportsFloating(left) && supportsFloating(right)) return;
  throw new TrinoSqlError('TYPE_MISMATCH', `${operator} cannot combine ${left} and ${right}`);
}

function commonResultType(types: readonly TrinoType[]): TrinoType {
  const known = types.filter((type) => type !== 'unknown');
  if (known.length === 0) return 'unknown';
  if (known.every((type) => type === 'hyperloglog' || type === 'p4hyperloglog')) {
    return known.includes('hyperloglog') ? 'hyperloglog' : 'p4hyperloglog';
  }
  const temporal = commonTemporalType(known);
  if (temporal !== undefined) return temporal;
  const interval = commonIntervalType(known);
  if (interval !== undefined) return interval;
  const character = commonCharacterType(known);
  if (character !== undefined) return character;
  const commonNumeric = commonNumericType(known);
  if (commonNumeric !== undefined) return commonNumeric;
  const complex = commonComplexType(known);
  if (complex !== undefined) return complex;
  if (known.every((type) => type === known[0])) return known[0]!;
  throw new Error(`Types ${known.join(' and ')} cannot be combined`);
}

function jsonFunctionInput(name: string, value: TrinoValue) {
  if (isJsonValue(value)) return value;
  const text = typeof value === 'string' ? value : isCharValue(value) ? trimCharPadding(value.value) : undefined;
  if (text !== undefined) {
    try {
      return parseJsonText(text);
    } catch {
      return null;
    }
  }
  throw new Error(`${name} requires a JSON or VARCHAR value`);
}

function arithmeticExpressionType(operator: string, left: TrinoType, right: TrinoType): TrinoType | undefined {
  const leftInterval = intervalTypeParameters(left);
  const rightInterval = intervalTypeParameters(right);
  const leftTemporal = temporalTypeParameters(left);
  const rightTemporal = temporalTypeParameters(right);
  if ((operator === '+' || operator === '-') && leftTemporal !== undefined && rightInterval !== undefined) {
    if (leftTemporal.kind === 'time' && rightInterval.family === 'yearMonth') {
      throw new Error(`Operator ${operator} cannot be applied to ${left} and ${right}`);
    }
    if (leftTemporal.kind === 'date' || rightInterval.family === 'yearMonth') return left;
    return temporalType(
      leftTemporal.kind,
      Math.max(leftTemporal.precision, rightInterval.fractionalSecondPrecision, 3),
      leftTemporal.withTimeZone,
    );
  }
  if (operator === '+' && leftInterval !== undefined && rightTemporal !== undefined) {
    if (rightTemporal.kind === 'time' && leftInterval.family === 'yearMonth') {
      throw new Error(`Operator + cannot be applied to ${left} and ${right}`);
    }
    if (rightTemporal.kind === 'date' || leftInterval.family === 'yearMonth') return right;
    return temporalType(
      rightTemporal.kind,
      Math.max(rightTemporal.precision, leftInterval.fractionalSecondPrecision, 3),
      rightTemporal.withTimeZone,
    );
  }
  if (operator === '-' && leftTemporal !== undefined && rightTemporal !== undefined) {
    const dateTimestampPair = !leftTemporal.withTimeZone
      && !rightTemporal.withTimeZone
      && (leftTemporal.kind === 'date' && rightTemporal.kind === 'timestamp'
        || leftTemporal.kind === 'timestamp' && rightTemporal.kind === 'date');
    if ((!dateTimestampPair && leftTemporal.kind !== rightTemporal.kind)
      || leftTemporal.withTimeZone !== rightTemporal.withTimeZone) {
      throw new Error(`Operator - cannot be applied to ${left} and ${right}`);
    }
    const precision = Math.max(6, leftTemporal.precision, rightTemporal.precision);
    return derivedIntervalType('day', 'second', precision);
  }
  if (leftInterval !== undefined || rightInterval !== undefined) {
    if (leftInterval !== undefined && rightInterval !== undefined) {
      if (operator !== '+' && operator !== '-') {
        throw new Error(`Operator ${operator} cannot be applied to ${left} and ${right}`);
      }
      const common = commonIntervalType([left, right]);
      if (common === undefined) throw new Error(`Operator ${operator} cannot be applied to ${left} and ${right}`);
      const family = leftInterval.family;
      const precision = family === 'dayTime'
        ? Math.max(leftInterval.fractionalSecondPrecision, rightInterval.fractionalSecondPrecision)
        : 0;
      return derivedIntervalType(family === 'yearMonth' ? 'year' : 'day', family === 'yearMonth' ? 'month' : 'second', precision);
    }
    const interval = (leftInterval ?? rightInterval)!;
    const numeric = leftInterval === undefined ? left : right;
    if ((operator === '*' || operator === '/' && leftInterval !== undefined) && commonNumericType([numeric]) !== undefined) {
      return derivedIntervalType(interval.startUnit, interval.endUnit, interval.fractionalSecondPrecision);
    }
    throw new Error(`Operator ${operator} cannot be applied to ${left} and ${right}`);
  }
  return undefined;
}

/** `array || array`, `array || element` and `element || array`, as in Trino. */
function arrayConcatenationType(left: TrinoType, right: TrinoType): TrinoType | undefined {
  const leftArray = parseComplexType(left);
  const rightArray = parseComplexType(right);
  if (leftArray?.kind !== 'array' && rightArray?.kind !== 'array') return undefined;
  if (leftArray?.kind === 'array' && rightArray?.kind === 'array') return commonResultType([left, right]);
  return leftArray?.kind === 'array'
    ? commonResultType([left, arrayType(right)])
    : commonResultType([arrayType(left), right]);
}

function concatenateArrays(left: TrinoValue, right: TrinoValue): TrinoValue {
  const type = arrayConcatenationType(inferType(left), inferType(right))!;
  const values = (value: TrinoValue): readonly TrinoValue[] => isArrayValue(value) ? value.values : [value];
  return coerceNestedValue([...values(left), ...values(right)], type);
}

function commonNumericType(types: readonly TrinoType[]): TrinoType | undefined {
  if (types.includes('number')) {
    if (types.every(isExactNumericType)) return 'number';
    throw new Error(`Types ${types.join(' and ')} cannot be combined`);
  }
  if (!types.every((type) => isIntegerType(type)
    || type === 'real' || type === 'double' || decimalTypeParameters(type) !== undefined)) return undefined;
  if (types.includes('double')) return 'double';
  if (types.includes('real')) return 'real';
  const hasDecimal = types.some((type) => decimalTypeParameters(type) !== undefined);
  if (!hasDecimal) {
    return commonIntegerType(types);
  }
  let result = numericParameters(types[0]!)!;
  for (const type of types.slice(1)) {
    result = decimalTypeParameters(decimalCommonType(result, numericParameters(type)!)) ?? result;
  }
  return decimalType(result.precision, result.scale);
}

function floatingComparisonType(types: readonly TrinoType[]): TrinoType | undefined {
  const known = types.filter((type) => type !== 'unknown');
  if (known.length === 0 || !known.every(isNumericTrinoType)) return undefined;
  const common = commonNumericType(known);
  return common === 'real' || common === 'double' ? common : undefined;
}

function coerceComparisonValue(value: TrinoValue, type?: TrinoType): TrinoValue {
  if (value === null || (type !== 'real' && type !== 'double')) return value;
  const number = valueAsNumber(value);
  return type === 'real' ? Math.fround(number) : number;
}

function numericParameters(type: TrinoType): { readonly precision: number; readonly scale: number } | undefined {
  return decimalTypeParameters(type)
    ?? (integerDecimalPrecision(type) === undefined
      ? undefined
      : { precision: integerDecimalPrecision(type)!, scale: 0 });
}

function decimalArithmeticWithUnknown(operator: string, left: TrinoType, right: TrinoType): TrinoType | undefined {
  if (operator !== '+' && operator !== '-' && operator !== '*' && operator !== '/' && operator !== '%') return undefined;
  if (left !== 'unknown' && right !== 'unknown') return undefined;
  const known = decimalTypeParameters(left === 'unknown' ? right : left);
  if (known === undefined) return undefined;
  const unknown = { precision: 1, scale: 0 };
  return decimalArithmeticType(operator, left === 'unknown' ? unknown : known, right === 'unknown' ? unknown : known);
}

export function expressionKey(expression: Expression): string {
  return JSON.stringify(expression, expressionKeyReplacer);
}

export function queryKey(query: QueryStatement): string {
  return JSON.stringify(query, expressionKeyReplacer);
}

function expressionKeyReplacer(key: string, value: unknown): unknown {
  if (key === 'quoted' || key === 'lambdaParameterTypes' || key === 'lambdaReturnType' || key === 'resolvedTypeOf'
    || key === 'resolvedIntegerType' || key === 'resolvedOperandTypes' || key === 'resolvedCastSourceType'
    || key === 'resolvedInputType' || key === 'resolvedComparisonType' || key === 'resolvedResultType'
    || key === 'resolvedRangeOperandTypes' || key === 'resolvedArgumentTypes') return undefined;
  if (typeof value === 'number' && (!Number.isFinite(value) || Object.is(value, -0))) {
    return { floatingPoint: Object.is(value, -0) ? '-0' : String(value) };
  }
  return typeof value === 'bigint' ? { bigint: String(value) } : value;
}

function typeOfExpression(expression: Extract<Expression, { kind: 'call' }>, row: Row): string {
  if (expression.arguments.length !== 1) throw new Error('typeof requires one argument');
  const type = expression.resolvedTypeOf ?? expressionType(
    expression.arguments[0]!,
    Object.entries(row).map(([name, value]) => ({ name, type: inferType(value), nullable: true })),
  );
  return displayType(type);
}

function displayType(type: TrinoType): string {
  if (type === 'hyperloglog') return 'HyperLogLog';
  if (type === 'p4hyperloglog') return 'P4HyperLogLog';
  if (type === 'setdigest') return 'SetDigest';
  if (type === 'geometry') return 'Geometry';
  if (type === 'sphericalgeography') return 'SphericalGeography';
  if (type === 'bingtile') return 'BingTile';
  if (type === 'kdbtree') return 'KdbTree';
  const descriptor = parseComplexType(type);
  if (descriptor === undefined) return type;
  if (descriptor.kind === 'array') return 'array(' + displayType(descriptor.elementType) + ')';
  if (descriptor.kind === 'map') return 'map(' + displayType(descriptor.keyType) + ', ' + displayType(descriptor.valueType) + ')';
  return 'row(' + descriptor.fields.map((field) => {
    const name = field.name === undefined ? '' : '"' + field.name.replace(/"/g, '""') + '" ';
    return name + displayType(field.type);
  }).join(', ') + ')';
}

function concatenatedCharacterType(types: readonly TrinoType[]): TrinoType {
  const length = types.reduce((total, type) => total + (characterTypeParameters(type)?.length ?? 0), 0);
  if (length > 65_536) throw new Error('CHAR length exceeds the maximum of 65536');
  return charType(length);
}

function varcharFromCharacterType(type: TrinoType): TrinoType {
  return varcharType(characterTypeParameters(type)?.length);
}

function stringExpansionType(source: TrinoType, replacement: TrinoType, regexp: boolean): TrinoType {
  const x = characterTypeParameters(source)?.length;
  const y = characterTypeParameters(replacement)?.length;
  if (x === undefined || y === undefined) return 'varchar';
  const sourceLength = BigInt(x);
  const replacementLength = BigInt(y);
  const expansion = regexp
    ? ((sourceLength * replacementLength / 2n) > replacementLength
      ? sourceLength * replacementLength / 2n
      : replacementLength)
    : replacementLength;
  const length = sourceLength + expansion * (sourceLength + 1n);
  return length > BigInt(MAX_VARCHAR_LENGTH) ? 'varchar' : varcharType(Number(length));
}

type EvaluatedSubqueryRows = readonly (readonly TrinoValue[])[];

const subqueryResultsByRow = new WeakMap<object, ReadonlyMap<string, EvaluatedSubqueryRows>>();

export function attachSubqueryResults(
  row: Row,
  results: ReadonlyMap<string, EvaluatedSubqueryRows>,
): void {
  const merged = new Map(subqueryResultsByRow.get(row));
  for (const [key, rows] of results) merged.set(key, rows);
  subqueryResultsByRow.set(row, merged);
}

export function getSubqueryResults(row: Row): ReadonlyMap<string, EvaluatedSubqueryRows> {
  return subqueryResultsByRow.get(row) ?? new Map();
}

function windowSpecificationExpressions(specification: import('./ast.js').WindowSpecification): readonly Expression[] {
  return [
    ...specification.partitionBy,
    ...specification.orderBy.map((item) => item.expression),
    ...(specification.frame === undefined ? [] : [
      ...(specification.frame.start.kind === 'PRECEDING' || specification.frame.start.kind === 'FOLLOWING'
        ? [specification.frame.start.offset]
        : []),
      ...(specification.frame.end.kind === 'PRECEDING' || specification.frame.end.kind === 'FOLLOWING'
        ? [specification.frame.end.offset]
        : []),
    ]),
  ];
}

function subqueryRows(row: Row, key: string): EvaluatedSubqueryRows {
  const rows = subqueryResultsByRow.get(row)?.get(key);
  if (rows === undefined) throw new Error('Subquery results are not available for this row');
  return rows;
}

export function compareSortValues(
  left: TrinoValue,
  right: TrinoValue,
  order: Pick<SortItem, 'direction' | 'nulls'>,
): number {
  if (left === null || right === null) {
    if (left === null && right === null) return 0;
    return left === null ? (order.nulls === 'FIRST' ? -1 : 1) : (order.nulls === 'FIRST' ? 1 : -1);
  }
  const leftNaN = typeof left === 'number' && Number.isNaN(left);
  const rightNaN = typeof right === 'number' && Number.isNaN(right);
  // Trino selects the unordered comparison from the null placement.
  const comparison = leftNaN || rightNaN
    ? leftNaN === rightNaN ? 0 : (leftNaN ? 1 : -1) * (order.nulls === 'FIRST' ? -1 : 1)
    : compareValues(left, right);
  return order.direction === 'DESC' ? -comparison : comparison;
}

export function compareValues(left: TrinoValue, right: TrinoValue): number {
  if (left === null) return right === null ? 0 : 1;
  if (right === null) return -1;
  if (isVariantValue(left) || isVariantValue(right)) {
    if (!isVariantValue(left) || !isVariantValue(right)) throw new Error('Cannot compare values with different types');
    return variantEquals(left, right) ? 0 : 1;
  }
  if (isColorValue(left) || isColorValue(right)) {
    if (!isColorValue(left) || !isColorValue(right)) throw new Error('Cannot compare values with different types');
    return left.value < right.value ? -1 : left.value > right.value ? 1 : 0;
  }
  if (isBingTileValue(left) || isBingTileValue(right)) {
    if (!isBingTileValue(left) || !isBingTileValue(right)) throw new Error('Cannot compare values with different types');
    const encode = (tile: { x: number; y: number; zoom: number }): bigint =>
      (BigInt(tile.x) << 28n) + (BigInt(tile.y) << 5n) + BigInt(tile.zoom);
    const a = encode(left), b = encode(right);
    return a < b ? -1 : a > b ? 1 : 0;
  }
  if (isGeometryValue(left) || isGeometryValue(right)) {
    if (!isGeometryValue(left) || !isGeometryValue(right) || left.type !== right.type) {
      throw new Error('Cannot compare values with different types');
    }
    return Buffer.compare(Buffer.from(geometryBytes(left)), Buffer.from(geometryBytes(right)));
  }
  if (isJsonValue(left) || isJsonValue(right)) throw new Error('JSON values cannot be compared');
  if (typeof left === 'string' && typeof right === 'string') return compareText(left, right);
  if (isCharValue(left) || isCharValue(right)) {
    if (isCharValue(left) && isCharValue(right)) return compareText(left.value, right.value, true);
    if (!(isCharValue(left) || typeof left === 'string') || !(isCharValue(right) || typeof right === 'string')) {
      throw new Error('Cannot compare values with different types');
    }
    const a = isCharValue(left) ? trimCharPadding(left.value) : left;
    const b = isCharValue(right) ? trimCharPadding(right.value) : right;
    return compareText(a, b);
  }
  const complexOrder = compareComplexValues(left, right, compareValues);
  if (complexOrder !== undefined) return complexOrder;
  if (isArrayValue(left) || isMapValue(left) || isRowValue(left)
    || isArrayValue(right) || isMapValue(right) || isRowValue(right)) {
    if (isMapValue(left) && isMapValue(right) && trinoValueKey(left) === trinoValueKey(right)) return 0;
    throw new Error('Cannot order values of type MAP, ARRAY, or ROW');
  }
  if (isTemporalValue(left) || isTemporalValue(right)) {
    if (!isTemporalValue(left) || !isTemporalValue(right)) {
      throw new Error('Cannot compare values with different types');
    }
    if (left.type !== right.type && commonTemporalType([left.type, right.type]) === undefined) {
      throw new Error('Cannot compare values with different types');
    }
    const a = temporalComparisonKey(left);
    const b = temporalComparisonKey(right);
    return a < b ? -1 : a > b ? 1 : 0;
  }
  if (isIntervalValue(left) || isIntervalValue(right)) {
    if (!isIntervalValue(left) || !isIntervalValue(right)) {
      throw new Error('Cannot compare values with different types');
    }
    return intervalCompare(left, right);
  }
  if (left instanceof Uint8Array || right instanceof Uint8Array) {
    if (!(left instanceof Uint8Array) || !(right instanceof Uint8Array)) {
      throw new Error('Cannot compare values with different types');
    }
    return compareBytes(left, right);
  }
  if (isNumberValue(left) || isNumberValue(right)) return numberCompare(asNumberValue(left), asNumberValue(right));
  if ((typeof left === 'number' || typeof left === 'bigint')
    && (typeof right === 'number' || typeof right === 'bigint')) {
    const leftNaN = typeof left === 'number' && Number.isNaN(left);
    const rightNaN = typeof right === 'number' && Number.isNaN(right);
    if (leftNaN || rightNaN) return leftNaN === rightNaN ? 0 : leftNaN ? 1 : -1;
    return left < right ? -1 : left > right ? 1 : 0;
  }
  if (isDecimalValue(left) && isDecimalValue(right)) return decimalCompare(left, right);
  if (isDecimalValue(left) && typeof right === 'bigint') return decimalCompare(left, decimalFromBigInt(right));
  if (typeof left === 'bigint' && isDecimalValue(right)) return decimalCompare(decimalFromBigInt(left), right);
  if (isDecimalValue(left) && typeof right === 'number') {
    const numeric = Number(decimalToString(left));
    return numeric < right ? -1 : numeric > right ? 1 : 0;
  }
  if (typeof left === 'number' && isDecimalValue(right)) {
    const numeric = Number(decimalToString(right));
    return left < numeric ? -1 : left > numeric ? 1 : 0;
  }
  if (typeof left !== typeof right) throw new Error('Cannot compare values with different types');
  if (typeof left === 'boolean' && typeof right === 'boolean') return left === right ? 0 : left ? 1 : -1;
  const a = String(left);
  const b = String(right);
  return a < b ? -1 : a > b ? 1 : 0;
}

function valuesEqual(left: TrinoValue, right: TrinoValue): boolean {
  if (isVariantValue(left) || isVariantValue(right)) return isVariantValue(left) && isVariantValue(right) && variantEquals(left, right);
  if (isFloatingNaN(left) || isFloatingNaN(right)) return false;
  if (isJsonValue(left) || isJsonValue(right)) {
    return isJsonValue(left) && isJsonValue(right) && jsonNodesEqual(left.value, right.value);
  }
  if (isArrayValue(left) || isMapValue(left) || isRowValue(left)
    || isArrayValue(right) || isMapValue(right) || isRowValue(right)) {
    return trinoValueKey(left) === trinoValueKey(right);
  }
  if (isNumberValue(left) || isNumberValue(right)) return numberEquals(asNumberValue(left), asNumberValue(right));
  return compareValues(left, right) === 0;
}

function sqlValuesEqual(left: TrinoValue, right: TrinoValue): boolean | null {
  if (left === null || right === null) return null;
  if ((isArrayValue(left) && isArrayValue(right)) || (isRowValue(left) && isRowValue(right))) {
    if (left.values.length !== right.values.length) return false;
    let unknown = false;
    for (let index = 0; index < left.values.length; index++) {
      const equal = sqlValuesEqual(left.values[index] ?? null, right.values[index] ?? null);
      if (equal === false) return false;
      if (equal === null) unknown = true;
    }
    return unknown ? null : true;
  }
  if (isMapValue(left) && isMapValue(right)) {
    if (left.entries.length !== right.entries.length) return false;
    const rightValues = new Map(right.entries.map(([key, value]) => [trinoValueKey(key), value]));
    let unknown = false;
    for (const [key, value] of left.entries) {
      const keyText = trinoValueKey(key);
      if (!rightValues.has(keyText)) return false;
      const equal = sqlValuesEqual(value, rightValues.get(keyText) ?? null);
      if (equal === false) return false;
      if (equal === null) unknown = true;
    }
    return unknown ? null : true;
  }
  return valuesEqual(left, right);
}

function valuesIdentical(left: TrinoValue, right: TrinoValue): boolean {
  if (isVariantValue(left) || isVariantValue(right)) return isVariantValue(left) && isVariantValue(right) && variantEquals(left, right);
  if (isFloatingNaN(left) || isFloatingNaN(right)) return isFloatingNaN(left) && isFloatingNaN(right);
  if (isJsonValue(left) || isJsonValue(right)) {
    return isJsonValue(left) && isJsonValue(right) && jsonNodesEqual(left.value, right.value);
  }
  if (isArrayValue(left) || isMapValue(left) || isRowValue(left)
    || isArrayValue(right) || isMapValue(right) || isRowValue(right)) {
    return trinoValueKey(left) === trinoValueKey(right);
  }
  if (isNumberValue(left) || isNumberValue(right)) return numberCompare(asNumberValue(left), asNumberValue(right)) === 0;
  return compareValues(left, right) === 0;
}

function castTemporalValue(value: TemporalValue, type: TrinoType, context?: QueryEvaluationContext): TemporalValue {
  const from = temporalTypeParameters(value.type)!;
  const to = temporalTypeParameters(type)!;
  const session = context ?? { queryStartTime: Date.now(), timeZone: 'UTC' };
  const local = temporalLocalValue(value);
  if (from.kind === 'date' && to.kind === 'timestamp') {
    return temporalValue(`${local} 00:00:00${to.withTimeZone ? ' ' + session.timeZone : ''}`, type as TemporalValue['type']);
  }
  if (from.kind === 'timestamp' && to.kind === 'date') return temporalValue(local.slice(0, 10), 'date');
  if (from.kind === 'timestamp' && to.kind === 'time') {
    const clock = local.slice(11);
    if (!to.withTimeZone) return temporalValue(clock, type as TemporalValue['type']);
    const zoned = from.withTimeZone ? value
      : temporalValue(`${local} ${session.timeZone}`, temporalType('timestamp', from.precision, true));
    const offset = temporalTimeZoneOffset(zoned.timeZone ?? 'UTC', timestampEpochMillis(zoned));
    return temporalValue(clock + offset, type as TemporalValue['type']);
  }
  if (from.kind === 'time' && to.kind === 'timestamp') {
    const zone = to.withTimeZone && from.withTimeZone ? value.timeZone ?? 'UTC' : session.timeZone;
    const today = temporalLocalValue(temporalAtTimeZone(queryTimestamp(session, 3), zone)).slice(0, 10);
    return temporalValue(`${today} ${local}${to.withTimeZone ? ' ' + zone : ''}`, type as TemporalValue['type']);
  }
  if (from.kind === to.kind && from.withTimeZone !== to.withTimeZone) {
    if (!to.withTimeZone) return temporalValue(local, type as TemporalValue['type']);
    const zone = from.kind === 'time'
      ? temporalTimeZoneOffset(session.timeZone, session.queryStartTime) : session.timeZone;
    return temporalValue(`${local} ${zone}`, type as TemporalValue['type']);
  }
  return temporalValue(value, type as TemporalValue['type']);
}

function castJsonComplex(value: JsonNode, type: TrinoType, context?: QueryEvaluationContext): TrinoValue {
  if (value.kind === 'null') return null;
  const descriptor = parseComplexType(type);
  if (descriptor?.kind === 'array' && value.kind === 'array') {
    return coerceNestedValue(value.values.map((item) => castValue(jsonValueFromNode(item), descriptor.elementType, context)), type);
  }
  if (descriptor?.kind === 'map' && value.kind === 'object') {
    const entries = value.entries.map(({ key, value: item }) => [
      castValue(key, descriptor.keyType, context, 'varchar'),
      castValue(jsonValueFromNode(item), descriptor.valueType, context),
    ] as const);
    return coerceNestedValue(entries, type);
  }
  if (descriptor?.kind === 'row') {
    let fields: readonly JsonNode[];
    if (value.kind === 'array' && value.values.length === descriptor.fields.length) {
      fields = value.values;
    } else if (value.kind === 'object' && descriptor.fields.every((field) => field.name !== undefined)) {
      const indexes = new Map(descriptor.fields.map((field, index) => [field.name!.toLowerCase(), index]));
      const result: JsonNode[] = descriptor.fields.map(() => ({ kind: 'null' }));
      const seen = new Set<number>();
      for (const entry of value.entries) {
        const index = indexes.get(entry.key.toLowerCase());
        if (index === undefined) continue;
        if (seen.has(index)) throw new Error('Duplicate JSON row field');
        seen.add(index);
        result[index] = entry.value;
      }
      fields = result;
    } else {
      throw new Error(`Cannot cast JSON to ${type}`);
    }
    return coerceNestedValue(fields.map((item, index) =>
      castValue(jsonValueFromNode(item), descriptor.fields[index]!.type, context)), type);
  }
  throw new Error(`Cannot cast JSON to ${type}`);
}

function castComplexValue(value: TrinoValue, type: TrinoType, context?: QueryEvaluationContext): TrinoValue {
  const target = parseComplexType(type);
  const source = isArrayValue(value) || isMapValue(value) || isRowValue(value) ? parseComplexType(value.type) : undefined;
  if (target?.kind === 'array' && source?.kind === 'array' && isArrayValue(value)) {
    return coerceNestedValue(value.values.map((item) => castValue(item, target.elementType, context, source.elementType)), type);
  }
  if (target?.kind === 'map' && source?.kind === 'map' && isMapValue(value)) {
    const entries = value.entries.map(([key, item]) => [
      castValue(key, target.keyType, context, source.keyType),
      castValue(item, target.valueType, context, source.valueType),
    ] as const);
    return coerceNestedValue(entries, type);
  }
  if (target?.kind === 'row' && source?.kind === 'row' && isRowValue(value)) {
    return coerceNestedValue(value.values.map((item, index) =>
      castValue(item, target.fields[index]!.type, context, source.fields[index]!.type)), type);
  }
  throw new Error(`Cannot cast value to ${type}`);
}

function castValue(value: TrinoValue, type: TrinoType, context?: QueryEvaluationContext, sourceType?: TrinoType): TrinoValue {
  try {
    return castValueUnchecked(value, type, context, sourceType);
  } catch (error) {
    if (error instanceof TrinoSqlError && typeof value !== 'string' && !isCharValue(value)) throw error;
    if (error instanceof Error) throw new TrinoSqlError('INVALID_CAST_ARGUMENT', error.message);
    throw error;
  }
}

function castValueUnchecked(value: TrinoValue, type: TrinoType, context?: QueryEvaluationContext, sourceType?: TrinoType): TrinoValue {
  if (value === null) return null;
  if (type === 'variant') return isVariantValue(value) ? value : variantFromSql(value, sourceType ?? inferType(value));
  if (isVariantValue(value)) return variantToSql(value, type, (item, target, source) => castValue(item, target, context, source));
  if (type === 'color') {
    if (isColorValue(value)) return value;
    throw new TrinoSqlError('INVALID_CAST_ARGUMENT', 'Cannot cast value to color');
  }
  if (type === 'kdbtree') {
    if (isKdbTreeValue(value)) return value;
    if (typeof value === 'string') return parseKdbTree(value);
    throw new TrinoSqlError('INVALID_CAST_ARGUMENT', 'Invalid JSON string for KDB tree');
  }
  if (type === 'bingtile') {
    if (isBingTileValue(value)) return value;
    throw new TrinoSqlError('INVALID_CAST_ARGUMENT', 'Cannot cast value to bingtile');
  }
  if (type === 'geometry' || type === 'sphericalgeography') {
    if (isGeometryValue(value) && value.type === type) return value;
    throw new TrinoSqlError('INVALID_CAST_ARGUMENT', 'Cannot cast value to ' + type);
  }
  if (quantileDigestValueType(type) !== undefined || sourceType !== undefined && quantileDigestValueType(sourceType) !== undefined && type === 'varbinary') {
    if (!(value instanceof Uint8Array)) throw new Error('Invalid QDigest value');
    return Uint8Array.from(value);
  }
  if (type === 'setdigest' || sourceType === 'setdigest' && type === 'hyperloglog') {
    if (!(value instanceof Uint8Array)) throw new Error('Invalid SetDigest value');
    return type === 'hyperloglog' ? SetDigest.hllBytes(value) : Uint8Array.from(value);
  }
  if (type === 'tdigest' || sourceType === 'tdigest' && type === 'varbinary') {
    if (!(value instanceof Uint8Array)) throw new Error('Invalid T-Digest value');
    return TDigest.deserializeTrino(value).serializeTrino();
  }
  if (type === 'hyperloglog' || type === 'p4hyperloglog') {
    if (!(value instanceof Uint8Array)) throw new Error('Invalid HyperLogLog value');
    return type === 'p4hyperloglog' ? HyperLogLog.deserializeTrino(value).serializeTrino(true) : Uint8Array.from(value);
  }
  if (type === 'json') {
    const source = sourceType ?? inferType(value);
    if (!canEncodeJson(source)) throw new TrinoSqlError('INVALID_CAST_ARGUMENT', `Cannot cast ${source} to JSON`);
    return jsonValueFromSqlValue(value, source);
  }
  if (isJsonValue(value)) {
    if (parseComplexType(type) !== undefined) {
      if (!canDecodeJson(type)) throw new TrinoSqlError('INVALID_CAST_ARGUMENT', `Cannot cast JSON to ${type}`);
      return castJsonComplex(value.value, type, context);
    }
    if (value.value.kind === 'null') return null;
    if (isCharacterType(type)) {
      const text = jsonNodeScalarText(value.value);
      const limit = characterTypeParameters(type)?.length;
      if (text === null) return null;
      if (limit !== undefined && codePointLength(text) > limit) throw new Error(`Cannot cast JSON to ${type}`);
      return normalizeCharacterValue(text, type);
    }
    if (value.value.kind === 'boolean' || value.value.kind === 'string') return castValue(value.value.value, type, context);
    if (value.value.kind === 'number') return castValue(numberFromString(value.value.text), type, context);
    throw new Error(`Cannot cast JSON ${value.value.kind} to ${type}`);
  }
  if (isCharacterType(type)) {
    if (isCharValue(value) || typeof value === 'string') return normalizeCharacterValue(value, type);
    if (isTemporalValue(value)) return normalizeCharacterValue(formatTemporalValue(value), type);
    if (isIntervalValue(value)) return normalizeCharacterValue(intervalToString(value), type);
    if (isDecimalValue(value)) return normalizeCharacterValue(decimalToString(value), type);
    if (isNumberValue(value)) return normalizeCharacterValue(numberToString(value), type);
    if (typeof value === 'number' && (sourceType === 'real' || sourceType === 'double')) {
      return normalizeCharacterValue(formatFloatingPointCast(value, sourceType === 'real'), type);
    }
    if (value instanceof Uint8Array) return normalizeCharacterValue(Buffer.from(value).toString('utf8'), type);
    return normalizeCharacterValue(String(value), type);
  }
  if (isCharValue(value)) return castValue(type === 'varbinary' ? value.value : trimCharPadding(value.value), type, context, sourceType);
  if (parseComplexType(type) !== undefined) return castComplexValue(value, type, context);
  if (isIntervalType(type)) {
    if (typeof value === 'string' || isIntervalValue(value)) return castInterval(value, type);
    throw new Error(`Cannot cast ${String(value)} to ${type}`);
  }
  if (isTemporalType(type)) {
    if (isTemporalValue(value)) return castTemporalValue(value, type, context);
    if (typeof value === 'string') return temporalValue(value, type);
    throw new Error(`Cannot cast ${String(value)} to ${type}`);
  }
  if (type === 'number') {
    if (typeof value === 'boolean') return numberFromString(value ? '1' : '0');
    if (isNumberValue(value)) return value;
    if (isDecimalValue(value)) return numberFromString(decimalToString(value));
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'bigint') {
      return numberFromString(String(value));
    }
    throw new Error(`Cannot cast ${String(value)} to number`);
  }
  const decimalTarget = decimalTypeParameters(type);
  if (decimalTarget !== undefined) {
    if (typeof value === 'boolean') return decimalFromString(value ? '1' : '0', decimalTarget.precision, decimalTarget.scale);
    if (isDecimalValue(value)) return decimalRescale(value, decimalTarget.precision, decimalTarget.scale);
    if (isNumberValue(value)) {
      return decimalFromString(numberCanonicalString(value), decimalTarget.precision, decimalTarget.scale, true);
    }
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'bigint') {
      return decimalFromString(String(value), decimalTarget.precision, decimalTarget.scale, true);
    }
    throw new Error(`Cannot cast ${String(value)} to ${type}`);
  }
  if (type === 'uuid') {
    if (typeof value === 'string') return normalizeUuid(value);
    if (value instanceof Uint8Array) return uuidFromBytes(value);
    throw new Error(`Cannot cast ${String(value)} to uuid`);
  }
  if (type === 'varbinary') {
    if (value instanceof Uint8Array) return new Uint8Array(value);
    if (typeof value === 'string' && sourceType === 'uuid') return new Uint8Array(Buffer.from(value.replace(/-/g, ''), 'hex'));
    if (typeof value === 'string') return new Uint8Array(Buffer.from(value, 'utf8'));
    throw new Error(`Cannot cast ${String(value)} to varbinary`);
  }
  if (type === 'boolean') {
    if (typeof value === 'boolean') return value;
    if (typeof value === 'bigint' || typeof value === 'number') return value !== 0 && value !== 0n;
    if (isDecimalValue(value)) return value.unscaled !== 0n;
    if (isNumberValue(value)) return 'special' in value ? value.special !== 'NaN' : value.unscaled !== 0n;
    if (typeof value === 'string') {
      const normalized = value.toLowerCase();
      if (['true', 't', '1'].includes(normalized)) return true;
      if (['false', 'f', '0'].includes(normalized)) return false;
    }
    throw new Error(`Cannot cast ${String(value)} to boolean`);
  }
  if (type === 'double') {
    if (typeof value === 'boolean') return value ? 1 : 0;
    if (typeof value === 'number') return value;
    if (typeof value === 'bigint') return Number(value);
    if (isDecimalValue(value)) return Number(decimalToString(value));
    if (isNumberValue(value)) return numberToDouble(value);
    if (typeof value === 'string') {
      const normalized = value.trim();
      const numeric = /^[+-]?(?:(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?|Infinity|NaN)$/i;
      if (numeric.test(normalized)) return Number(normalized);
    }
    throw new Error(`Cannot cast ${String(value)} to double`);
  }
  if (type === 'real') {
    let numeric: number;
    if (typeof value === 'boolean') numeric = value ? 1 : 0;
    else if (typeof value === 'number') numeric = value;
    else if (typeof value === 'bigint') numeric = Number(value);
    else if (isDecimalValue(value)) numeric = Number(decimalToString(value));
    else if (isNumberValue(value)) numeric = numberToDouble(value);
    else if (typeof value === 'string') {
      const normalized = value.trim();
      const numericText = /^[+-]?(?:(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?|Infinity|NaN)$/i;
      if (!numericText.test(normalized)) throw new Error(`Cannot cast ${String(value)} to real`);
      numeric = Number(normalized);
    } else {
      throw new Error(`Cannot cast ${String(value)} to real`);
    }
    return Math.fround(numeric);
  }
  if (isIntegerType(type)) {
    let result: bigint;
    if (typeof value === 'boolean') result = value ? 1n : 0n;
    else if (typeof value === 'bigint') result = value;
    else if (isDecimalValue(value)) result = decimalRoundToInteger(value, 38).unscaled;
    else if (isNumberValue(value)) result = numberToBigInt(value);
    else if (typeof value === 'number' && Number.isFinite(value)) {
      result = BigInt(value < 0 ? -Math.round(-value) : Math.round(value));
    }
    else if (typeof value === 'string' && /^[+-]?\d+$/.test(value.trim())) result = BigInt(value.trim());
    else throw new Error(`Cannot cast ${String(value)} to integer`);
    return checkedInteger(result, type);
  }
  throw new Error(`CAST to ${type} is not supported`);
}

function evaluateBinaryExpression(
  expression: Extract<Expression, { readonly kind: 'binary' }>,
  evaluateChild: (child: Expression) => TrinoValue,
): TrinoValue {
  const left = evaluateChild(expression.left);
  if (expression.operator === 'AND' && left !== null && !asBoolean(left)) return false;
  if (expression.operator === 'OR' && left !== null && asBoolean(left)) return true;
  return evaluateBinary(expression.operator, left, evaluateChild(expression.right),
    expression.resolvedIntegerType, expression.resolvedOperandTypes);
}

function evaluateBinary(
  operator: string,
  left: TrinoValue,
  right: TrinoValue,
  integerType?: IntegerTrinoType,
  operandTypes?: readonly [TrinoType, TrinoType],
): TrinoValue {
  if (operator === 'AND') return and(left, right);
  if (operator === 'OR') return or(left, right);
  if (left === null || right === null) return null;
  if (['=', '<>', '!=', '<', '>', '<=', '>='].includes(operator)) {
    [left, right] = coerceNumericComparison(left, right, operandTypes);
  }
  if (operator === '=' || operator === '<>' || operator === '!=') {
    const equal = left === right && isVariantValue(left) ? true : sqlValuesEqual(left, right);
    return equal === null || operator === '=' ? equal : !equal;
  }
  if (['<', '>', '<=', '>='].includes(operator)) {
    if (isFloatingNaN(left) || isFloatingNaN(right)
      || isNumberNaN(left) || isNumberNaN(right)) return false;
    const order = compareValues(left, right);
    if (operator === '<') return order < 0;
    if (operator === '>') return order > 0;
    if (operator === '<=') return order <= 0;
    return order >= 0;
  }
  if (operator === '||') {
    if (isArrayValue(left) || isArrayValue(right)) return concatenateArrays(left, right);
    if (left instanceof Uint8Array || right instanceof Uint8Array) {
      if (!(left instanceof Uint8Array) || !(right instanceof Uint8Array)) {
        throw new Error('Binary concatenation requires two VARBINARY values');
      }
      return Uint8Array.from([...left, ...right]);
    }
    if (isCharValue(left) && isCharValue(right)) {
      return normalizeCharacterValue(left.value + right.value, concatenatedCharacterType([left.type, right.type]));
    }
    return sqlString(left) + sqlString(right);
  }
  if (operator === '+' || operator === '-' || operator === '*' || operator === '/' || operator === '%') {
    const result = checkedIntegerResult(arithmetic(operator, left, right, operandTypes), integerType);
    return typeof result === 'number' && operandTypes !== undefined && commonNumericType(operandTypes) === 'real'
      ? Math.fround(result)
      : result;
  }
  throw new Error(`Unsupported operator ${operator}`);
}

function coerceNumericComparison(
  left: TrinoValue,
  right: TrinoValue,
  types?: readonly [TrinoType, TrinoType],
): readonly [TrinoValue, TrinoValue] {
  if (left === null || right === null || types === undefined || !types.every(isNumericTrinoType)) return [left, right];
  const common = commonNumericType(types);
  if (common !== 'real' && common !== 'double') return [left, right];
  return [coerceComparisonValue(left, common), coerceComparisonValue(right, common)];
}

function checkedIntegerResult(value: TrinoValue, type: IntegerTrinoType | undefined): TrinoValue {
  return type !== undefined && typeof value === 'bigint' ? checkedInteger(value, type) : value;
}

function isFloatingNaN(value: TrinoValue): boolean {
  return typeof value === 'number' && Number.isNaN(value);
}

function isNumberNaN(value: TrinoValue): boolean {
  return isNumberValue(value) && 'special' in value && value.special === 'NaN';
}

function arithmetic(
  operator: '+' | '-' | '*' | '/' | '%',
  left: TrinoValue,
  right: TrinoValue,
  operandTypes?: readonly [TrinoType, TrinoType],
): TrinoValue {
  const temporalResult = temporalIntervalArithmetic(operator, left, right);
  if (temporalResult !== undefined) return temporalResult;
  const intervalResult = intervalArithmetic(operator, left, right);
  if (intervalResult !== undefined) return intervalResult;
  if (isNumberValue(left) || isNumberValue(right)) {
    return numberArithmetic(operator, asNumberValue(left), asNumberValue(right));
  }
  const numericType = operandTypes === undefined ? undefined : commonNumericType(operandTypes);
  if (numericType === 'double' || numericType === 'real') {
    const convert = (value: TrinoValue): number => numericType === 'real'
      ? Math.fround(valueAsNumber(value)) : valueAsNumber(value);
    const result = arithmeticDoubles(operator, convert(left), convert(right));
    return numericType === 'real' ? Math.fround(result) : result;
  }
  const hasDecimal = isDecimalValue(left) || isDecimalValue(right);
  if (hasDecimal && typeof left !== 'number' && typeof right !== 'number') {
    return decimalArithmetic(operator, asDecimal(left, operandTypes?.[0]), asDecimal(right, operandTypes?.[1]));
  }
  if (operator === '%' && typeof left === 'bigint' && typeof right === 'bigint') {
    if (right === 0n) throw new TrinoSqlError('DIVISION_BY_ZERO', 'Division by zero');
    return left % right;
  }
  if (operator === '/' && typeof left === 'bigint' && typeof right === 'bigint') {
    if (right === 0n) throw new TrinoSqlError('DIVISION_BY_ZERO', 'Division by zero');
    return left / right;
  }
  if ((typeof left !== 'number' && typeof left !== 'bigint') || (typeof right !== 'number' && typeof right !== 'bigint')) {
    if (hasDecimal) return arithmeticDoubles(operator, Number(valueAsNumber(left)), Number(valueAsNumber(right)));
    throw new Error(`Operator ${operator} requires numeric values`);
  }
  if (operator === '/' && typeof left === 'bigint' && typeof right === 'bigint') return left / right;
  if (typeof left === 'bigint' && typeof right === 'bigint') {
    if (operator === '+') return left + right;
    if (operator === '-') return left - right;
    if (operator === '*') return left * right;
    return left % right;
  }
  const a = Number(left);
  const b = Number(right);
  if (operator === '/') return a / b;
  if (operator === '%') return a % b;
  if (operator === '+') return a + b;
  if (operator === '-') return a - b;
  return a * b;
}

function arithmeticDoubles(operator: '+' | '-' | '*' | '/' | '%', left: number, right: number): number {
  if (operator === '+') return left + right;
  if (operator === '-') return left - right;
  if (operator === '*') return left * right;
  if (operator === '/') {
    return left / right;
  }
  return left % right;
}

function valueAsNumber(value: TrinoValue): number {
  if (isNumberValue(value)) return numberToDouble(value);
  return isDecimalValue(value) ? Number(decimalToString(value)) : Number(value);
}

function sqlString(value: TrinoValue | undefined): string {
  if (value === undefined) throw new Error('SQL value is missing');
  if (isJsonValue(value)) return jsonFormat(value);
  if (isArrayValue(value) || isMapValue(value) || isRowValue(value)) return complexValueToString(value);
  if (isNumberValue(value)) return numberToString(value);
  if (isTemporalValue(value)) return formatTemporalValue(value);
  if (isIntervalValue(value)) return intervalToString(value);
  if (isCharValue(value)) return trimCharPadding(value.value);
  return isDecimalValue(value) ? decimalToString(value) : String(value);
}

function roundDouble(value: number, decimals: number): number {
  if (!Number.isFinite(value)) return value;
  const factor = 10 ** decimals;
  if (factor === 0) return value < 0 ? -0 : 0;
  if (!Number.isFinite(factor)) return value;
  const rescaled = Math.abs(value) * factor;
  if (!Number.isFinite(rescaled)) return value;
  return Math.sign(value) * Math.round(rescaled) / factor;
}

function asDecimal(value: TrinoValue, type?: TrinoType): DecimalValue {
  if (isDecimalValue(value)) return value;
  if (typeof value === 'bigint') return decimalFromBigInt(value, type === undefined ? 19 : integerDecimalPrecision(type) ?? 19);
  throw new Error('Decimal arithmetic requires numeric values');
}

function asNumberValue(value: TrinoValue): NumberValue {
  if (isNumberValue(value)) return value;
  if (isDecimalValue(value)) return numberFromString(decimalToString(value));
  if (typeof value === 'bigint' || typeof value === 'number') return numberFromString(String(value));
  throw new Error('NUMBER arithmetic requires numeric values');
}

function and(left: TrinoValue, right: TrinoValue): TrinoValue {
  if (left !== null && !asBoolean(left)) return false;
  if (right !== null && !asBoolean(right)) return false;
  if (left === null || right === null) return null;
  return true;
}

function or(left: TrinoValue, right: TrinoValue): TrinoValue {
  if (left !== null && asBoolean(left)) return true;
  if (right !== null && asBoolean(right)) return true;
  if (left === null || right === null) return null;
  return false;
}

function asBoolean(value: TrinoValue): boolean {
  if (typeof value !== 'boolean') throw new Error('Boolean expression requires a boolean value');
  return value;
}

function evaluateUnary(operator: 'NOT' | '+' | '-', value: TrinoValue): TrinoValue {
  if (operator === 'NOT') return value === null ? null : !asBoolean(value);
  if (value === null) return null;
  if (isNumberValue(value)) return operator === '-' ? numberNegate(value) : value;
  if (isDecimalValue(value)) return operator === '-' ? decimalNegate(value) : value;
  if (isIntervalValue(value)) return operator === '-' ? { ...value, value: -value.value } : value;
  if (typeof value !== 'number' && typeof value !== 'bigint') throw new Error('Unary numeric operator requires a number');
  return operator === '-' ? -value : value;
}

function extractTemporalField(field: string, value: TrinoValue): number | bigint {
  field = field === 'dow' ? 'day_of_week'
    : field === 'doy' ? 'day_of_year'
      : field === 'week_of_year' ? 'week'
        : field === 'yow' ? 'year_of_week'
          : field;
  if (isIntervalValue(value)) return intervalFieldValue(value, field);
  if (!isTemporalValue(value)) throw new Error(`${field} requires a DATE, TIME, or TIMESTAMP value`);
  const parameters = temporalTypeParameters(value.type)!;
  const calendarField = [
    'year', 'month', 'day', 'day_of_month', 'day_of_week', 'day_of_year', 'quarter',
    'week', 'week_of_year', 'year_of_week', 'yow',
  ].includes(field);
  if (calendarField) {
    if (parameters.kind === 'time') throw new Error(`${field} requires a DATE or TIMESTAMP value`);
    return extractCalendarDateField(field, temporalLocalValue(value).slice(0, 10));
  }
  if (field === 'timezone_hour' || field === 'timezone_minute') {
    if (parameters.kind !== 'timestamp' || !parameters.withTimeZone) {
      throw new Error(`${field} requires a TIMESTAMP WITH TIME ZONE value`);
    }
    const offset = temporalTimeZoneOffset(value.timeZone ?? 'UTC', timestampEpochMillis(value));
    const match = /^([+-])(\d{2}):(\d{2})$/.exec(offset);
    if (match === null) throw new Error(`Invalid time zone offset '${offset}'`);
    const sign = match[1] === '-' ? -1 : 1;
    const offsetMinutes = sign * (Number(match[2]) * 60 + Number(match[3]));
    return field === 'timezone_hour' ? Math.trunc(offsetMinutes / 60) : offsetMinutes % 60;
  }
  if (parameters.kind === 'date') throw new Error(`${field} requires a TIME or TIMESTAMP value`);
  const match = parameters.kind === 'time'
    ? /^(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?/.exec(temporalLocalValue(value))
    : /^\d{4}-\d{2}-\d{2} (\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?/.exec(temporalLocalValue(value));
  if (match === null) throw new Error(`Invalid ${value.type} value`);
  if (field === 'hour') return Number(match[1]);
  if (field === 'minute') return Number(match[2]);
  if (field === 'millisecond') return Number((match[4] ?? '').slice(0, 3).padEnd(3, '0'));
  return Number(match[3]);
}

export function resolveInlineFunctionDefinition(
  name: string,
  definitions: readonly InlineFunctionDefinition[],
  argumentTypes: readonly TrinoType[],
): InlineFunctionDefinition {
  const arityMatches = definitions.filter((definition) => definition.parameters.length === argumentTypes.length);
  if (arityMatches.length === 0) {
    throw new Error(`Function ${name} has no overload accepting ${argumentTypes.length} argument${argumentTypes.length === 1 ? '' : 's'}`);
  }
  const matches = arityMatches.flatMap((definition) => {
    let score = 0;
    for (let index = 0; index < argumentTypes.length; index++) {
      const actual = argumentTypes[index] ?? 'unknown';
      const expected = definition.parameters[index]!.type;
      const compatibility = inlineArgumentCompatibility(actual, expected);
      if (compatibility === undefined) return [];
      score += compatibility;
    }
    return [{ definition, score }];
  });
  if (matches.length === 0) {
    throw new Error(`Function ${name} cannot be applied to argument types (${argumentTypes.join(', ')})`);
  }
  matches.sort((left, right) => right.score - left.score);
  if (matches.length > 1 && matches[0]!.score === matches[1]!.score) {
    throw new Error(`Function ${name} is ambiguous for argument types (${argumentTypes.join(', ')})`);
  }
  return matches[0]!.definition;
}

function inlineArgumentCompatibility(actual: TrinoType, expected: TrinoType): number | undefined {
  if (actual === expected) return 4;
  if (actual === 'unknown') return 0;
  if (isNumericTrinoType(actual) && isNumericTrinoType(expected)) return 2;
  if (isCharacterType(actual) && isCharacterType(expected)
    && commonCharacterType([actual, expected]) !== undefined) return 2;
  if (commonTemporalType([actual, expected]) === expected) return 2;
  if (commonIntervalType([actual, expected]) === expected) return 2;
  if (commonComplexType([actual, expected]) === expected) return 2;
  return undefined;
}

interface InlineFunctionVariable {
  readonly type: TrinoType;
  value: TrinoValue;
}

type InlineFunctionVariables = Map<string, InlineFunctionVariable>;
const inlineFunctionVariableTypes = Symbol('inlineFunctionVariableTypes');
type InlineFunctionRow = Row & { readonly [inlineFunctionVariableTypes]?: ReadonlyMap<string, TrinoType> };

type InlineFunctionFlow =
  | { readonly kind: 'return'; readonly value: TrinoValue }
  | { readonly kind: 'loopControl'; readonly control: 'iterate' | 'leave'; readonly label: string };

function evaluateInlineFunctionCall(
  expression: Extract<Expression, { readonly kind: 'call' }>,
  evaluateArgument: (argument: Expression) => TrinoValue,
  context: QueryEvaluationContext,
  runtimeRow?: Row,
): TrinoValue {
  const definitions = expression.inlineFunctions;
  if (definitions === undefined) throw new Error(`Inline function ${expression.name} is not resolved`);
  const values = expression.arguments.map(evaluateArgument);
  const definition = expression.resolvedInlineFunction ?? resolveInlineFunctionDefinition(
    expression.name,
    definitions,
    values.map((value, index) => {
      const argument = expression.arguments[index];
      const variableTypes = (runtimeRow as InlineFunctionRow | undefined)?.[inlineFunctionVariableTypes];
      if (argument?.kind === 'column') {
        const name = argument.parts.at(-1);
        const type = name === undefined ? undefined : variableTypes?.get(normalizeName(name));
        if (type !== undefined) return type;
      }
      if (runtimeRow !== undefined && variableTypes !== undefined && argument !== undefined) {
        const columns = [...variableTypes].map(([columnName, type]) => ({ name: columnName, type, nullable: true }));
        try {
          return expressionType(argument, columns);
        } catch {
          return inferType(value);
        }
      }
      return inferType(value);
    }),
  );
  if (definition.returnsNullOnNullInput && values.some((value) => value === null)) return null;

  const variables: InlineFunctionVariables = new Map();
  definition.parameters.forEach((parameter, index) => {
    const value = castValue(values[index] ?? null, parameter.type);
    if (parameter.name !== undefined) {
      variables.set(normalizeName(parameter.name), { type: parameter.type, value });
    }
  });
  const flow = executeInlineFunctionStatement(definition.body, variables, context);
  if (flow?.kind !== 'return') throw new Error(`Inline function ${definition.name} did not return a value`);
  return castValue(flow.value, definition.returnType);
}

function inlineFunctionRow(variables: InlineFunctionVariables): Row {
  const row: Record<string, TrinoValue> = Object.create(null) as Record<string, TrinoValue>;
  const types = new Map<string, TrinoType>();
  for (const [name, variable] of variables) {
    row[name] = variable.value;
    types.set(name, variable.type);
  }
  Object.defineProperty(row, inlineFunctionVariableTypes, { value: types });
  return row;
}

function inlineFunctionCondition(value: TrinoValue): boolean {
  if (value !== null && typeof value !== 'boolean') throw new Error('SQL function condition must be BOOLEAN');
  return value === true;
}

function executeInlineFunctionStatement(
  statement: InlineFunctionStatement,
  variables: InlineFunctionVariables,
  context: QueryEvaluationContext,
): InlineFunctionFlow | undefined {
  const evaluateExpression = (expression: Expression): TrinoValue => evaluate(expression, inlineFunctionRow(variables), context);
  switch (statement.kind) {
    case 'return':
      return { kind: 'return', value: evaluateExpression(statement.value) };
    case 'set': {
      const variable = variables.get(normalizeName(statement.name));
      if (variable === undefined) throw new Error(`Routine variable ${statement.name} cannot be resolved`);
      variable.value = castValue(evaluateExpression(statement.value), variable.type);
      return undefined;
    }
    case 'block': {
      const scopedVariables = new Map(variables);
      const declaredNames = new Set<string>();
      for (const declaration of statement.declarations) {
        const defaultValue = declaration.defaultValue === undefined
          ? null
          : castValue(evaluate(declaration.defaultValue, inlineFunctionRow(scopedVariables), context), declaration.type);
        for (const name of declaration.names) {
          const key = normalizeName(name);
          if (declaredNames.has(key)) throw new Error(`Routine variable ${name} is declared more than once`);
          declaredNames.add(key);
          scopedVariables.set(key, { type: declaration.type, value: defaultValue });
        }
      }
      return executeInlineFunctionStatements(statement.statements, scopedVariables, context);
    }
    case 'if':
      for (const branch of statement.branches) {
        if (inlineFunctionCondition(evaluateExpression(branch.condition))) {
          return executeInlineFunctionStatements(branch.statements, variables, context);
        }
      }
      return statement.elseStatements === undefined
        ? undefined
        : executeInlineFunctionStatements(statement.elseStatements, variables, context);
    case 'case': {
      const operand = statement.operand === undefined ? undefined : evaluateExpression(statement.operand);
      for (const branch of statement.branches) {
        const condition = evaluateExpression(branch.condition);
        const matched = operand === undefined
          ? inlineFunctionCondition(condition)
          : evaluateBinary('=', operand, condition) === true;
        if (matched) return executeInlineFunctionStatements(branch.statements, variables, context);
      }
      return statement.elseStatements === undefined
        ? undefined
        : executeInlineFunctionStatements(statement.elseStatements, variables, context);
    }
    case 'loop':
      return executeInlineFunctionLoop(statement.label, variables, context, statement.statements, () => true);
    case 'while':
      return executeInlineFunctionLoop(statement.label, variables, context, statement.statements, () =>
        inlineFunctionCondition(evaluateExpression(statement.condition)));
    case 'repeat':
      return executeInlineFunctionLoop(
        statement.label,
        variables,
        context,
        statement.statements,
        () => true,
        () => inlineFunctionCondition(evaluateExpression(statement.until)),
      );
    case 'iterate':
      return { kind: 'loopControl', control: 'iterate', label: statement.label };
    case 'leave':
      return { kind: 'loopControl', control: 'leave', label: statement.label };
  }
}

function executeInlineFunctionStatements(
  statements: readonly InlineFunctionStatement[],
  variables: InlineFunctionVariables,
  context: QueryEvaluationContext,
): InlineFunctionFlow | undefined {
  for (const statement of statements) {
    const flow = executeInlineFunctionStatement(statement, variables, context);
    if (flow !== undefined) return flow;
  }
  return undefined;
}

function executeInlineFunctionLoop(
  label: string | undefined,
  variables: InlineFunctionVariables,
  context: QueryEvaluationContext,
  statements: readonly InlineFunctionStatement[],
  shouldRun: () => boolean,
  shouldStopAfterBody?: () => boolean,
): InlineFunctionFlow | undefined {
  const loopLabel = label === undefined ? undefined : normalizeName(label);
  for (let iteration = 0; iteration < 1_000_000; iteration++) {
    if (shouldStopAfterBody === undefined && !shouldRun()) return undefined;
    const flow = executeInlineFunctionStatements(statements, variables, context);
    if (flow?.kind === 'return') return flow;
    if (flow?.kind === 'loopControl') {
      if (loopLabel === undefined || normalizeName(flow.label) !== loopLabel) return flow;
      if (flow.control === 'leave') return undefined;
      if (shouldStopAfterBody !== undefined && shouldStopAfterBody()) return undefined;
      continue;
    }
    if (shouldStopAfterBody !== undefined && shouldStopAfterBody()) return undefined;
  }
  if (shouldStopAfterBody === undefined && !shouldRun()) return undefined;
  if (shouldStopAfterBody !== undefined && shouldStopAfterBody()) return undefined;
  throw new Error('SQL function loop exceeded the maximum iteration count');
}

function evaluateCallExpression(
  name: string,
  arguments_: readonly Expression[],
  evaluateArgument: (argument: Expression) => TrinoValue,
  lambdaRuntime?: LambdaRuntime,
  context: QueryEvaluationContext = { queryStartTime: Date.now(), timeZone: 'UTC' },
  operandTypes?: readonly [TrinoType, TrinoType],
  inputType?: TrinoType,
  resultType?: TrinoType,
  argumentTypes?: readonly TrinoType[],
): TrinoValue {
  const normalizedName = name.toLowerCase();
  if (isColorFunction(normalizedName)) {
    const values = arguments_.map(evaluateArgument);
    return evaluateColorFunction(normalizedName, values, argumentTypes ?? values.map(inferType));
  }
  if (isBingFunction(normalizedName)) {
    const values = arguments_.map(evaluateArgument);
    return evaluateBingFunction(normalizedName, values, argumentTypes ?? values.map(inferType));
  }
  if (isSpatialFunction(normalizedName)) {
    const values = arguments_.map(evaluateArgument);
    return evaluateSpatialFunction(normalizedName, values, argumentTypes ?? values.map(inferType));
  }
  if (normalizedName === 'try') {
    const argument = arguments_[0];
    if (arguments_.length !== 1 || argument === undefined) throw new TrinoSqlError('SYNTAX_ERROR', 'TRY requires one argument');
    try {
      return evaluateArgument(argument);
    } catch (error) {
      if (isTryableError(error)) return null;
      throw error;
    }
  }
  if (normalizedName === 'json_scalar') {
    const value = evaluateArgument(arguments_[0]!);
    if (value === null) return null;
    if (isCharValue(value)) return jsonValueFromNode({ kind: 'string', value: value.value });
    return jsonValueFromSqlValue(value, inputType);
  }
  if (normalizedName === 'format' || normalizedName === 'format_number') {
    const values = arguments_.map(evaluateArgument);
    return normalizedName === 'format_number'
      ? formatNumber(values[0] ?? null)
      : formatSql(values, argumentTypes ?? values.map(inferType), context.language);
  }
  if (normalizedName === 'mod') {
    if (arguments_.length !== 2) throw new Error('mod requires two arguments');
    return evaluateBinary('%', evaluateArgument(arguments_[0]!), evaluateArgument(arguments_[1]!), undefined, operandTypes);
  }
  if (normalizedName === 'nullif') {
    if (arguments_.length !== 2) throw new Error('nullif requires two arguments');
    const left = evaluateArgument(arguments_[0]!);
    const right = evaluateArgument(arguments_[1]!);
    const [a, b] = coerceNumericComparison(left, right, operandTypes);
    return sqlValuesEqual(a, b) === true ? null : left;
  }
  if (normalizedName === 'truncate') {
    if (arguments_.length < 1 || arguments_.length > 2) throw new Error('truncate requires one or two arguments');
    const value = evaluateArgument(arguments_[0]!);
    const scale = arguments_.length === 2 ? evaluateArgument(arguments_[1]!) : undefined;
    if (value === null || scale === null) return null;
    return truncateNumeric(value, scale === undefined ? undefined : Number(scale), inputType);
  }
  if (normalizedName === 'if') {
    if (arguments_.length !== 2 && arguments_.length !== 3) {
      throw new Error('if requires two or three arguments');
    }
    const condition = evaluateArgument(arguments_[0]!);
    if (condition !== null && typeof condition !== 'boolean') throw new Error('if condition must be BOOLEAN');
    const result = condition === true ? arguments_[1] : arguments_[2];
    return result === undefined ? null : evaluateArgument(result);
  }
  if (normalizedName === 'coalesce') {
    if (arguments_.length === 0) throw new Error('coalesce requires at least one argument');
    for (const argument of arguments_) {
      const value = evaluateArgument(argument);
      if (value !== null) return value;
    }
    return null;
  }
  if (['transform', 'filter', 'any_match', 'all_match', 'none_match', 'reduce'].includes(normalizedName)
    || normalizedName === 'zip_with'
    || normalizedName === 'array_first' && arguments_.length === 2
      && arguments_[1]?.kind === 'call' && arguments_[1].lambdaParameters !== undefined
    || normalizedName === 'array_sort' && arguments_.length === 2
      && arguments_[1]?.kind === 'call' && arguments_[1].lambdaParameters !== undefined) {
    if (lambdaRuntime === undefined) throw new Error(`${name} requires a lambda evaluation context`);
    return evaluateHigherOrderArrayFunction(name, arguments_, evaluateArgument, lambdaRuntime);
  }
  if (['map_filter', 'transform_keys', 'transform_values', 'map_zip_with'].includes(normalizedName)) {
    if (lambdaRuntime === undefined) throw new Error(`${name} requires a lambda evaluation context`);
    return evaluateHigherOrderMapFunction(name, arguments_, evaluateArgument, lambdaRuntime);
  }
  if (normalizedName === 'regexp_replace'
    && arguments_[2]?.kind === 'call'
    && arguments_[2].lambdaParameters !== undefined) {
    if (lambdaRuntime === undefined) throw new Error(`${name} requires a lambda evaluation context`);
    if (arguments_.length !== 3) throw new Error(`${name} requires 2 or 3 arguments`);
    const source = evaluateArgument(arguments_[0]!);
    const pattern = evaluateArgument(arguments_[1]!);
    if (source === null || pattern === null) return null;
    const lambda = requireLambdaFunction(name, arguments_[2], 1);
    return regexpReplace(
      stringFunctionArgument(name, [source], 0),
      stringFunctionArgument(name, [pattern], 0),
      (groups) => {
        const groupArray = coerceNestedValue(groups, arrayType('varchar'));
        const replacement = lambdaRuntime.invoke(lambda, [groupArray]);
        if (replacement === null) throw new Error('regexp_replace lambda must return a non-null VARCHAR value');
        return stringFunctionArgument(name, [replacement], 0);
      },
    );
  }
  if ([
    'bit_count', 'bitwise_and', 'bitwise_not', 'bitwise_or', 'bitwise_xor',
    'bitwise_left_shift', 'bitwise_right_shift', 'bitwise_right_shift_arithmetic',
  ].includes(normalizedName)) {
    return evaluateBitwiseFunction(
      name,
      arguments_.map(evaluateArgument),
      arguments_[0] === undefined ? 'bigint' : bitwiseShiftInputTypes.get(arguments_[0]) ?? 'bigint',
    );
  }
  if (isBinaryFunction(normalizedName)) {
    return evaluateBinaryFunction(normalizedName, arguments_.map(evaluateArgument));
  }
  if (isUrlFunction(normalizedName)) {
    return evaluateUrlFunction(normalizedName, arguments_.map(evaluateArgument));
  }
  if (isTextFunction(normalizedName)) {
    return evaluateTextFunction(normalizedName, arguments_.map(evaluateArgument), argumentTypes);
  }
  const argumentsValues = arguments_.map(evaluateArgument);
  const values = normalizedName === 'greatest' || normalizedName === 'least'
    ? argumentsValues.map((value) => coerceComparisonValue(value, resultType))
    : argumentsValues;
  const result = evaluateCall(name, values, context, inputType);
  return normalizedName === 'round' && inputType === 'real' && typeof result === 'number' ? Math.fround(result) : result;
}

function evaluateHigherOrderArrayFunction(
  name: string,
  arguments_: readonly Expression[],
  evaluateArgument: (argument: Expression) => TrinoValue,
  lambdaRuntime: LambdaRuntime,
): TrinoValue {
  const normalizedName = name.toLowerCase();
  if (normalizedName === 'array_first') {
    if (arguments_.length !== 2) throw new Error(`${name} requires 2 arguments`);
    const inputValue = evaluateArgument(arguments_[0]!);
    if (inputValue === null) return null;
    if (!isArrayValue(inputValue)) throw new Error('array_first requires an ARRAY value');
    const lambda = requireLambdaFunction(name, arguments_[1]!, 1);
    for (const value of inputValue.values) {
      const selected = lambdaRuntime.invoke(lambda, [value ?? null]);
      if (selected !== null && typeof selected !== 'boolean') throw new Error('array_first lambda must return BOOLEAN');
      if (selected === true) return value ?? null;
    }
    return null;
  }
  if (normalizedName === 'zip_with') {
    if (arguments_.length !== 3) throw new Error(`${name} requires 3 arguments`);
    const leftValue = evaluateArgument(arguments_[0]!);
    const rightValue = evaluateArgument(arguments_[1]!);
    if (leftValue === null || rightValue === null) return null;
    if (!isArrayValue(leftValue) || !isArrayValue(rightValue)) throw new Error('zip_with requires ARRAY values');
    const leftType = parseComplexType(leftValue.type);
    const rightType = parseComplexType(rightValue.type);
    if (leftType?.kind !== 'array' || rightType?.kind !== 'array') throw new Error('zip_with requires ARRAY values');
    const lambda = requireLambdaFunction(name, arguments_[2]!, 2);
    const resultType = lambda.lambdaReturnType
      ?? lambdaRuntime.resultType(lambda, [leftType.elementType, rightType.elementType]);
    const length = Math.max(leftValue.values.length, rightValue.values.length);
    const values = Array.from({ length }, (_value, index) => lambdaRuntime.invoke(lambda, [
      leftValue.values[index] ?? null,
      rightValue.values[index] ?? null,
    ]));
    return coerceNestedValue(values, arrayType(resultType));
  }
  if (normalizedName === 'reduce') {
    if (arguments_.length !== 4) throw new Error(`${name} requires 4 arguments`);
    const inputValue = evaluateArgument(arguments_[0]!);
    const initialState = evaluateArgument(arguments_[1]!);
    if (inputValue === null) return null;
    if (!isArrayValue(inputValue)) throw new Error('reduce requires an ARRAY value');
    const inputFunction = requireLambdaFunction(name, arguments_[2]!, 2);
    const outputFunction = requireLambdaFunction(name, arguments_[3]!, 1);
    const descriptor = parseComplexType(inputValue.type);
    if (descriptor?.kind !== 'array') throw new Error('reduce requires an ARRAY value');
    const stateType = inputFunction.lambdaParameterTypes?.[0] ?? inferType(initialState);
    let state = coerceNestedValue(initialState, stateType);
    for (const value of inputValue.values) {
      state = coerceNestedValue(lambdaRuntime.invoke(inputFunction, [state, value ?? null]), stateType);
    }
    return lambdaRuntime.invoke(outputFunction, [state]);
  }

  if (arguments_.length !== 2) throw new Error(`${name} requires 2 arguments`);
  const inputValue = evaluateArgument(arguments_[0]!);
  if (inputValue === null) return null;
  if (!isArrayValue(inputValue)) throw new Error(`${name} requires an ARRAY value`);
  const descriptor = parseComplexType(inputValue.type);
  if (descriptor?.kind !== 'array') throw new Error(`${name} requires an ARRAY value`);

  if (normalizedName === 'array_sort') {
    const comparator = requireLambdaFunction(name, arguments_[1]!, 2);
    const values = [...inputValue.values].sort((left, right) => {
      const result = lambdaRuntime.invoke(comparator, [left ?? null, right ?? null]);
      if (result !== -1 && result !== 0 && result !== 1
        && result !== -1n && result !== 0n && result !== 1n) {
        throw new TrinoSqlError('INVALID_FUNCTION_ARGUMENT', 'array_sort comparator must return -1, 0, or 1');
      }
      return Number(result);
    });
    return coerceNestedValue(values, inputValue.type);
  }

  const lambda = requireLambdaFunction(name, arguments_[1]!, 1);
  if (normalizedName === 'transform') {
    const resultType = lambda.lambdaReturnType
      ?? lambdaRuntime.resultType(lambda, [descriptor.elementType]);
    const values = inputValue.values.map((value) => lambdaRuntime.invoke(lambda, [value ?? null]));
    return coerceNestedValue(values, arrayType(resultType));
  }
  if (normalizedName === 'filter') {
    const values = inputValue.values.filter((value) => {
      const selected = lambdaRuntime.invoke(lambda, [value ?? null]);
      if (selected !== null && typeof selected !== 'boolean') throw new Error('filter lambda must return BOOLEAN');
      return selected === true;
    });
    return coerceNestedValue(values, inputValue.type);
  }

  let sawNull = false;
  for (const value of inputValue.values) {
    const matched = lambdaRuntime.invoke(lambda, [value ?? null]);
    if (matched !== null && typeof matched !== 'boolean') throw new Error(`${name} lambda must return BOOLEAN`);
    if (matched === null) {
      sawNull = true;
      continue;
    }
    if (normalizedName === 'any_match' && matched) return true;
    if (normalizedName === 'all_match' && !matched) return false;
    if (normalizedName === 'none_match' && matched) return false;
  }
  if (sawNull) return null;
  return normalizedName === 'all_match' || normalizedName === 'none_match';
}

function evaluateHigherOrderMapFunction(
  name: string,
  arguments_: readonly Expression[],
  evaluateArgument: (argument: Expression) => TrinoValue,
  lambdaRuntime: LambdaRuntime,
): TrinoValue {
  const normalizedName = name.toLowerCase();
  const expectedArity = normalizedName === 'map_zip_with' ? 3 : 2;
  if (arguments_.length !== expectedArity) throw new Error(`${name} requires ${expectedArity} arguments`);
  const mapValues = arguments_.slice(0, -1).map(evaluateArgument);
  if (mapValues.some((value) => value === null)) return null;
  const maps = mapValues.map((value) => {
    if (!isMapValue(value)) throw new Error(`${name} requires a MAP value`);
    return value;
  });
  const descriptors = maps.map((value) => parseComplexType(value.type));
  if (descriptors.some((descriptor) => descriptor?.kind !== 'map')) throw new Error(`${name} requires a MAP value`);
  const lambda = requireLambdaFunction(name, arguments_[arguments_.length - 1]!, expectedArity === 3 ? 3 : 2);

  if (normalizedName === 'map_zip_with') {
    const left = maps[0]!;
    const right = maps[1]!;
    const leftDescriptor = descriptors[0]!;
    const rightDescriptor = descriptors[1]!;
    if (leftDescriptor.kind !== 'map' || rightDescriptor.kind !== 'map') {
      throw new Error('map_zip_with requires MAP values');
    }
    const keyType = commonResultType([leftDescriptor.keyType, rightDescriptor.keyType]);
    const coercedLeft = coerceNestedValue(left, mapType(keyType, leftDescriptor.valueType));
    const coercedRight = coerceNestedValue(right, mapType(keyType, rightDescriptor.valueType));
    if (!isMapValue(coercedLeft) || !isMapValue(coercedRight)) throw new Error('map_zip_with requires MAP values');
    const rightEntries = new Map(coercedRight.entries.filter(([key]) => !containsVariantNaN(key)).map(([key, value]) => [trinoValueKey(key), value]));
    const leftKeys = new Set(coercedLeft.entries.filter(([key]) => !containsVariantNaN(key)).map(([key]) => trinoValueKey(key)));
    const entries: (readonly [TrinoValue, TrinoValue])[] = [];
    for (const [key, value] of coercedLeft.entries) {
      entries.push([key, lambdaRuntime.invoke(lambda, [key, value, containsVariantNaN(key) ? null : rightEntries.get(trinoValueKey(key)) ?? null])]);
    }
    for (const [key, value] of coercedRight.entries) {
      if (containsVariantNaN(key) || !leftKeys.has(trinoValueKey(key))) {
        entries.push([key, lambdaRuntime.invoke(lambda, [key, null, value])]);
      }
    }
    const resultType = lambda.lambdaReturnType
      ?? lambdaRuntime.resultType(lambda, [keyType, leftDescriptor.valueType, rightDescriptor.valueType]);
    return coerceNestedValue(entries, mapType(keyType, resultType));
  }

  const map = maps[0]!;
  const descriptor = descriptors[0]!;
  if (descriptor.kind !== 'map') throw new Error(`${name} requires a MAP value`);
  const lambdaResultType = lambda.lambdaReturnType
    ?? lambdaRuntime.resultType(lambda, [descriptor.keyType, descriptor.valueType]);
  if (normalizedName === 'map_filter') {
    const entries = map.entries.filter(([key, value]) => {
      const selected = lambdaRuntime.invoke(lambda, [key, value]);
      if (selected !== null && typeof selected !== 'boolean') throw new Error('map_filter lambda must return BOOLEAN');
      return selected === true;
    });
    return coerceNestedValue(entries, map.type);
  }
  if (normalizedName === 'transform_keys') {
    return coerceNestedValue(
      map.entries.map(([key, value]) => [lambdaRuntime.invoke(lambda, [key, value]), value]),
      mapType(lambdaResultType, descriptor.valueType),
    );
  }
  return coerceNestedValue(
    map.entries.map(([key, value]) => [key, lambdaRuntime.invoke(lambda, [key, value])]),
    mapType(descriptor.keyType, lambdaResultType),
  );
}

function uniqueArrayValues(values: readonly TrinoValue[]): TrinoValue[] {
  const seen = new Set<string>();
  const unique: TrinoValue[] = [];
  for (const value of values) {
    if (containsVariantNaN(value)) {
      unique.push(value);
      continue;
    }
    const key = trinoValueKey(value);
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(value);
  }
  return unique;
}

function coerceArrayForFunction(value: TrinoValue, elementType: TrinoType, name: string): ArrayValue {
  if (!isArrayValue(value)) throw new Error(`${name} requires an ARRAY value`);
  const coerced = coerceNestedValue(value.values, arrayType(elementType));
  if (!isArrayValue(coerced)) throw new Error(`${name} requires an ARRAY value`);
  return coerced;
}

function arrayDoubleElement(value: TrinoValue | undefined, name: string): number {
  if (value === null || value === undefined) return 0;
  if (typeof value !== 'number') throw new Error(`${name} requires ARRAY(DOUBLE) arguments`);
  return value;
}

function arrayValueContainsNestedNull(value: TrinoValue): boolean {
  if (isArrayValue(value)) return value.values.some((item) => item === null || arrayValueContainsNestedNull(item));
  if (isRowValue(value)) return value.values.some((item) => item === null || arrayValueContainsNestedNull(item));
  if (isMapValue(value)) return value.entries.some(([key, item]) => key === null || item === null
    || arrayValueContainsNestedNull(key) || arrayValueContainsNestedNull(item));
  return false;
}

function requireDeterminateArrayElementEquality(left: TrinoValue, right: TrinoValue, name: string): boolean {
  if (arrayValueContainsNestedNull(left) || arrayValueContainsNestedNull(right)) {
    throw new Error(`${name} does not support array elements that contain null`);
  }
  return valuesEqual(left, right);
}

function requireLambdaFunction(name: string, expression: Expression, parameterCount: number): LambdaFunctionExpression {
  return requireLambdaExpression(name, expression, parameterCount);
}

function createLambdaRuntime(row: Row, context: QueryEvaluationContext): LambdaRuntime {
  return {
    invoke: (lambda, values) => {
      const body = lambda.arguments[0];
      if (body === undefined) throw new Error('Lambda body is missing');
      const scopedRow: Record<string, TrinoValue> = { ...row };
      lambda.lambdaParameters.forEach((parameter, index) => {
        scopedRow[parameter] = values[index] ?? null;
      });
      return evaluate(body, scopedRow, context);
    },
    resultType: (lambda, parameterTypes) => {
      const body = lambda.arguments[0];
      if (body === undefined) throw new Error('Lambda body is missing');
      const parameters = lambda.lambdaParameters.map((parameter, index) => ({
        name: parameter,
        type: parameterTypes[index] ?? 'unknown',
        nullable: true,
      }));
      const capturedColumns = Object.entries(row).map(([name, value]) => ({ name, type: inferType(value), nullable: true }));
      return expressionType(body, [...parameters, ...capturedColumns]);
    },
  };
}

function evaluateSequence(name: string, args: readonly TrinoValue[]): TrinoValue {
  if (args.length !== 2 && args.length !== 3) throw new Error(`${name} requires 2 or 3 arguments`);
  if (args[0] === null || args[1] === null || args.length === 3 && args[2] === null) return null;
  const startValue = args[0]!;
  const stopValue = args[1]!;
  if ((typeof startValue === 'bigint' || typeof startValue === 'number')
    && (typeof stopValue === 'bigint' || typeof stopValue === 'number')) {
    const start = bigintFunctionArgument(name, args, 0);
    const stop = bigintFunctionArgument(name, args, 1);
    const step = args.length === 3 ? bigintFunctionArgument(name, args, 2) : stop >= start ? 1n : -1n;
    if (step === 0n) throw new TrinoSqlError('INVALID_FUNCTION_ARGUMENT', 'sequence step must not be zero');
    if (step > 0n ? stop < start : stop > start) {
      throw new TrinoSqlError('INVALID_FUNCTION_ARGUMENT', 'sequence stop must be greater than or equal to start for a positive step and less than or equal to start for a negative step');
    }
    const values: bigint[] = [];
    for (let value = start; step > 0n ? value <= stop : value >= stop; value += step) {
      if (values.length >= 10_000) throw new TrinoSqlError('INVALID_FUNCTION_ARGUMENT', 'sequence result must not have more than 10000 entries');
      values.push(value);
    }
    return coerceNestedValue(values, arrayType('bigint'));
  }

  if (!isTemporalValue(startValue) || !isTemporalValue(stopValue)) {
    throw new Error('sequence requires integer or temporal start and stop values');
  }
  const resultType = commonTemporalType([startValue.type, stopValue.type]);
  const resultParameters = resultType === undefined ? undefined : temporalTypeParameters(resultType);
  if (resultType === undefined || resultParameters === undefined || resultParameters.kind === 'time') {
    throw new Error('sequence start and stop values must have compatible DATE or TIMESTAMP types');
  }
  let step: TrinoValue;
  if (args.length === 2) {
    if (resultParameters.kind !== 'date') throw new Error('sequence with two arguments requires DATE values');
    const order = compareValues(startValue, stopValue);
    step = {
      kind: 'interval',
      type: derivedIntervalType('day', 'day'),
      value: order <= 0 ? 86_400_000_000_000_000n : -86_400_000_000_000_000n,
    };
  } else {
    step = args[2]!;
    if (!isIntervalValue(step)) throw new Error('sequence requires an INTERVAL step for DATE or TIMESTAMP values');
  }
  if (!isIntervalValue(step)) throw new Error('sequence requires an INTERVAL step for DATE or TIMESTAMP values');
  const stepParameters = intervalTypeParameters(step.type);
  if (stepParameters === undefined) throw new Error('sequence requires a valid INTERVAL step');
  if (resultParameters.kind === 'date' && stepParameters.family === 'dayTime'
    && step.value % 86_400_000_000_000_000n !== 0n) {
    throw new TrinoSqlError('INVALID_FUNCTION_ARGUMENT', 'sequence step must be a whole number of days for DATE values');
  }
  if (step.value === 0n) throw new TrinoSqlError('INVALID_FUNCTION_ARGUMENT', 'sequence step must not be zero');

  let outputType = resultType;
  if (resultParameters.kind === 'timestamp') {
    outputType = temporalType(
      'timestamp',
      Math.max(resultParameters.precision, stepParameters.fractionalSecondPrecision, 3),
      resultParameters.withTimeZone,
    );
  }
  const start = coerceNestedValue(startValue, outputType);
  const stop = coerceNestedValue(stopValue, outputType);
  if (!isTemporalValue(start) || !isTemporalValue(stop)) throw new Error('sequence requires temporal values');
  const direction = step.value > 0n ? 1 : -1;
  const endpointOrder = compareValues(start, stop);
  if (direction > 0 && endpointOrder > 0 || direction < 0 && endpointOrder < 0) {
    throw new TrinoSqlError('INVALID_FUNCTION_ARGUMENT', 'sequence step direction does not reach the stop value');
  }

  const values: TrinoValue[] = [];
  for (let index = 0n; ; index++) {
    let value: TrinoValue = start;
    if (index !== 0n) {
      const scaledStep = { ...step, value: step.value * index };
      try {
        const nextValue = temporalIntervalArithmetic('+', start, scaledStep);
        if (nextValue === undefined || !isTemporalValue(nextValue)) {
          throw new Error('sequence could not apply its interval step');
        }
        value = coerceNestedValue(nextValue, outputType);
      } catch (error) {
        if (error instanceof Error && error.message.includes('outside the supported calendar range')) break;
        throw error;
      }
    }
    const order = compareValues(value, stop);
    if (direction > 0 && order > 0 || direction < 0 && order < 0) break;
    if (values.length >= 10_000) throw new TrinoSqlError('INVALID_FUNCTION_ARGUMENT', 'sequence result must not have more than 10000 entries');
    values.push(value);
  }
  return coerceNestedValue(values, arrayType(outputType));
}

function evaluateCall(
  name: string,
  args: readonly TrinoValue[],
  context: QueryEvaluationContext = { queryStartTime: Date.now(), timeZone: 'UTC' },
  inputType?: TrinoType,
): TrinoValue {
  switch (name.toLowerCase()) {
    case 'current_catalog':
      requireArity(name, args, 0);
      return context.catalog ?? null;
    case 'current_path':
      requireArity(name, args, 0);
      return context.path ?? null;
    case 'current_schema':
      requireArity(name, args, 0);
      return context.schema ?? null;
    case 'current_user':
      requireArity(name, args, 0);
      return context.user ?? null;
    case 'current_groups':
      requireArity(name, args, 0);
      return coerceNestedValue(context.groups ?? [], arrayType('varchar'));
    case 'current_role':
      requireArity(name, args, 0);
      return context.currentRole ?? 'NONE';
    case 'current_date': {
      requireArity(name, args, 0);
      return temporalValue(temporalLocalValue(queryTimestamp(context, 12)).slice(0, 10), 'date');
    }
    case 'current_time':
    case 'localtime': {
      requireArityBetween(name, args, 0, 1);
      const precision = temporalPrecisionValue(name, args, 3);
      const timestamp = queryTimestamp(context, 12);
      const clock = temporalLocalValue(timestamp).slice(11);
      if (name.toLowerCase() === 'localtime') {
        return temporalValue(clock, temporalType('time', precision));
      }
      const offset = temporalTimeZoneOffset(context.timeZone, context.queryStartTime);
      return temporalValue(`${clock}${offset}`, temporalType('time', precision, true));
    }
    case 'current_timestamp':
    case 'localtimestamp': {
      requireArityBetween(name, args, 0, 1);
      const precision = temporalPrecisionValue(name, args, 3);
      const timestamp = queryTimestamp(context, 12);
      if (name.toLowerCase() === 'localtimestamp') {
        return temporalValue(temporalLocalValue(timestamp), temporalType('timestamp', precision));
      }
      return queryTimestamp(context, precision);
    }
    case 'now':
      requireArity(name, args, 0);
      return queryTimestamp(context, 3);
    case 'current_timezone':
      requireArity(name, args, 0);
      return temporalTimeZone(queryTimestamp(context, 3));
    case 'date':
      requireArity(name, args, 1);
      return args[0] === null ? null : castValue(args[0]!, 'date');
    case 'date_add': {
      requireArity(name, args, 3);
      if (args[0] === null || args[1] === null || args[2] === null) return null;
      if (args[0] === undefined || args[1] === undefined || args[2] === undefined) {
        throw new Error('date_add requires three arguments');
      }
      return dateAdd(
        stringFunctionArgument(name, args, 0),
        bigintFunctionArgument(name, args, 1),
        args[2],
      );
    }
    case 'date_trunc': {
      requireArity(name, args, 2);
      if (args[0] === null || args[1] === null) return null;
      if (args[0] === undefined || args[1] === undefined) throw new Error('date_trunc requires two arguments');
      return dateTrunc(stringFunctionArgument(name, args, 0), args[1]);
    }
    case 'date_diff': {
      requireArity(name, args, 3);
      if (args[0] === null || args[1] === null || args[2] === null) return null;
      if (args[0] === undefined || args[1] === undefined || args[2] === undefined) {
        throw new Error('date_diff requires three arguments');
      }
      return dateDiff(stringFunctionArgument(name, args, 0), args[1], args[2]);
    }
    case 'last_day_of_month': {
      requireArity(name, args, 1);
      if (args[0] === undefined) throw new Error('last_day_of_month requires one argument');
      return args[0] === null ? null : lastDayOfMonth(args[0]);
    }
    case 'from_iso8601_date':
      requireArity(name, args, 1);
      return args[0] === null ? null : fromIso8601Date(stringFunctionArgument(name, args, 0));
    case 'from_iso8601_timestamp':
    case 'from_iso8601_timestamp_nanos':
      requireArity(name, args, 1);
      return args[0] === null ? null : fromIso8601Timestamp(
        stringFunctionArgument(name, args, 0),
        context.timeZone,
        name.toLowerCase() === 'from_iso8601_timestamp_nanos' ? 9 : 3,
        name.toLowerCase() === 'from_iso8601_timestamp_nanos',
      );
    case 'from_unixtime': {
      requireArityBetween(name, args, 1, 3);
      if (args.some((argument) => argument === null)) return null;
      if (args[0] === undefined) throw new Error('from_unixtime requires a numeric argument');
      const timeZone = args.length === 1
        ? context.timeZone
        : args.length === 2
          ? temporalZoneArgument(name, args, 1, false)
          : timeZoneFromOffsetMinutes(
            bigintFunctionArgument(name, args, 1) * 60n + bigintFunctionArgument(name, args, 2),
          );
      return fromUnixTime(args[0], timeZone);
    }
    case 'from_unixtime_nanos':
      requireArity(name, args, 1);
      return args[0] === null ? null : fromUnixTimeNanos(args[0]!, context.timeZone);
    case 'to_unixtime':
      requireArity(name, args, 1);
      return args[0] === null ? null : toUnixTime(args[0]!);
    case 'normal_cdf':
    case 'inverse_normal_cdf':
    case 'beta_cdf':
    case 'inverse_beta_cdf':
    case 't_cdf':
    case 't_pdf': {
      const normalizedName = name.toLowerCase();
      requireArity(name, args, normalizedName.startsWith('t_') ? 2 : 3);
      return args.some((value) => value === null) ? null : statisticalFunction(normalizedName, args.map(valueAsNumber));
    }
    case 'wilson_interval_lower':
    case 'wilson_interval_upper':
      requireArity(name, args, 3);
      if (args.some((value) => value === null)) return null;
      return wilsonInterval(bigintFunctionArgument(name, args, 0), bigintFunctionArgument(name, args, 1),
        valueAsNumber(args[2]!), name.toLowerCase() === 'wilson_interval_upper');
    case 'parse_duration':
      requireArity(name, args, 1);
      return args[0] === null ? null : parseDuration(stringFunctionArgument(name, args, 0));
    case 'parse_data_size':
    case 'parse_presto_data_size':
      requireArity(name, args, 1);
      return args[0] === null ? null : parseDataSize(stringFunctionArgument(name, args, 0));
    case 'human_readable_seconds':
      requireArity(name, args, 1);
      return args[0] === null ? null : humanReadableSeconds(args[0]!);
    case 'date_format':
      requireArity(name, args, 2);
      if (args[0] === null || args[1] === null) return null;
      return dateFormat(args[0]!, stringFunctionArgument(name, args, 1));
    case 'date_parse':
      requireArity(name, args, 2);
      if (args[0] === null || args[1] === null) return null;
      return dateParse(stringFunctionArgument(name, args, 0), stringFunctionArgument(name, args, 1));
    case 'format_datetime':
      requireArity(name, args, 2);
      if (args[0] === null || args[1] === null) return null;
      return formatDateTime(args[0]!, stringFunctionArgument(name, args, 1));
    case 'parse_datetime':
      requireArity(name, args, 2);
      if (args[0] === null || args[1] === null) return null;
      return parseDateTime(
        stringFunctionArgument(name, args, 0),
        stringFunctionArgument(name, args, 1),
        context.timeZone,
        new Date(context.queryStartTime).getUTCFullYear() - 30,
      );
    case 'to_iso8601':
      requireArity(name, args, 1);
      return args[0] === null ? null : toIso8601(args[0]!);
    case '__at_time_zone__': {
      requireArity(name, args, 2);
      if (args[0] === null || args[1] === null) return null;
      if (!isTemporalValue(args[0])) throw new Error('AT TIME ZONE requires a TIMESTAMP value');
      const zone = temporalZoneArgument(name, args, 1, true);
      const parameters = temporalTypeParameters(args[0].type)!;
      if (parameters.kind === 'timestamp') {
        return parameters.withTimeZone
          ? temporalAtTimeZone(args[0], zone)
          : temporalWithTimeZone(args[0], zone);
      }
      if (parameters.kind === 'time' && parameters.withTimeZone) return temporalAtTimeZone(args[0], zone);
      throw new Error('AT TIME ZONE requires a TIMESTAMP or TIME WITH TIME ZONE value');
    }
    case '__at_local__': {
      requireArity(name, args, 1);
      return evaluateCall('__at_time_zone__', [args[0] ?? null, context.timeZone], context);
    }
    case '__overlaps__': {
      requireArity(name, args, 2);
      const leftValue = args[0];
      const rightValue = args[1];
      if (leftValue === undefined || rightValue === undefined || leftValue === null || rightValue === null) return null;
      const left = overlapPeriod(leftValue);
      const right = overlapPeriod(rightValue);
      if (left === undefined || right === undefined) return null;
      if (left.start === null && right.start === null) return true;
      if (left.start !== null && right.start !== null && compareValues(left.start, right.start) === 0) return true;
      const latestStart = left.start === null
        ? right.start
        : right.start === null
          ? left.start
          : compareValues(left.start, right.start) >= 0 ? left.start : right.start;
      const earliestEnd = left.end === null
        ? right.end
        : right.end === null
          ? left.end
          : compareValues(left.end, right.end) <= 0 ? left.end : right.end;
      if (latestStart === null || earliestEnd === null) return true;
      return compareValues(latestStart, earliestEnd) < 0;
    }
    case 'at_timezone': {
      requireArity(name, args, 2);
      if (args[0] === null || args[1] === null) return null;
      if (!isTemporalValue(args[0])) throw new Error('at_timezone requires a value with time zone');
      return temporalAtTimeZone(args[0], temporalZoneArgument(name, args, 1, false));
    }
    case 'with_timezone': {
      requireArity(name, args, 2);
      if (args[0] === null || args[1] === null) return null;
      if (!isTemporalValue(args[0])) throw new Error('with_timezone requires a TIMESTAMP without time zone');
      return temporalWithTimeZone(args[0], temporalZoneArgument(name, args, 1, false));
    }
    case 'timezone':
      requireArity(name, args, 1);
      if (args[0] === null) return null;
      if (!isTemporalValue(args[0])) throw new Error('timezone requires a value with time zone');
      return temporalTimeZone(args[0]);
    case 'json_parse': {
      requireArity(name, args, 1);
      if (args[0] === null) return null;
      const text = stringFunctionArgument(name, args, 0);
      try {
        return parseJsonText(text);
      } catch {
        throw new TrinoSqlError('INVALID_FUNCTION_ARGUMENT', `Cannot convert value to JSON: '${text}'`);
      }
    }
    case 'json_format':
      requireArity(name, args, 1);
      if (args[0] === null) return null;
      if (!isJsonValue(args[0])) throw new Error('json_format requires a JSON value');
      return jsonFormat(args[0]);
    case 'is_json_scalar': {
      requireArity(name, args, 1);
      const value = args[0];
      if (value === null) return null;
      let json = value;
      if (typeof value === 'string' || isCharValue(value)) {
        const text = typeof value === 'string' ? value : trimCharPadding(value.value);
        try {
          json = parseJsonText(text);
        } catch {
          throw new TrinoSqlError('INVALID_FUNCTION_ARGUMENT', `Invalid JSON value: ${text}`);
        }
      }
      if (!isJsonValue(json)) throw new Error('is_json_scalar requires JSON or VARCHAR');
      return json.value.kind !== 'array' && json.value.kind !== 'object';
    }
    case 'json_extract':
    case 'json_extract_scalar': {
      requireArity(name, args, 2);
      if (args[0] === null || args[1] === null) return null;
      if (typeof args[1] !== 'string' && !isCharValue(args[1])) throw new Error(`${name} requires a VARCHAR JSON path`);
      const input = jsonFunctionInput(name, args[0]!);
      const result = jsonPathValue(input?.value ?? { kind: 'null' }, stringFunctionArgument(name, args, 1));
      if (input === null) return null;
      if (result === undefined) return null;
      return name.toLowerCase() === 'json_extract'
        ? jsonValueFromNode(result)
        : jsonNodeScalarText(result);
    }
    case 'json_array_length': {
      requireArity(name, args, 1);
      if (args[0] === null) return null;
      const input = jsonFunctionInput(name, args[0]!);
      return input?.value.kind === 'array' ? input.value.values.length : null;
    }
    case 'json_array_get': {
      requireArity(name, args, 2);
      if (args[0] === null || args[1] === null) return null;
      const input = jsonFunctionInput(name, args[0]!);
      if (input?.value.kind !== 'array') return null;
      const index = integerFunctionArgument(name, args, 1);
      const resolved = index < 0 ? input.value.values.length + index : index;
      const result = input.value.values[resolved];
      return result === undefined ? null : jsonValueFromNode(result);
    }
    case 'json_array_contains': {
      requireArity(name, args, 2);
      if (args[0] === null || args[1] === null) return null;
      const input = jsonFunctionInput(name, args[0]!);
      if (input === null) return null;
      if (input.value.kind !== 'array') return false;
      const expected = jsonValueFromSqlValue(args[1]!).value;
      return input.value.values.some((value) => jsonNodesEqual(value, expected));
    }
    case 'json_size': {
      requireArity(name, args, 2);
      if (args[0] === null || args[1] === null) return null;
      if (typeof args[1] !== 'string' && !isCharValue(args[1])) throw new Error('json_size requires a VARCHAR JSON path');
      const input = jsonFunctionInput(name, args[0]!);
      const value = jsonPathValue(input?.value ?? { kind: 'null' }, stringFunctionArgument(name, args, 1));
      if (input === null) return null;
      if (value === undefined) return 0;
      return value.kind === 'array' ? value.values.length
        : value.kind === 'object' ? value.entries.length : 0;
    }
    case 'array': {
      const elementType = commonResultType(args.map(inferType));
      return coerceNestedValue(args, arrayType(elementType));
    }
    case 'sequence':
      return evaluateSequence(name, args);
    case 'repeat': {
      requireArity(name, args, 2);
      if (args[1] === null) return null;
      const count = bigintFunctionArgument(name, args, 1);
      if (count > 100_000n) throw new Error('count argument of repeat function must be less than or equal to 100000');
      if (count < 0n) throw new Error('count argument of repeat function must be greater than or equal to 0');
      return coerceNestedValue(
        Array.from({ length: Number(count) }, () => args[0] ?? null),
        arrayType(inferType(args[0] ?? null)),
      );
    }
    case 'ngrams': {
      requireArity(name, args, 2);
      const input = args[0];
      if (input === null || args[1] === null) return null;
      if (!isArrayValue(input)) throw new Error('ngrams requires an ARRAY value');
      const n = integerFunctionArgument(name, args, 1);
      if (n <= 0) throw new Error('N must be positive');
      const descriptor = parseComplexType(input.type);
      if (descriptor?.kind !== 'array') throw new Error('ngrams requires an ARRAY value');
      const width = Math.min(input.values.length, n);
      const count = input.values.length - width + 1;
      const totalElements = BigInt(count) * BigInt(width);
      if (totalElements > 1_000_000n) {
        throw new Error(`ngrams result would have ${totalElements} elements, which exceeds the maximum of 1000000`);
      }
      const values = Array.from({ length: count }, (_value, index) =>
        input.values.slice(index, index + width));
      return coerceNestedValue(values, arrayType(arrayType(descriptor.elementType)));
    }
    case 'combinations': {
      requireArity(name, args, 2);
      const input = args[0];
      if (input === null || args[1] === null) return null;
      if (!isArrayValue(input)) throw new Error('combinations requires an ARRAY value');
      const combinationLength = integerFunctionArgument(name, args, 1);
      if (combinationLength < 0) throw new Error(`combination size must not be negative: ${combinationLength}`);
      if (combinationLength > 5) throw new Error(`combination size must not exceed 5: ${combinationLength}`);
      const descriptor = parseComplexType(input.type);
      if (descriptor?.kind !== 'array') throw new Error('combinations requires an ARRAY value');
      const arrayLength = input.values.length;
      const resultType = arrayType(arrayType(descriptor.elementType));
      if (combinationLength > arrayLength) return coerceNestedValue([], resultType);

      let combinationCount = 1n;
      for (let index = 1; index <= combinationLength; index++) {
        combinationCount = combinationCount * BigInt(arrayLength - combinationLength + index) / BigInt(index);
      }
      if (combinationCount * BigInt(combinationLength) > 100_000n) {
        throw new Error('combinations exceed max size');
      }

      const values: TrinoValue[][] = [];
      const combination: TrinoValue[] = [];
      const appendCombinations = (start: number): void => {
        if (combination.length === combinationLength) {
          values.push([...combination]);
          return;
        }
        const remaining = combinationLength - combination.length;
        for (let index = start; index <= arrayLength - remaining; index++) {
          combination.push(input.values[index] ?? null);
          appendCombinations(index + 1);
          combination.pop();
        }
      };
      appendCombinations(0);
      return coerceNestedValue(values, resultType);
    }
    case 'shuffle': {
      requireArity(name, args, 1);
      if (args[0] === null) return null;
      if (!isArrayValue(args[0])) throw new Error('shuffle requires an ARRAY value');
      const values = [...args[0].values];
      for (let index = values.length - 1; index > 0; index--) {
        const swapIndex = Math.floor(Math.random() * (index + 1));
        [values[index], values[swapIndex]] = [values[swapIndex]!, values[index]!];
      }
      return coerceNestedValue(values, args[0].type);
    }
    case 'dot_product':
    case 'euclidean_distance':
    case 'cosine_similarity':
    case 'cosine_distance': {
      requireArity(name, args, 2);
      if (args[0] === null || args[1] === null) return null;
      if (!isArrayValue(args[0]) || !isArrayValue(args[1])) {
        throw new Error(`${name} requires ARRAY(DOUBLE) arguments`);
      }
      const first = coerceArrayForFunction(args[0], 'double', name);
      const second = coerceArrayForFunction(args[1], 'double', name);
      if (first.values.length !== second.values.length) {
        throw new Error('The arguments must have the same length');
      }
      const normalizedName = name.toLowerCase();
      const isCosine = normalizedName === 'cosine_similarity' || normalizedName === 'cosine_distance';
      const isEuclideanDistance = normalizedName === 'euclidean_distance';
      const isDotProduct = normalizedName === 'dot_product';
      if (isCosine && (first.values.includes(null) || second.values.includes(null))) return null;

      let sum = 0;
      let dotProduct = 0;
      let firstMagnitude = 0;
      let secondMagnitude = 0;
      for (let index = 0; index < first.values.length; index++) {
        const firstValue = arrayDoubleElement(first.values[index], name);
        const secondValue = arrayDoubleElement(second.values[index], name);
        if (isEuclideanDistance) {
          const difference = firstValue - secondValue;
          sum += difference * difference;
        }
        if (isDotProduct || isCosine) dotProduct += firstValue * secondValue;
        if (isCosine) {
          firstMagnitude += firstValue * firstValue;
          secondMagnitude += secondValue * secondValue;
        }
      }
      if (isDotProduct) return dotProduct;
      if (isEuclideanDistance) return Math.sqrt(sum);
      // Rescale only if individual squares would lose precision or overflow.
      if (!Number.isFinite(firstMagnitude) || !Number.isFinite(secondMagnitude)
        || firstMagnitude < 2 ** -1022 || secondMagnitude < 2 ** -1022) {
        let leftScale = 0;
        let rightScale = 0;
        for (let index = 0; index < first.values.length; index++) {
          leftScale = Math.max(leftScale, Math.abs(arrayDoubleElement(first.values[index], name)));
          rightScale = Math.max(rightScale, Math.abs(arrayDoubleElement(second.values[index], name)));
        }
        if (leftScale === 0 || rightScale === 0) throw new Error('Vector magnitude cannot be zero');
        firstMagnitude = secondMagnitude = dotProduct = 0;
        for (let index = 0; index < first.values.length; index++) {
          const left = arrayDoubleElement(first.values[index], name) / leftScale;
          const right = arrayDoubleElement(second.values[index], name) / rightScale;
          firstMagnitude += left * left;
          secondMagnitude += right * right;
          dotProduct += left * right;
        }
      }
      const product = firstMagnitude * secondMagnitude;
      const cosineSimilarity = Number.isFinite(product) && product >= 2 ** -1022
        ? dotProduct / Math.sqrt(product)
        : dotProduct / Math.sqrt(firstMagnitude) / Math.sqrt(secondMagnitude);
      return normalizedName === 'cosine_distance' ? 1 - cosineSimilarity : cosineSimilarity;
    }
    case 'zip': {
      if (args.length < 2) throw new Error('zip requires at least two ARRAY arguments');
      if (args.some((value) => value === null)) return null;
      const arrays = args.map((value) => {
        if (!isArrayValue(value)) throw new Error('zip requires ARRAY values');
        return value;
      });
      const descriptors = arrays.map((value) => parseComplexType(value.type));
      if (descriptors.some((descriptor) => descriptor?.kind !== 'array')) {
        throw new Error('zip requires ARRAY values');
      }
      const fields = descriptors.map((descriptor) => {
        if (descriptor?.kind !== 'array') throw new Error('zip requires ARRAY values');
        return { type: descriptor.elementType };
      });
      const length = Math.max(...arrays.map((value) => value.values.length));
      const rows = Array.from({ length }, (_value, index) => arrays.map((value) => value.values[index] ?? null));
      return coerceNestedValue(rows, arrayType(rowType(fields)));
    }
    case 'array_first':
    case 'array_last': {
      requireArity(name, args, 1);
      if (args[0] === null) return null;
      if (!isArrayValue(args[0])) throw new Error(`${name} requires an ARRAY value`);
      const position = name.toLowerCase() === 'array_first' ? 0 : args[0].values.length - 1;
      return position < 0 ? null : args[0].values[position] ?? null;
    }
    case 'array_min':
    case 'array_max': {
      requireArity(name, args, 1);
      if (args[0] === null) return null;
      if (!isArrayValue(args[0])) throw new Error(`${name} requires an ARRAY value`);
      if (args[0].values.some((value) => value === null)) return null;
      let selected: TrinoValue | undefined;
      for (const value of args[0].values) {
        if (selected === undefined
          || (name.toLowerCase() === 'array_min' ? compareValues(value, selected) < 0 : compareValues(value, selected) > 0)) {
          selected = value;
        }
      }
      return selected ?? null;
    }
    case 'flatten': {
      requireArity(name, args, 1);
      if (args[0] === null) return null;
      if (!isArrayValue(args[0])) throw new Error('flatten requires an ARRAY of ARRAY values');
      const descriptor = parseComplexType(args[0].type);
      if (descriptor?.kind !== 'array') throw new Error('flatten requires an ARRAY of ARRAY values');
      const innerDescriptor = parseComplexType(descriptor.elementType);
      if (innerDescriptor?.kind !== 'array') throw new Error('flatten requires an ARRAY of ARRAY values');
      const values: TrinoValue[] = [];
      for (const inner of args[0].values) {
        if (inner === null) continue;
        if (!isArrayValue(inner)) throw new Error('flatten requires an ARRAY of ARRAY values');
        for (const element of inner.values) values.push(element);
      }
      return coerceNestedValue(values, arrayType(innerDescriptor.elementType));
    }
    case 'array_distinct': {
      requireArity(name, args, 1);
      if (args[0] === null) return null;
      if (!isArrayValue(args[0])) throw new Error('array_distinct requires an ARRAY value');
      return coerceNestedValue(uniqueArrayValues(args[0].values), args[0].type);
    }
    case 'array_intersect':
    case 'array_union':
    case 'array_except': {
      requireArity(name, args, 2);
      if (args[0] === null || args[1] === null) return null;
      if (!isArrayValue(args[0]) || !isArrayValue(args[1])) {
        throw new Error(`${name} requires ARRAY values`);
      }
      const leftType = parseComplexType(args[0].type);
      const rightType = parseComplexType(args[1].type);
      if (leftType?.kind !== 'array' || rightType?.kind !== 'array') {
        throw new Error(`${name} requires ARRAY values`);
      }
      const elementType = commonResultType([leftType.elementType, rightType.elementType]);
      const left = coerceNestedValue(args[0].values, arrayType(elementType));
      const right = coerceNestedValue(args[1].values, arrayType(elementType));
      if (!isArrayValue(left) || !isArrayValue(right)) throw new Error(`${name} requires ARRAY values`);
      const rightKeys = new Set(right.values.filter((value) => !containsVariantNaN(value)).map(trinoValueKey));
      let values: readonly TrinoValue[];
      if (name.toLowerCase() === 'array_union') {
        values = uniqueArrayValues([...left.values, ...right.values]);
      } else if (name.toLowerCase() === 'array_intersect') {
        values = uniqueArrayValues(left.values).filter((value) => !containsVariantNaN(value) && rightKeys.has(trinoValueKey(value)));
      } else {
        values = uniqueArrayValues(left.values).filter((value) => containsVariantNaN(value) || !rightKeys.has(trinoValueKey(value)));
      }
      return coerceNestedValue(values, arrayType(elementType));
    }
    case 'array_sort': {
      requireArity(name, args, 1);
      if (args[0] === null) return null;
      if (!isArrayValue(args[0])) throw new Error('array_sort requires an ARRAY value');
      return coerceNestedValue([...args[0].values].sort(compareValues), args[0].type);
    }
    case 'array_histogram': {
      requireArity(name, args, 1);
      if (args[0] === null) return null;
      if (!isArrayValue(args[0])) throw new Error('array_histogram requires an ARRAY value');
      const descriptor = parseComplexType(args[0].type);
      if (descriptor?.kind !== 'array') throw new Error('array_histogram requires an ARRAY value');
      const counts = new Map<string, { key: TrinoValue; count: bigint }>();
      for (const value of args[0].values) {
        if (value === null) continue;
        const key = trinoGroupingValueKey(value, counts.size);
        const entry = counts.get(key);
        if (entry === undefined) counts.set(key, { key: value, count: 1n });
        else entry.count++;
      }
      const entries = [...counts.values()].map(({ key, count }) => [key, count] as const);
      return coerceNestedValue(entries, mapType(descriptor.elementType, 'bigint'));
    }
    case 'array_join': {
      requireArityBetween(name, args, 2, 3);
      if (args[0] === null || args[1] === null) return null;
      if (!isArrayValue(args[0])) throw new Error('array_join requires an ARRAY value');
      const delimiter = stringFunctionArgument(name, args, 1);
      const replacement = args.length === 3 && args[2] !== null
        ? stringFunctionArgument(name, args, 2)
        : undefined;
      const values = args[0].values.flatMap((value) => value === null
        ? replacement === undefined ? [] : [replacement]
        : [sqlString(value)]);
      return values.join(delimiter);
    }
    case 'contains_sequence': {
      requireArity(name, args, 2);
      if (args[0] === null || args[1] === null) return null;
      if (!isArrayValue(args[0]) || !isArrayValue(args[1])) {
        throw new Error('contains_sequence requires ARRAY values');
      }
      const leftType = parseComplexType(args[0].type);
      const rightType = parseComplexType(args[1].type);
      if (leftType?.kind !== 'array' || rightType?.kind !== 'array') {
        throw new Error('contains_sequence requires ARRAY values');
      }
      const elementType = commonResultType([leftType.elementType, rightType.elementType]);
      const input = coerceArrayForFunction(args[0], elementType, name);
      const sequence = coerceArrayForFunction(args[1], elementType, name);
      if (sequence.values.length === 0) return true;
      if (sequence.values.length > input.values.length) return false;
      for (let start = 0; start <= input.values.length - sequence.values.length; start++) {
        if (sequence.values.every((value, index) => valuesEqual(input.values[start + index] ?? null, value ?? null))) {
          return true;
        }
      }
      return false;
    }
    case 'slice': {
      requireArity(name, args, 3);
      if (args[0] === null || args[1] === null || args[2] === null) return null;
      if (!isArrayValue(args[0])) throw new Error('slice requires an ARRAY value');
      const start = bigintFunctionArgument(name, args, 1);
      const length = bigintFunctionArgument(name, args, 2);
      if (length < 0n) throw new Error('slice length must be greater than or equal to zero');
      if (start === 0n) throw new Error('SQL array indices start at 1');
      const size = BigInt(args[0].values.length);
      const resolvedStart = start < 0n ? size + start + 1n : start;
      const end = resolvedStart + length;
      if (resolvedStart < 1n || resolvedStart > size || resolvedStart >= end) {
        return coerceNestedValue([], args[0].type);
      }
      const offset = Number(resolvedStart - 1n);
      const endOffset = Number(end > size + 1n ? size : end - 1n);
      return coerceNestedValue(args[0].values.slice(offset, endOffset), args[0].type);
    }
    case 'trim_array': {
      requireArity(name, args, 2);
      if (args[0] === null || args[1] === null) return null;
      if (!isArrayValue(args[0])) throw new Error('trim_array requires an ARRAY value');
      const count = bigintFunctionArgument(name, args, 1);
      const size = BigInt(args[0].values.length);
      if (count < 0n || count > size) {
        throw new Error(`trim_array count must be between 0 and ${args[0].values.length}`);
      }
      return coerceNestedValue(args[0].values.slice(0, Number(size - count)), args[0].type);
    }
    case 'contains':
    case 'array_position':
    case 'array_remove': {
      requireArity(name, args, 2);
      if (args[0] === null || args[1] === null) return null;
      if (!isArrayValue(args[0])) throw new Error(`${name} requires an ARRAY value`);
      const descriptor = parseComplexType(args[0].type);
      if (descriptor?.kind !== 'array') throw new Error(`${name} requires an ARRAY value`);
      const elementType = commonResultType([descriptor.elementType, inferType(args[1]!)]);
      const array = coerceArrayForFunction(args[0], elementType, name);
      const expected = coerceNestedValue(args[1], elementType);
      if (name.toLowerCase() === 'array_position') {
        for (let index = 0; index < array.values.length; index++) {
          const value = array.values[index] ?? null;
          if (value === null) continue;
          if (requireDeterminateArrayElementEquality(value, expected, name)) return index + 1;
        }
        return 0;
      }
      if (name.toLowerCase() === 'array_remove') {
        const values = array.values.filter((value) => value === null
          || !requireDeterminateArrayElementEquality(value, expected, name));
        return coerceNestedValue(values, arrayType(elementType));
      }
      let foundNull = false;
      for (const value of array.values) {
        if (value === null) {
          foundNull = true;
          continue;
        }
        if (requireDeterminateArrayElementEquality(value, expected, name)) return true;
      }
      return foundNull ? null : false;
    }
    case 'arrays_overlap': {
      requireArity(name, args, 2);
      if (args[0] === null || args[1] === null) return null;
      if (!isArrayValue(args[0]) || !isArrayValue(args[1])) throw new Error('arrays_overlap requires ARRAY values');
      const leftDescriptor = parseComplexType(args[0].type);
      const rightDescriptor = parseComplexType(args[1].type);
      if (leftDescriptor?.kind !== 'array' || rightDescriptor?.kind !== 'array') {
        throw new Error('arrays_overlap requires ARRAY values');
      }
      const elementType = commonResultType([leftDescriptor.elementType, rightDescriptor.elementType]);
      const left = coerceArrayForFunction(args[0], elementType, name);
      const right = coerceArrayForFunction(args[1], elementType, name);
      const leftNonNullKeys = new Set(left.values.filter((value) => value !== null && !containsVariantNaN(value)).map(trinoValueKey));
      if (right.values.some((value) => value !== null && !containsVariantNaN(value) && leftNonNullKeys.has(trinoValueKey(value)))) return true;
      return left.values.includes(null) || right.values.includes(null) ? null : false;
    }
    case 'row': {
      return coerceNestedValue(args, rowType(args.map((value) => ({ type: inferType(value) }))));
    }
    case 'map': {
      if (args.length === 0) {
        return coerceNestedValue([], mapType('unknown', 'unknown'));
      }
      requireArity(name, args, 2);
      const keys = args[0];
      const values = args[1];
      if (keys === null || values === null) return null;
      if (!isArrayValue(keys) || !isArrayValue(values)) throw new Error('MAP requires two ARRAY arguments');
      if (keys.values.length !== values.values.length) throw new Error('MAP key and value arrays must have the same length');
      const keyType = parseComplexType(keys.type);
      const valueType = parseComplexType(values.type);
      if (keyType?.kind !== 'array' || valueType?.kind !== 'array') throw new Error('MAP requires two ARRAY arguments');
      return coerceNestedValue(
        keys.values.map((key, index) => [key, values.values[index] ?? null]),
        mapType(keyType.elementType, valueType.elementType),
      );
    }
    case '__field__': {
      requireArity(name, args, 2);
      if (args[0] === null || args[1] === null) return null;
      if (typeof args[1] !== 'string') throw new Error('ROW field access requires a field name');
      return rowField(args[0]!, args[1]);
    }
    case '__subscript__':
      requireArity(name, args, 2);
      if (args[0] === undefined || args[1] === undefined) throw new Error('Subscript requires a value and index');
      return isVariantValue(args[0]) ? variantSubscript(args[0], args[1]) : subscriptValue(args[0], args[1]);
    case 'variant_is_null':
      requireArity(name, args, 1);
      if (args[0] === null) return null;
      if (!isVariantValue(args[0])) throw new Error('variant_is_null requires a VARIANT');
      return variantIsNull(args[0]);
    case 'decode_variant':
      requireArity(name, args, 2);
      if (args[0] === null || args[1] === null) return null;
      if (!(args[0] instanceof Uint8Array) || !(args[1] instanceof Uint8Array)) throw new Error('decode_variant requires VARBINARY arguments');
      return variantFromBinary(args[0], args[1]);
    case 'cardinality':
      requireArity(name, args, 1);
      if (args[0] === null) return null;
      if (isArrayValue(args[0])) return args[0].values.length;
      if (isMapValue(args[0])) return args[0].entries.length;
      if (args[0] instanceof Uint8Array) {
        return inputType === 'setdigest' ? SetDigest.deserialize(args[0]).cardinality() : HyperLogLog.deserializeTrino(args[0]).cardinality();
      }
      throw new Error('cardinality requires an ARRAY or MAP value');
    case 'empty_approx_set':
      requireArity(name, args, 0);
      return HyperLogLog.withBuckets(4096).serializeTrino();
    case 'hash_counts':
    case 'jaccard_index':
    case 'intersection_cardinality': {
      const arity = name.toLowerCase() === 'hash_counts' ? 1 : 2;
      requireArity(name, args, arity);
      if (args.some((value) => value === null)) return null;
      if (!(args[0] instanceof Uint8Array)) throw new Error('Invalid SetDigest value');
      const left = SetDigest.deserialize(args[0]);
      if (arity === 1) {
        return coerceNestedValue(left.hashCounts().map(([hash, count]) => [hash, BigInt(count)]), mapType('bigint', 'smallint'));
      }
      if (!(args[1] instanceof Uint8Array)) throw new Error('Invalid SetDigest value');
      const right = SetDigest.deserialize(args[1]);
      return name.toLowerCase() === 'jaccard_index' ? left.jaccard(right) : left.intersection(right);
    }
    case 'quantile_at_value': {
      requireArity(name, args, 2);
      if (args.some((value) => value === null)) return null;
      if (!(args[0] instanceof Uint8Array)) throw new Error('Invalid QDigest value');
      const type = inputType === undefined ? undefined : quantileDigestValueType(inputType);
      if (type === undefined) throw new Error('Missing QDigest type');
      const value = type === 'bigint' && typeof args[1] === 'bigint' ? args[1] : valueAsNumber(args[1]!);
      return QuantileDigest.deserialize(args[0]).quantileAt(quantileToLong(value, type));
    }
    case 'value_at_quantile':
    case 'values_at_quantiles': {
      requireArity(name, args, 2);
      if (args.some((value) => value === null)) return null;
      if (!(args[0] instanceof Uint8Array)) throw new Error('Invalid T-Digest value');
      const quantileType = inputType === undefined ? undefined : quantileDigestValueType(inputType);
      if (quantileType !== undefined) {
        const digest = QuantileDigest.deserialize(args[0]);
        const getValue = (quantile: TrinoValue): number | bigint =>
          longToQuantile(digest.valueAt(quantile === null ? 0 : valueAsNumber(quantile)), quantileType);
        if (name.toLowerCase() === 'value_at_quantile') return getValue(args[1]!);
        if (!isArrayValue(args[1])) throw new Error('values_at_quantiles requires an ARRAY');
        return coerceNestedValue(args[1].values.map(getValue), arrayType(quantileType));
      }
      const digest = TDigest.deserializeTrino(args[0]);
      if (name.toLowerCase() === 'value_at_quantile') return digest.valueAt(valueAsNumber(args[1]!));
      if (!isArrayValue(args[1])) throw new Error('values_at_quantiles requires an ARRAY');
      const quantiles = args[1].values.map((value) => value === null ? 0 : valueAsNumber(value));
      for (let index = 1; index < quantiles.length; index++) {
        const previous = quantiles[index - 1]!;
        const current = quantiles[index]!;
        if (Number.isNaN(previous) && !Number.isNaN(current) || previous > current
          || Object.is(previous, 0) && Object.is(current, -0)) {
          throw new TrinoSqlError('INVALID_FUNCTION_ARGUMENT', 'percentiles must be sorted in increasing order');
        }
      }
      return coerceNestedValue(digest.valuesAt(quantiles), arrayType('double'));
    }
    case 'map_concat': {
      if (args.length < 2) throw new Error('map_concat requires at least two arguments');
      if (args.some((argument) => argument === null)) return null;
      if (!args.every(isMapValue)) throw new Error('map_concat requires MAP arguments');
      const type = commonResultType(args.map((argument) => inferType(argument)));
      if (parseComplexType(type)?.kind !== 'map') throw new Error('map_concat requires MAP arguments');
      const entries = new Map<string, readonly [TrinoValue, TrinoValue]>();
      for (const argument of args) {
        const coerced = coerceNestedValue(argument, type);
        if (!isMapValue(coerced)) throw new Error('map_concat requires MAP arguments');
        for (const entry of coerced.entries) entries.set(trinoGroupingValueKey(entry[0], entries.size), entry);
      }
      return coerceNestedValue([...entries.values()], type);
    }
    case 'map_keys':
    case 'map_values': {
      requireArity(name, args, 1);
      if (args[0] === null) return null;
      if (!isMapValue(args[0])) throw new Error(name + ' requires a MAP value');
      const descriptor = parseComplexType(args[0].type);
      if (descriptor?.kind !== 'map') throw new Error('Invalid MAP value type');
      const values = name.toLowerCase() === 'map_keys'
        ? args[0].entries.map(([key]) => key)
        : args[0].entries.map(([, value]) => value);
      return coerceNestedValue(values, arrayType(name.toLowerCase() === 'map_keys' ? descriptor.keyType : descriptor.valueType));
    }
    case 'map_entries': {
      requireArity(name, args, 1);
      if (args[0] === null) return null;
      if (!isMapValue(args[0])) throw new Error('map_entries requires a MAP value');
      const descriptor = parseComplexType(args[0].type);
      if (descriptor?.kind !== 'map') throw new Error('Invalid MAP value type');
      const entryType = rowType([{ type: descriptor.keyType }, { type: descriptor.valueType }]);
      return coerceNestedValue(
        args[0].entries.map(([key, item]) => [key, item]),
        arrayType(entryType),
      );
    }
    case 'multimap_from_entries': {
      requireArity(name, args, 1);
      if (args[0] === null) return null;
      if (!isArrayValue(args[0])) throw new Error('multimap_from_entries requires an ARRAY value');
      const array = parseComplexType(args[0].type);
      const row = array?.kind === 'array' ? parseComplexType(array.elementType) : undefined;
      if (row?.kind !== 'row' || row.fields.length !== 2) {
        if (args[0].values.length === 0) return { kind: 'map', type: mapType('unknown', arrayType('unknown')), entries: [] };
        throw new Error('multimap_from_entries requires an ARRAY of two-field ROW values');
      }
      const groups = new Map<string, { readonly key: TrinoValue; readonly values: TrinoValue[] }>();
      for (const entry of args[0].values) {
        if (entry === null) throw new TrinoSqlError('INVALID_FUNCTION_ARGUMENT', 'map entry cannot be null');
        if (!isRowValue(entry)) throw new Error('multimap_from_entries requires ROW values');
        const key = entry.values[0] ?? null;
        if (key === null) throw new TrinoSqlError('INVALID_FUNCTION_ARGUMENT', 'map key cannot be null');
        const hash = trinoGroupingValueKey(key, groups.size);
        let group = groups.get(hash);
        if (group === undefined) {
          group = { key, values: [] };
          groups.set(hash, group);
        }
        group.values.push(entry.values[1] ?? null);
      }
      const valueType = arrayType(row.fields[1]!.type);
      return {
        kind: 'map',
        type: mapType(row.fields[0]!.type, valueType),
        entries: [...groups.values()].map(({ key, values }) => [key, coerceNestedValue(values, valueType)] as const),
      };
    }
    case 'map_from_entries': {
      requireArity(name, args, 1);
      if (args[0] === null) return null;
      if (!isArrayValue(args[0])) throw new Error('map_from_entries requires an ARRAY value');
      const descriptor = parseComplexType(args[0].type);
      if (descriptor?.kind !== 'array') throw new Error('Invalid ARRAY value type');
      const entryType = parseComplexType(descriptor.elementType);
      if (entryType?.kind !== 'row' || entryType.fields.length !== 2) {
        throw new Error('map_from_entries requires an ARRAY of two-field ROW values');
      }
      const entries = args[0].values.map((entry) => {
        if (!isRowValue(entry) || entry.values.length !== 2) {
          throw new Error('map_from_entries requires an ARRAY of two-field ROW values');
        }
        return [entry.values[0] ?? null, entry.values[1] ?? null] as const;
      });
      return coerceNestedValue(entries, mapType(entryType.fields[0]!.type, entryType.fields[1]!.type));
    }
    case 'element_at': {
      requireArity(name, args, 2);
      const base = args[0];
      const index = args[1];
      if (base === undefined || index === undefined) throw new Error('element_at requires two arguments');
      if (base === null || index === null) return null;
      if (isArrayValue(base) && (typeof index === 'bigint' || typeof index === 'number')) {
        const length = base.values.length;
        const position = Number(index);
        if (!Number.isSafeInteger(position) || position === 0) throw new TrinoSqlError('INVALID_FUNCTION_ARGUMENT', 'element_at index must be a non-zero integer');
        const resolved = position < 0 ? length + position + 1 : position;
        return resolved < 1 || resolved > length ? null : base.values[resolved - 1] ?? null;
      }
      if (isMapValue(base)) {
        if (containsVariantNaN(index)) return null;
        const key = trinoValueKey(index);
        return base.entries.find(([candidate]) => trinoValueKey(candidate) === key)?.[1] ?? null;
      }
      throw new Error('element_at requires an ARRAY or MAP value');
    }
    case 'year':
    case 'month':
    case 'day':
    case 'day_of_month':
    case 'day_of_week':
    case 'day_of_year':
    case 'dow':
    case 'doy':
    case 'hour':
    case 'millisecond':
    case 'minute':
    case 'quarter':
    case 'second':
    case 'week':
    case 'week_of_year':
    case 'year_of_week':
    case 'yow':
    case 'timezone_hour':
    case 'timezone_minute':
      requireArity(name, args, 1);
      if (args[0] === undefined) throw new Error(`${name} requires one argument`);
      if (args[0] === null) return null;
      return extractTemporalField(name.toLowerCase(), args[0]);
    case 'to_milliseconds':
      requireArity(name, args, 1);
      if (args[0] === undefined) throw new Error(`${name} requires one argument`);
      if (args[0] === null) return null;
      if (!isIntervalValue(args[0])) throw new Error('to_milliseconds requires a day-time interval');
      return intervalToMilliseconds(args[0]);
    case 'lower':
      requireArity(name, args, 1);
      if (args[0] instanceof Uint8Array) throw new Error('lower requires a varchar value');
      return args[0] === null ? null : simpleUnicodeCase(sqlString(args[0]), false);
    case 'upper':
      requireArity(name, args, 1);
      if (args[0] instanceof Uint8Array) throw new Error('upper requires a varchar value');
      return args[0] === null ? null : simpleUnicodeCase(sqlString(args[0]), true);
    case 'substring':
    case 'substr': {
      requireArityBetween(name, args, 2, 3);
      if (args.some((argument) => argument === null)) return null;
      if (args[0] instanceof Uint8Array) {
        return binarySubstring(
          args[0],
          bigintFunctionArgument(name, args, 1),
          args.length === 3 ? bigintFunctionArgument(name, args, 2) : undefined,
        );
      }
      const source = isCharValue(args[0]) ? args[0].value : stringFunctionArgument(name, args, 0);
      const characters = [...source];
      const start = integerFunctionArgument(name, args, 1);
      if (start === 0) return '';
      const rawOffset = start > 0 ? start - 1 : start < 0 ? characters.length + start : 0;
      if (rawOffset < 0 || rawOffset >= characters.length) return '';
      const offset = rawOffset;
      if (args.length === 2) return characters.slice(offset).join('');
      const length = integerFunctionArgument(name, args, 2);
      if (length <= 0) return '';
      return characters.slice(offset, Math.min(characters.length, offset + length)).join('');
    }
    case 'lpad':
    case 'rpad': {
      requireArity(name, args, 3);
      if (args.some((argument) => argument === null)) return null;
      const source = args[0]!;
      if (source instanceof Uint8Array) {
        const padding = args[2];
        if (!(padding instanceof Uint8Array)) throw new Error(name + ' requires VARBINARY padding');
        return padBinary(
          source,
          bigintFunctionArgument(name, args, 1),
          padding,
          name.toLowerCase() === 'lpad' ? 'left' : 'right',
        );
      }
      return padSqlString(
        isCharValue(source) ? source.value : stringFunctionArgument(name, args, 0),
        bigintFunctionArgument(name, args, 1),
        stringFunctionArgument(name, args, 2),
        name.toLowerCase() === 'lpad' ? 'left' : 'right',
      );
    }
    case 'split': {
      requireArityBetween(name, args, 2, 3);
      if (args.some((argument) => argument === null)) return null;
      const source = stringFunctionArgument(name, args, 0);
      const delimiter = stringFunctionArgument(name, args, 1);
      const limit = args.length === 3
        ? bigintFunctionArgument(name, args, 2)
        : 2_147_483_647n;
      return coerceNestedValue(splitSqlString(source, delimiter, limit), arrayType('varchar'));
    }
    case 'split_part':
      requireArity(name, args, 3);
      if (args.some((argument) => argument === null)) return null;
      return splitSqlStringPart(
        stringFunctionArgument(name, args, 0),
        stringFunctionArgument(name, args, 1),
        bigintFunctionArgument(name, args, 2),
      );
    case 'regexp_count':
      requireArity(name, args, 2);
      if (args[0] === null || args[1] === null) return null;
      return regexpCount(stringFunctionArgument(name, args, 0), stringFunctionArgument(name, args, 1));
    case 'regexp_extract':
    case 'regexp_extract_all': {
      requireArityBetween(name, args, 2, 3);
      if (args[0] === null || args[1] === null) return null;
      const source = stringFunctionArgument(name, args, 0);
      const pattern = stringFunctionArgument(name, args, 1);
      const group = args.length === 3 ? integerFunctionArgument(name, args, 2) : 0;
      return name.toLowerCase() === 'regexp_extract'
        ? regexpExtract(source, pattern, group)
        : coerceNestedValue(regexpExtractAll(source, pattern, group), arrayType('varchar'));
    }
    case 'regexp_like':
      requireArity(name, args, 2);
      if (args[0] === null || args[1] === null) return null;
      return regexpLike(stringFunctionArgument(name, args, 0), stringFunctionArgument(name, args, 1));
    case 'regexp_position':
      requireArityBetween(name, args, 2, 4);
      if (args[0] === null || args[1] === null || args.slice(2).some((argument) => argument === null)) return null;
      return regexpPosition(
        stringFunctionArgument(name, args, 0),
        stringFunctionArgument(name, args, 1),
        args.length >= 3 ? integerFunctionArgument(name, args, 2) : 1,
        args.length === 4 ? integerFunctionArgument(name, args, 3) : 1,
      );
    case 'regexp_replace':
      requireArityBetween(name, args, 2, 3);
      if (args.some((argument) => argument === null)) return null;
      return regexpReplace(
        stringFunctionArgument(name, args, 0),
        stringFunctionArgument(name, args, 1),
        args.length === 3 ? stringFunctionArgument(name, args, 2) : '',
      );
    case 'regexp_split':
      requireArity(name, args, 2);
      if (args[0] === null || args[1] === null) return null;
      return coerceNestedValue(
        regexpSplit(stringFunctionArgument(name, args, 0), stringFunctionArgument(name, args, 1)),
        arrayType('varchar'),
      );
    case 'replace': {
      requireArityBetween(name, args, 2, 3);
      if (args.some((argument) => argument === null)) return null;
      const source = stringFunctionArgument(name, args, 0);
      const search = stringFunctionArgument(name, args, 1);
      const replacement = args.length === 3 ? stringFunctionArgument(name, args, 2) : '';
      return search === ''
        ? replacement + [...source].map((character) => character + replacement).join('')
        : source.split(search).join(replacement);
    }
    case 'strpos': {
      requireArityBetween(name, args, 2, 3);
      if (args.some((argument) => argument === null)) return null;
      const source = stringFunctionArgument(name, args, 0);
      const search = stringFunctionArgument(name, args, 1);
      const instance = args.length === 3 ? integerFunctionArgument(name, args, 2) : 1;
      if (instance === 0) throw new Error('strpos instance must not be zero');
      if (search === '') return 1;
      const matches = stringOccurrences(source, search);
      const index = instance > 0 ? matches[instance - 1] : matches[matches.length + instance];
      return index === undefined ? 0 : index + 1;
    }
    case 'starts_with':
    case 'ends_with':
      requireArity(name, args, 2);
      if (args[0] === null || args[1] === null) return null;
      return name.toLowerCase() === 'starts_with'
        ? stringFunctionArgument(name, args, 0).startsWith(stringFunctionArgument(name, args, 1))
        : stringFunctionArgument(name, args, 0).endsWith(stringFunctionArgument(name, args, 1));
    case 'trim':
    case 'ltrim':
    case 'rtrim': {
      requireArityBetween(name, args, 1, 2);
      if (args.some((argument) => argument === null)) return null;
      const source = stringFunctionArgument(name, args, 0);
      const characters = args.length === 2 ? stringFunctionArgument(name, args, 1) : undefined;
      const side = name.toLowerCase() === 'ltrim' ? 'leading'
        : name.toLowerCase() === 'rtrim' ? 'trailing' : 'both';
      return trimString(source, side, characters);
    }
    case '__trim_leading__':
    case '__trim_trailing__':
    case '__trim_both__': {
      requireArityBetween(name, args, 1, 2);
      if (args.some((argument) => argument === null)) return null;
      const side = name === '__trim_leading__' ? 'leading'
        : name === '__trim_trailing__' ? 'trailing' : 'both';
      return trimString(
        stringFunctionArgument(name, args, 0),
        side,
        args.length === 2 ? stringFunctionArgument(name, args, 1) : undefined,
      );
    }
    case 'reverse':
      requireArity(name, args, 1);
      if (args[0] === null) return null;
      if (args[0] instanceof Uint8Array) return reverseBinary(args[0]);
      if (isArrayValue(args[0])) return coerceNestedValue([...args[0].values].reverse(), args[0].type);
      if (isCharValue(args[0])) return normalizeCharacterValue([...args[0].value].reverse().join(''), args[0].type);
      return [...stringFunctionArgument(name, args, 0)].reverse().join('');
    case 'length':
      requireArity(name, args, 1);
      if (args[0] instanceof Uint8Array) return args[0].byteLength;
      if (isCharValue(args[0])) return codePointLength(args[0].value);
      return args[0] === null ? null : [...sqlString(args[0])].length;
    case 'abs':
      requireArity(name, args, 1);
      if (args[0] === null) return null;
      if (isNumberValue(args[0])) return numberAbs(args[0]);
      if (isDecimalValue(args[0])) return args[0].unscaled < 0n ? decimalNegate(args[0]) : args[0];
      if (isIntervalValue(args[0])) return args[0].value < 0n ? { ...args[0], value: -args[0].value } : args[0];
      if (typeof args[0] !== 'number' && typeof args[0] !== 'bigint') throw new Error('abs requires a numeric value');
      return args[0] < 0 ? -args[0] : args[0];
    case 'nullif':
      requireArity(name, args, 2);
      if (args[0] === null) return null;
      if (args[1] === null) return args[0] ?? null;
      return sqlValuesEqual(args[0]!, args[1]!) === true ? null : args[0]!;
    case 'greatest':
    case 'least': {
      if (args.length < 2) throw new Error(`${name} requires at least two arguments`);
      if (args.some((argument) => argument === null)) return null;
      const candidates = args.filter((argument) => !isFloatingNaN(argument));
      if (candidates.length === 0) return args[0]!;
      let selected = candidates[0]!;
      for (const candidate of candidates.slice(1)) {
        const order = compareValues(candidate!, selected);
        if (name.toLowerCase() === 'greatest' ? order > 0 : order < 0) selected = candidate!;
      }
      return selected;
    }
    case 'coalesce':
      if (args.length === 0) throw new Error('coalesce requires at least one argument');
      return args.find((argument) => argument !== null) ?? null;
    case 'concat':
      if (args.some((argument) => argument === null)) return null;
      if (args.length > 0 && args.every((argument) => argument instanceof Uint8Array)) {
        return Uint8Array.from(args.flatMap((argument) => [...(argument as Uint8Array)]));
      }
      if (args.some((argument) => argument instanceof Uint8Array)) {
        throw new Error('concat cannot combine VARCHAR and VARBINARY values');
      }
      if (args.length > 0 && args.every(isCharValue)) {
        return normalizeCharacterValue(args.map((argument) => argument.value).join(''),
          concatenatedCharacterType(args.map((argument) => argument.type)));
      }
      return args.map(sqlString).join('');
    case 'mod':
      requireArity(name, args, 2);
      if (args[0] === undefined || args[1] === undefined) throw new Error('mod requires two arguments');
      if (args[0] === null || args[1] === null) return null;
      return arithmetic('%', args[0], args[1]);
    case 'round':
      if (args.length < 1 || args.length > 2) throw new Error('round requires one or two arguments');
      if (args[0] === null || (args.length === 2 && args[1] === null)) return null;
      {
        const decimals = args.length === 1 ? 0 : Number(args[1]);
        if (!Number.isSafeInteger(decimals)) throw new Error('round requires an integer scale');
        if (isDecimalValue(args[0])) {
          if (args.length === 1) {
            const precision = Math.min(
              38,
              args[0].precision - args[0].scale + Math.min(1, args[0].scale),
            );
            return decimalRoundToInteger(args[0], precision);
          }
          return decimalRound(args[0], decimals);
        }
        if (isNumberValue(args[0])) return numberRound(args[0], decimals);
        if (typeof args[0] === 'bigint') {
          const result = decimalRound(decimalFromBigInt(args[0]), decimals).unscaled;
          if (result < -(1n << 63n) || result > (1n << 63n) - 1n) {
            throw new Error('Value is out of range');
          }
          return result;
        }
        if (typeof args[0] === 'number') return roundDouble(args[0], decimals);
        throw new Error('round requires a numeric value');
      }
    case 'acos':
    case 'asin':
    case 'atan':
    case 'cbrt':
    case 'cos':
    case 'cosh':
    case 'degrees':
    case 'exp':
    case 'ln':
    case 'log10':
    case 'log2':
    case 'radians':
    case 'sin':
    case 'sinh':
    case 'sqrt':
    case 'tan':
    case 'tanh':
      return evaluateUnaryMath(name, args);
    case 'atan2':
    case 'log':
    case 'pow':
    case 'power':
      return evaluateBinaryMath(name, args);
    case 'from_base':
    case 'to_base':
      return evaluateBaseConversion(name, args);
    case 'width_bucket':
      return evaluateWidthBucket(args);
    case 'ceil':
    case 'ceiling':
    case 'floor':
    case 'truncate': {
      requireArityBetween(name, args, 1, name.toLowerCase() === 'truncate' ? 2 : 1);
      if (args[0] === null || (args.length === 2 && args[1] === null)) return null;
      const scale = name.toLowerCase() === 'truncate' && args.length === 2
        ? integerFunctionArgument(name, args, 1)
        : 0;
      return evaluateNumericRounding(name, args[0]!, scale);
    }
    case 'sign':
      requireArity(name, args, 1);
      if (args[0] === null) return null;
      return numericSign(args[0]!);
    case 'e':
      requireArity(name, args, 0);
      return Math.E;
    case 'pi':
      requireArity(name, args, 0);
      return Math.PI;
    case 'infinity':
      requireArity(name, args, 0);
      return Number.POSITIVE_INFINITY;
    case 'nan':
      requireArity(name, args, 0);
      return Number.NaN;
    case 'is_finite':
    case 'is_infinite':
    case 'is_nan':
      requireArity(name, args, 1);
      if (args[0] === null) return null;
      {
        const value = valueAsNumber(args[0]!);
        if (name.toLowerCase() === 'is_finite') return Number.isFinite(value);
        if (name.toLowerCase() === 'is_infinite') return !Number.isFinite(value) && !Number.isNaN(value);
        return Number.isNaN(value);
      }
    case 'random':
    case 'rand':
      return evaluateRandom(name, args);
    default:
      throw new TrinoSqlError('FUNCTION_NOT_FOUND', `Function ${name} is not registered`);
  }
}

function evaluateUnaryMath(name: string, args: readonly TrinoValue[]): TrinoValue {
  requireArity(name, args, 1);
  if (args[0] === null) return null;
  const value = valueAsNumber(args[0]!);
  switch (name.toLowerCase()) {
    case 'acos': return Math.acos(value);
    case 'asin': return Math.asin(value);
    case 'atan': return Math.atan(value);
    case 'cbrt': return Math.cbrt(value);
    case 'cos': return trinoCos(value);
    case 'cosh': return Math.cosh(value);
    case 'degrees': return value * (180 / Math.PI);
    case 'exp': return trinoExp(value);
    case 'ln': return trinoLog(value);
    case 'log10': return trinoLog10(value);
    case 'log2': return trinoLog(value) / Math.LN2;
    case 'radians': return value * (Math.PI / 180);
    case 'sin': return trinoSin(value);
    case 'sinh': return Math.sinh(value);
    case 'sqrt': return Math.sqrt(value);
    case 'tan': return trinoTan(value);
    case 'tanh': return Math.tanh(value);
    default: throw new TrinoSqlError('FUNCTION_NOT_FOUND', `Function ${name} is not registered`);
  }
}

function evaluateBinaryMath(name: string, args: readonly TrinoValue[]): TrinoValue {
  requireArity(name, args, 2);
  if (args[0] === null || args[1] === null) return null;
  const left = valueAsNumber(args[0]!);
  const right = valueAsNumber(args[1]!);
  switch (name.toLowerCase()) {
    case 'atan2': return Math.atan2(left, right);
    case 'log': return trinoLog(right) / trinoLog(left);
    case 'pow':
    case 'power': return Math.pow(left, right);
    default: throw new TrinoSqlError('FUNCTION_NOT_FOUND', `Function ${name} is not registered`);
  }
}

function evaluateNumericRounding(name: string, value: TrinoValue, decimals: number): TrinoValue {
  const mode = name.toLowerCase() === 'truncate' ? 'truncate'
    : name.toLowerCase() === 'floor' ? 'floor' : 'ceiling';
  if (isNumberValue(value)) return roundNumberValue(value, mode, decimals);
  if (isDecimalValue(value)) return roundDecimalValue(value, mode, decimals);
  if (typeof value === 'bigint') {
    if (mode !== 'truncate' || decimals >= 0) return value;
    const shift = -decimals;
    return shift > 19 ? 0n : value / (10n ** BigInt(shift)) * (10n ** BigInt(shift));
  }
  if (typeof value === 'number') return roundDoubleAtScale(value, mode, decimals);
  throw new Error(`${name} requires a numeric value`);
}

function truncateNumeric(value: TrinoValue, decimals: number | undefined, inputType?: TrinoType): TrinoValue {
  if (typeof value === 'bigint') {
    value = decimalFromBigInt(value, integerDecimalPrecision(inputType ?? 'bigint') ?? 19);
  }
  if (isDecimalValue(value)) {
    if (decimals !== undefined) return roundDecimalValue(value, 'truncate', decimals);
    return createDecimalValue(value.unscaled / (10n ** BigInt(value.scale)), Math.max(1, value.precision - value.scale), 0);
  }
  if (isNumberValue(value)) return roundNumberValue(value, 'truncate', 0);
  if (typeof value === 'number') return Math.trunc(value);
  throw new Error('truncate requires a numeric value');
}

function roundNumberValue(value: NumberValue, mode: 'ceiling' | 'floor' | 'truncate', decimals: number): NumberValue {
  if ('special' in value || decimals < -16_384) return value;
  const shift = value.scale - decimals;
  if (shift <= 0) return value;
  if (shift > 202) {
    const adjustment = mode === 'ceiling' && value.unscaled > 0n ? 1n
      : mode === 'floor' && value.unscaled < 0n ? -1n : 0n;
    return numberFromParts(adjustment, decimals);
  }
  const divisor = 10n ** BigInt(shift);
  let quotient = value.unscaled / divisor;
  const remainder = value.unscaled % divisor;
  if (mode === 'ceiling' && remainder > 0n) quotient++;
  if (mode === 'floor' && remainder < 0n) quotient--;
  return numberFromParts(quotient, decimals);
}

function roundDecimalValue(value: DecimalValue, mode: 'ceiling' | 'floor' | 'truncate', decimals: number): DecimalValue {
  if (decimals === 0 && mode !== 'truncate') {
    const divisor = 10n ** BigInt(value.scale);
    let result = value.unscaled / divisor;
    const remainder = value.unscaled % divisor;
    if (mode === 'ceiling' && remainder > 0n) result++;
    if (mode === 'floor' && remainder < 0n) result--;
    const precision = Math.min(38, value.precision - value.scale + Math.min(value.scale, 1));
    return createDecimalValue(result, precision, 0);
  }
  const shift = value.scale - decimals;
  if (shift <= 0) return value;
  if (shift >= value.precision) {
    const adjustment = mode === 'ceiling' && value.unscaled > 0n ? 1n
      : mode === 'floor' && value.unscaled < 0n ? -1n : 0n;
    if (adjustment !== 0n) throw new Error('Decimal rounding requires a result within the declared precision');
    return createDecimalValue(0n, value.precision, value.scale);
  }
  const divisor = 10n ** BigInt(shift);
  let quotient = value.unscaled / divisor;
  const remainder = value.unscaled % divisor;
  if (mode === 'ceiling' && remainder > 0n) quotient++;
  if (mode === 'floor' && remainder < 0n) quotient--;
  return createDecimalValue(quotient * divisor, value.precision, value.scale);
}

function roundDoubleAtScale(value: number, mode: 'ceiling' | 'floor' | 'truncate', decimals: number): number {
  if (!Number.isFinite(value)) return value;
  const factor = 10 ** decimals;
  if (factor === 0) {
    if (mode === 'ceiling' && value > 0) return Number.POSITIVE_INFINITY;
    if (mode === 'floor' && value < 0) return Number.NEGATIVE_INFINITY;
    return value < 0 || Object.is(value, -0) ? -0 : 0;
  }
  if (!Number.isFinite(factor)) return value;
  const scaled = value * factor;
  if (!Number.isFinite(scaled)) return value;
  const rounded = mode === 'ceiling' ? Math.ceil(scaled)
    : mode === 'floor' ? Math.floor(scaled) : Math.trunc(scaled);
  return rounded / factor;
}

function numericSign(value: TrinoValue): TrinoValue {
  if (isNumberValue(value)) {
    if ('special' in value && value.special === 'NaN') return value;
    return numberFromParts(BigInt(Math.sign(numberToDouble(value))), 0);
  }
  if (isDecimalValue(value)) {
    const sign = value.unscaled < 0n ? -1n : value.unscaled > 0n ? 1n : 0n;
    return createDecimalValue(sign, 1, 0);
  }
  if (typeof value === 'bigint') return value < 0n ? -1n : value > 0n ? 1n : 0n;
  if (typeof value === 'number') return Math.sign(value);
  throw new Error('sign requires a numeric value');
}

function evaluateRandom(name: string, args: readonly TrinoValue[]): TrinoValue {
  if (args.length === 0) return Math.random();
  requireArityBetween(name, args, 1, 2);
  if (args.some((argument) => argument === null)) return null;
  const lower = args.length === 1 ? 0n : bigintFunctionArgument(name, args, 0);
  const upper = bigintFunctionArgument(name, args, args.length - 1);
  if (args.length === 1 && upper <= 0n) throw new Error(name + ' requires a positive bound');
  if (lower >= upper) throw new Error(name + ' requires the lower bound to be less than the upper bound');
  return lower + randomBigIntBelow(upper - lower);
}

function evaluateBaseConversion(name: string, args: readonly TrinoValue[]): TrinoValue {
  requireArity(name, args, 2);
  if (args[0] === null || args[1] === null) return null;
  const radix = integerFunctionArgument(name, args, 1);
  if (radix < 2 || radix > 36) throw new TrinoSqlError('INVALID_FUNCTION_ARGUMENT', 'Radix must be between 2 and 36');
  if (name.toLowerCase() === 'to_base') {
    const value = args[0];
    const integer = typeof value === 'bigint' ? value
      : typeof value === 'number' && Number.isSafeInteger(value) ? BigInt(value) : undefined;
    if (integer === undefined) throw new Error('to_base requires an integer value');
    return integer.toString(radix);
  }
  const value = stringFunctionArgument(name, args, 0);
  return parseBaseInteger(value, radix);
}

function parseBaseInteger(value: string, radix: number): bigint {
  const invalid = () => new TrinoSqlError('INVALID_FUNCTION_ARGUMENT', `Not a valid base-${radix} number: ${value}`);
  let index = 0;
  let sign = 1n;
  if (value[index] === '+' || value[index] === '-') {
    if (value[index] === '-') sign = -1n;
    index++;
  }
  if (index === value.length) throw invalid();
  let result = 0n;
  for (; index < value.length; index++) {
    const digit = javaRadixDigit(value.charCodeAt(index));
    if (digit < 0 || digit >= radix) throw invalid();
    result = result * BigInt(radix) + BigInt(digit);
  }
  result *= sign;
  if (result < -(1n << 63n) || result > (1n << 63n) - 1n) {
    throw invalid();
  }
  return result;
}

function javaRadixDigit(code: number): number {
  if (code >= 48 && code <= 57) return code - 48;
  if (code >= 65 && code <= 90) return code - 55;
  if (code >= 97 && code <= 122) return code - 87;
  if (code >= 0xff21 && code <= 0xff3a) return code - 0xff21 + 10;
  if (code >= 0xff41 && code <= 0xff5a) return code - 0xff41 + 10;
  if (!/\p{Decimal_Number}/u.test(String.fromCharCode(code))) return -1;
  let first = code;
  while (first > 0 && /\p{Decimal_Number}/u.test(String.fromCharCode(first - 1))) first--;
  return (code - first) % 10;
}

function evaluateWidthBucket(args: readonly TrinoValue[]): bigint | null {
  if (args.length !== 2 && args.length !== 4) {
    throw new Error('width_bucket requires either two or four arguments');
  }
  if (args.some((argument) => argument === null)) return null;
  const operand = valueAsNumber(args[0]!);
  if (Number.isNaN(operand)) throw new Error('width_bucket requires an operand other than NaN');
  if (args.length === 2) {
    const bins = args[1]!;
    if (!isArrayValue(bins) || bins.values.length === 0) {
      throw new Error('width_bucket requires a non-empty bins array');
    }
    const values = bins.values.map((value) => {
      if (value === null) throw new Error('width_bucket requires finite bin values');
      const bin = valueAsNumber(value);
      if (!Number.isFinite(bin)) throw new Error('width_bucket requires finite bin values');
      return bin;
    });
    for (let index = 1; index < values.length; index++) {
      if (values[index]! < values[index - 1]!) {
        throw new Error('width_bucket requires bins sorted in ascending order');
      }
    }
    let lower = 0;
    let upper = values.length;
    while (lower < upper) {
      const middle = Math.floor((lower + upper) / 2);
      if (operand < values[middle]!) upper = middle;
      else lower = middle + 1;
    }
    return BigInt(lower);
  }

  const firstBound = valueAsNumber(args[1]!);
  const secondBound = valueAsNumber(args[2]!);
  if (!Number.isFinite(firstBound) || !Number.isFinite(secondBound)) {
    throw new Error('width_bucket requires finite bounds');
  }
  if (firstBound === secondBound) throw new Error('width_bucket requires distinct bounds');
  const bucketCount = bigintFunctionArgument('width_bucket', args, 3);
  if (bucketCount <= 0n) throw new Error('width_bucket requires a positive bucket count');
  const maxBigint = (1n << 63n) - 1n;
  if (bucketCount > maxBigint) throw new Error('width_bucket requires a bucket count within BIGINT range');

  const lowerBound = Math.min(firstBound, secondBound);
  const upperBound = Math.max(firstBound, secondBound);
  let result: bigint;
  if (operand < lowerBound) {
    result = 0n;
  } else if (operand >= upperBound) {
    if (bucketCount === maxBigint) throw new Error('width_bucket requires a result within BIGINT range');
    result = bucketCount + 1n;
  } else {
    const calculated = Math.trunc(Number(bucketCount) * (operand - lowerBound) / (upperBound - lowerBound) + 1);
    result = BigInt(calculated);
    if (result < 1n) result = 1n;
    if (result > bucketCount) result = bucketCount;
  }
  if (firstBound > secondBound) result = bucketCount - result + 1n;
  if (result > maxBigint) throw new Error('width_bucket requires a result within BIGINT range');
  return result;
}

function randomBigIntBelow(upper: bigint): bigint {
  if (upper <= 0n) throw new Error('Random range must be positive');
  const bitLength = upper.toString(2).length;
  const mask = (1n << BigInt(bitLength)) - 1n;
  while (true) {
    let candidate = 0n;
    let remaining = bitLength;
    while (remaining > 0) {
      const bits = Math.min(remaining, 32);
      candidate = (candidate << BigInt(bits)) | BigInt(Math.floor(Math.random() * (2 ** bits)));
      remaining -= bits;
    }
    candidate &= mask;
    if (candidate < upper) return candidate;
  }
}

function evaluateJsonFunction(
  expression: Extract<Expression, { readonly kind: 'call' }>,
  evaluateArgument: (argument: Expression) => TrinoValue,
): TrinoValue {
  const specification = expression.jsonFunction;
  if (specification === undefined) throw new Error('SQL/JSON function metadata is missing');
  const inputExpression = expression.arguments[0];
  const pathExpression = expression.arguments[1];
  if (inputExpression === undefined || pathExpression === undefined) {
    throw new Error(`${expression.name} requires an input value and a path`);
  }
  const rawInput = evaluateArgument(inputExpression);
  if (rawInput === null) return null;
  const resultType = specification.returningType
    ?? (specification.kind === 'query' && isJsonValue(rawInput) ? 'json' : 'varchar');

  try {
    const input = sqlJsonFunctionInput(expression.name, rawInput, specification.formatInput, specification.inputEncoding);
    const pathValue = evaluateArgument(pathExpression);
    if (typeof pathValue !== 'string' && !isCharValue(pathValue)) throw new Error(`${expression.name} requires a VARCHAR path`);
    const pathText = stringFunctionArgument(expression.name, [pathValue], 0);
    const variables = new Map<string, JsonNode>();
    for (const passing of specification.passing) {
      const argument = expression.arguments[passing.argumentIndex];
      if (argument === undefined) throw new Error('SQL/JSON PASSING argument is missing');
      const value = evaluateArgument(argument);
      if (passing.formatJson) {
        variables.set(
          passing.name,
          sqlJsonFunctionInput(expression.name, value, true, passing.encoding).value,
        );
      } else {
        variables.set(passing.name, jsonValueFromSqlValue(value).value);
      }
    }
    const values = evaluateSqlJsonPath(input.value, pathText, variables);
    if (specification.kind === 'exists') {
      if (values.length > 0) return true;
      return applyJsonFunctionBehavior(
        expression,
        specification.onEmpty,
        { action: 'FALSE' },
        resultType,
        specification,
        evaluateArgument,
      );
    }
    if (values.length === 0) {
      return applyJsonFunctionBehavior(
        expression,
        specification.onEmpty,
        { action: 'NULL' },
        resultType,
        specification,
        evaluateArgument,
      );
    }
    if (specification.kind === 'value') {
      if (values.length !== 1 || values[0]!.kind === 'array' || values[0]!.kind === 'object') {
        throw new Error('JSON_VALUE path must return exactly one scalar item');
      }
      const scalar = values[0]!;
      if (scalar.kind === 'null') return null;
      if (resultType === 'varchar') return jsonNodeScalarText(scalar);
      const value: TrinoValue = scalar.kind === 'number'
        ? numberFromString(scalar.text)
        : scalar.kind === 'boolean' ? scalar.value : scalar.value;
      return castValue(value, resultType);
    }
    const resultNode = jsonQueryResult(values, specification);
    return jsonQueryOutput(resultNode, resultType, specification);
  } catch (error) {
    return applyJsonFunctionBehavior(
      expression,
      specification.onError,
      specification.kind === 'exists' ? { action: 'FALSE' } : { action: 'NULL' },
      resultType,
      specification,
      evaluateArgument,
      error instanceof Error ? error : new Error(String(error)),
    );
  }
}

function applyJsonFunctionBehavior(
  expression: Extract<Expression, { readonly kind: 'call' }>,
  behavior: JsonFunctionBehavior | undefined,
  fallback: JsonFunctionBehavior,
  resultType: TrinoType,
  specification: JsonFunctionSpecification,
  evaluateArgument: (argument: Expression) => TrinoValue,
  cause?: Error,
): TrinoValue {
  const selected = behavior ?? fallback;
  switch (selected.action) {
    case 'ERROR':
      throw cause ?? new Error(`${expression.name} encountered an empty result`);
    case 'TRUE':
      return true;
    case 'FALSE':
      return false;
    case 'NULL':
    case 'UNKNOWN':
      return null;
    case 'DEFAULT': {
      const index = selected.argumentIndex;
      const argument = index === undefined ? undefined : expression.arguments[index];
      if (argument === undefined) throw new Error(`${expression.name} DEFAULT expression is missing`);
      const value = evaluateArgument(argument);
      return value === null ? null : castValue(value, resultType);
    }
    case 'EMPTY ARRAY':
      return jsonQueryOutput({ kind: 'array', values: [] }, resultType, specification);
    case 'EMPTY OBJECT':
      return jsonQueryOutput({ kind: 'object', entries: [] }, resultType, specification);
  }
}

function jsonQueryResult(values: readonly JsonNode[], specification: JsonFunctionSpecification): JsonNode {
  const wrapper = specification.wrapper ?? 'WITHOUT';
  if (wrapper === 'UNCONDITIONAL') return { kind: 'array', values };
  if (wrapper === 'CONDITIONAL') {
    if (values.length === 1 && (values[0]!.kind === 'array' || values[0]!.kind === 'object')) return values[0]!;
    return { kind: 'array', values };
  }
  if (values.length !== 1) throw new Error('JSON_QUERY path must return exactly one item without an array wrapper');
  return values[0]!;
}

function jsonQueryOutput(value: JsonNode, resultType: TrinoType, specification: JsonFunctionSpecification): TrinoValue {
  if (specification.quotes === 'OMIT' && value.kind === 'string') {
    if (resultType === 'json') throw new Error('OMIT QUOTES requires a character or binary return type');
    return encodeJsonFunctionText(value.value, resultType, specification.outputEncoding);
  }
  if (resultType === 'json') return jsonValueFromNode(value);
  return encodeJsonFunctionText(jsonFormat(jsonValueFromNode(value)), resultType, specification.outputEncoding);
}

function encodeJsonFunctionText(text: string, resultType: TrinoType, encoding?: 'UTF8' | 'UTF16' | 'UTF32'): TrinoValue {
  if (isCharacterType(resultType)) return normalizeCharacterValue(text, resultType);
  if (resultType !== 'varbinary') throw new Error(`JSON_QUERY cannot return ${resultType}`);
  const selectedEncoding = encoding ?? 'UTF8';
  if (selectedEncoding === 'UTF8') return new Uint8Array(Buffer.from(text, 'utf8'));
  const codePoints = [...text].map((character) => character.codePointAt(0)!);
  const bytes: number[] = [];
  if (selectedEncoding === 'UTF16') {
    for (const codePoint of codePoints) {
      const units = codePoint <= 0xffff
        ? [codePoint]
        : [0xd800 + ((codePoint - 0x10000) >> 10), 0xdc00 + ((codePoint - 0x10000) & 0x3ff)];
      for (const unit of units) bytes.push(unit >> 8, unit & 0xff);
    }
  } else {
    for (const codePoint of codePoints) {
      bytes.push((codePoint >>> 24) & 0xff, (codePoint >>> 16) & 0xff, (codePoint >>> 8) & 0xff, codePoint & 0xff);
    }
  }
  return new Uint8Array(bytes);
}

function sqlJsonFunctionInput(
  name: string,
  value: TrinoValue,
  formatJson: boolean,
  encoding?: 'UTF8' | 'UTF16' | 'UTF32',
) {
  if (isJsonValue(value)) return value;
  if (typeof value === 'string') return parseJsonText(value);
  if (isCharValue(value)) return parseJsonText(trimCharPadding(value.value));
  if (value instanceof Uint8Array) {
    if (!formatJson) throw new Error(`${name} requires FORMAT JSON for VARBINARY input`);
    return parseJsonText(decodeJsonFunctionBytes(value, encoding ?? 'UTF8'));
  }
  throw new Error(`${name} requires a JSON, VARCHAR, or formatted VARBINARY value`);
}

function decodeJsonFunctionBytes(value: Uint8Array, encoding: 'UTF8' | 'UTF16' | 'UTF32'): string {
  if (encoding === 'UTF8') return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(value);
  if (encoding === 'UTF16') {
    const hasLittleEndianMark = value[0] === 0xff && value[1] === 0xfe;
    const hasBigEndianMark = value[0] === 0xfe && value[1] === 0xff;
    const bytes = hasLittleEndianMark || hasBigEndianMark ? value.subarray(2) : value;
    const littleEndian = hasLittleEndianMark;
    if (bytes.length % 2 !== 0) throw new Error('Invalid UTF16 JSON input length');
    let result = '';
    for (let index = 0; index < bytes.length; index += 2) {
      const first = bytes[index]!;
      const second = bytes[index + 1]!;
      result += String.fromCharCode(littleEndian ? first | (second << 8) : (first << 8) | second);
    }
    return result;
  }
  if (value.length % 4 !== 0) throw new Error('Invalid UTF32 JSON input length');
  let result = '';
  for (let index = 0; index < value.length; index += 4) {
    const codePoint = (value[index]! * 0x1000000) + (value[index + 1]! << 16) + (value[index + 2]! << 8) + value[index + 3]!;
    if (codePoint > 0x10ffff || (codePoint >= 0xd800 && codePoint <= 0xdfff)) {
      throw new Error('Invalid UTF32 JSON code point');
    }
    result += String.fromCodePoint(codePoint);
  }
  return result;
}

interface JsonTablePathGroup {
  readonly id: string;
  readonly pathName?: string;
  readonly path: string;
  readonly parentId?: string;
  readonly columns: readonly Exclude<JsonTableColumn, { readonly kind: 'nested' }>[];
  readonly children: readonly JsonTablePathGroup[];
}

interface JsonTableMatchedRow {
  readonly context: JsonNode;
  readonly values: ReadonlyMap<string, TrinoValue>;
}

export function evaluateJsonTableRows(
  specification: JsonTableReference,
  row: Row,
  context: QueryEvaluationContext = { queryStartTime: Date.now(), timeZone: 'UTC' },
): readonly (readonly TrinoValue[])[] {
  try {
    const rawInput = evaluate(specification.input, row, context);
    if (rawInput === null) return [];
    const input = sqlJsonFunctionInput('JSON_TABLE', rawInput, true, 'UTF8').value;
    const variables = new Map<string, JsonNode>();
    const variableNames = new Set<string>();
    for (const argument of specification.passing) {
      if (variableNames.has(argument.name)) throw new Error(`JSON_TABLE PASSING name ${argument.name} was specified more than once`);
      variableNames.add(argument.name);
      const value = evaluate(argument.expression, row, context);
      const json = argument.formatJson
        ? sqlJsonFunctionInput('JSON_TABLE', value, true, argument.encoding).value
        : jsonValueFromSqlValue(value).value;
      variables.set(argument.name, json);
    }

    const groups = createJsonTablePathGroups(specification);
    validateJsonTableColumns(specification.columns);
    const byId = new Map<string, JsonTablePathGroup>();
    const byName = new Map<string, JsonTablePathGroup>();
    const allGroups = flattenJsonTablePathGroups(groups);
    for (const group of allGroups) {
      byId.set(group.id, group);
      if (group.pathName !== undefined) {
        if (byName.has(group.pathName)) throw new Error(`JSON_TABLE path name ${group.pathName} was specified more than once`);
        byName.set(group.pathName, group);
      }
    }

    let evaluationPlan: JsonTablePlanNode;
    if (specification.plan?.kind === 'specific') {
      if (groups.pathName === undefined) throw new Error('JSON_TABLE specific PLAN requires a name for the root path');
      if (allGroups.some((group) => group.parentId !== undefined && group.pathName === undefined)) {
        throw new Error('JSON_TABLE specific PLAN requires a name for every nested path');
      }
      validateJsonTableSpecificPlan(specification.plan.node, groups, byName);
      evaluationPlan = specification.plan.node;
    } else {
      if (specification.plan?.kind === 'default'
        && allGroups.some((group) => group.parentId !== undefined && group.pathName === undefined)) {
        throw new Error('JSON_TABLE PLAN DEFAULT requires a name for every nested path');
      }
      const parentChild = specification.plan?.kind === 'default' ? specification.plan.parentChild : 'OUTER';
      const siblings = specification.plan?.kind === 'default' ? specification.plan.siblings : 'UNION';
      evaluationPlan = createJsonTableDefaultPlan(groups, parentChild, siblings);
    }

    const planNames = specification.plan?.kind === 'specific' ? byName : byId;
    const outputColumns = flattenJsonTableColumns(specification.columns);
    const result = evaluateJsonTablePlan(
      evaluationPlan,
      input,
      planNames,
      variables,
      row,
      context,
    );
    return result.map((matched) => outputColumns.map((column) => matched.values.get(column.name) ?? null));
  } catch (error) {
    if (specification.onError === 'EMPTY') return [];
    throw error;
  }
}

function createJsonTablePathGroups(specification: JsonTableReference): JsonTablePathGroup {
  let nextId = 0;
  const create = (
    path: string,
    pathName: string | undefined,
    columns: readonly JsonTableColumn[],
    parentId?: string,
  ): JsonTablePathGroup => {
    const id = `__json_table_path_${nextId++}`;
    const ownColumns = columns.filter((column): column is Exclude<JsonTableColumn, { readonly kind: 'nested' }> => column.kind !== 'nested');
    const children = columns
      .filter((column): column is Extract<JsonTableColumn, { readonly kind: 'nested' }> => column.kind === 'nested')
      .map((column) => create(column.path, column.pathName, column.columns, id));
    return {
      id,
      ...(pathName === undefined ? {} : { pathName }),
      path,
      ...(parentId === undefined ? {} : { parentId }),
      columns: ownColumns,
      children,
    };
  };
  return create(specification.path, specification.pathName, specification.columns);
}

function flattenJsonTablePathGroups(group: JsonTablePathGroup): readonly JsonTablePathGroup[] {
  return [group, ...group.children.flatMap(flattenJsonTablePathGroups)];
}

function flattenJsonTableColumns(columns: readonly JsonTableColumn[]): readonly Exclude<JsonTableColumn, { readonly kind: 'nested' }>[] {
  return columns.flatMap((column) => column.kind === 'nested'
    ? flattenJsonTableColumns(column.columns)
    : [column]);
}

function validateJsonTableColumns(columns: readonly JsonTableColumn[]): void {
  const names = flattenJsonTableColumns(columns).map((column) => normalizeName(column.name));
  if (new Set(names).size !== names.length) throw new Error('JSON_TABLE column names must be unique');
}

function validateJsonTableSpecificPlan(
  plan: JsonTablePlanNode,
  root: JsonTablePathGroup,
  byName: ReadonlyMap<string, JsonTablePathGroup>,
): void {
  const seen = new Set<string>();
  const visit = (node: JsonTablePlanNode, expectedParentId?: string): string | undefined => {
    if (node.kind === 'leaf') {
      const group = byName.get(node.pathName);
      if (group === undefined) throw new Error(`JSON_TABLE PLAN refers to unknown path ${node.pathName}`);
      if (group.parentId !== expectedParentId) throw new Error(`JSON_TABLE PLAN path ${node.pathName} is attached to the wrong parent`);
      if (seen.has(group.id)) throw new Error(`JSON_TABLE PLAN refers to path ${node.pathName} more than once`);
      seen.add(group.id);
      return group.id;
    }
    if (node.kind === 'parentChild') {
      const parent = visit(node.parent, expectedParentId);
      if (parent === undefined) throw new Error('JSON_TABLE PLAN parent path is missing');
      visit(node.child, parent);
      return parent;
    }
    for (const sibling of node.siblings) {
      visit(sibling, expectedParentId);
    }
    return undefined;
  };
  visit(plan);
  const groups = flattenJsonTablePathGroups(root);
  if (seen.size !== groups.length) {
    const missing = groups.find((group) => !seen.has(group.id));
    throw new Error(`JSON_TABLE PLAN is missing path ${missing?.pathName ?? missing?.id}`);
  }
}

function createJsonTableDefaultPlan(
  group: JsonTablePathGroup,
  parentChild: 'OUTER' | 'INNER',
  siblings: 'CROSS' | 'UNION',
): JsonTablePlanNode {
  const parent = { kind: 'leaf', pathName: group.id } as const;
  if (group.children.length === 0) return parent;
  const childPlans = group.children.map((child) => createJsonTableDefaultPlan(child, parentChild, siblings));
  const child = childPlans.length === 1
    ? childPlans[0]!
    : { kind: 'siblings', join: siblings, siblings: childPlans } as const;
  return { kind: 'parentChild', join: parentChild, parent, child } as never;
}

function evaluateJsonTablePlan(
  plan: JsonTablePlanNode,
  context: JsonNode,
  groups: ReadonlyMap<string, JsonTablePathGroup>,
  variables: ReadonlyMap<string, JsonNode>,
  row: Row,
  evaluationContext: QueryEvaluationContext,
): readonly JsonTableMatchedRow[] {
  if (plan.kind === 'leaf') {
    const group = groups.get(plan.pathName);
    if (group === undefined) throw new Error(`JSON_TABLE plan refers to unknown path ${plan.pathName}`);
    const matches = evaluateJsonTablePath(context, group.path, variables);
    return matches.map((match, index) => {
      const values = new Map<string, TrinoValue>();
      for (const column of group.columns) {
        values.set(column.name, column.kind === 'ordinality'
          ? BigInt(index + 1)
          : evaluateJsonTableValueColumn(column, match, variables, row, evaluationContext));
      }
      return { context: match, values };
    });
  }

  if (plan.kind === 'parentChild') {
    const parents = evaluateJsonTablePlan(plan.parent, context, groups, variables, row, evaluationContext);
    const rows: JsonTableMatchedRow[] = [];
    for (const parent of parents) {
      const children = evaluateJsonTablePlan(plan.child, parent.context, groups, variables, row, evaluationContext);
      if (children.length === 0) {
        if (plan.join === 'OUTER') rows.push(parent);
        continue;
      }
      for (const child of children) rows.push(mergeJsonTableRows(parent, child));
    }
    return rows;
  }

  const siblingRows = plan.siblings.map((sibling) => evaluateJsonTablePlan(sibling, context, groups, variables, row, evaluationContext));
  if (plan.join === 'UNION') return siblingRows.flat();
  let product: readonly JsonTableMatchedRow[] = [{ context, values: new Map() }];
  for (const rows of siblingRows) {
    product = product.flatMap((left) => rows.map((right) => mergeJsonTableRows(left, right)));
    if (product.length === 0) break;
  }
  return product;
}

function mergeJsonTableRows(left: JsonTableMatchedRow, right: JsonTableMatchedRow): JsonTableMatchedRow {
  return { context: right.context, values: new Map([...left.values, ...right.values]) };
}

function evaluateJsonTableValueColumn(
  column: JsonTableValueColumn,
  context: JsonNode,
  variables: ReadonlyMap<string, JsonNode>,
  row: Row,
  evaluationContext: QueryEvaluationContext,
): TrinoValue {
  try {
    const path = column.path ?? `lax $.${JSON.stringify(column.name)}`;
    const values = evaluateJsonTablePath(context, path, variables);
    if (values.length === 0) return applyJsonTableOnEmpty(column.onEmpty, column, row, evaluationContext);
    if (column.formatJson) {
      const queryValue = jsonTableQueryResult(values, column);
      return jsonTableFormatOutput(queryValue, column);
    }
    if (values.length !== 1) throw new Error('JSON_TABLE value column path must return exactly one item');
    const value = values[0]!;
    if (value.kind === 'null') return null;
    if (value.kind === 'array' || value.kind === 'object' || column.type === 'json') {
      return castValue(jsonValueFromNode(value), column.type);
    }
    const scalar: TrinoValue = value.kind === 'number'
      ? numberFromString(value.text)
      : value.kind === 'boolean' ? value.value : value.value;
    return castValue(scalar, column.type);
  } catch (error) {
    return applyJsonTableOnError(column.onError, column, row, error instanceof Error ? error : new Error(String(error)), evaluationContext);
  }
}

function applyJsonTableOnEmpty(
  behavior: JsonTableOnEmpty | undefined,
  column: JsonTableValueColumn,
  row: Row,
  evaluationContext: QueryEvaluationContext,
): TrinoValue {
  const selected = behavior ?? { action: 'NULL' as const };
  switch (selected.action) {
    case 'ERROR': throw new Error(`JSON_TABLE column ${column.name} encountered an empty path result`);
    case 'NULL': return null;
    case 'DEFAULT': {
      const value = evaluate(selected.expression, row, evaluationContext);
      return value === null ? null : castValue(value, column.type);
    }
    case 'EMPTY ARRAY': return jsonTableBehaviorOutput({ kind: 'array', values: [] }, column);
    case 'EMPTY OBJECT': return jsonTableBehaviorOutput({ kind: 'object', entries: [] }, column);
  }
}

function applyJsonTableOnError(
  behavior: JsonTableOnError | undefined,
  column: JsonTableValueColumn,
  row: Row,
  cause: Error,
  evaluationContext: QueryEvaluationContext,
): TrinoValue {
  const selected = behavior ?? { action: 'NULL' as const };
  switch (selected.action) {
    case 'ERROR': throw cause;
    case 'NULL': return null;
    case 'DEFAULT': {
      const value = evaluate(selected.expression, row, evaluationContext);
      return value === null ? null : castValue(value, column.type);
    }
  }
}

function jsonTableQueryResult(values: readonly JsonNode[], column: JsonTableValueColumn): JsonNode {
  const wrapper = column.wrapper ?? 'WITHOUT';
  if (wrapper === 'UNCONDITIONAL') return { kind: 'array', values };
  if (wrapper === 'CONDITIONAL') {
    if (values.length === 1 && (values[0]!.kind === 'array' || values[0]!.kind === 'object')) return values[0]!;
    return { kind: 'array', values };
  }
  if (values.length !== 1) throw new Error('JSON_TABLE value column requires one item without an array wrapper');
  return values[0]!;
}

function jsonTableBehaviorOutput(value: JsonNode, column: JsonTableValueColumn): TrinoValue {
  return column.formatJson
    ? jsonTableFormatOutput(value, column)
    : castValue(jsonValueFromNode(value), column.type);
}

function jsonTableFormatOutput(value: JsonNode, column: JsonTableValueColumn): TrinoValue {
  if (column.quotes === 'OMIT' && value.kind === 'string') {
    if (column.type === 'json') throw new Error('OMIT QUOTES requires a character or binary JSON_TABLE column');
    return encodeJsonFunctionText(value.value, column.type, column.encoding);
  }
  if (column.type === 'json') return jsonValueFromNode(value);
  if (isCharacterType(column.type) || column.type === 'varbinary') {
    return encodeJsonFunctionText(jsonFormat(jsonValueFromNode(value)), column.type, column.encoding);
  }
  return castValue(jsonValueFromNode(value), column.type);
}

function evaluateJsonTablePath(
  context: JsonNode,
  path: string,
  variables: ReadonlyMap<string, JsonNode>,
): readonly JsonNode[] {
  const trimmed = path.trim();
  const mode = /^(lax|strict)\s+/i.exec(trimmed);
  const prefix = mode?.[0] ?? 'lax ';
  const expression = mode === null ? trimmed : trimmed.slice(mode[0].length).trim();
  if (expression.startsWith('$') || expression.startsWith('@')) {
    return evaluateSqlJsonPath(context, trimmed, variables);
  }
  const accessor = expression.startsWith('.') || expression.startsWith('[') ? expression : `.${expression}`;
  return evaluateSqlJsonPath(context, `${prefix}$${accessor}`, variables);
}

function jsonFunctionType(
  expression: Extract<Expression, { readonly kind: 'call' }>,
  columns: readonly Column[],
  subqueryTypes: ReadonlyMap<string, TrinoType>,
): TrinoType {
  const specification = expression.jsonFunction;
  const input = expression.arguments[0];
  const path = expression.arguments[1];
  if (specification === undefined || input === undefined || path === undefined) return 'unknown';
  validateJsonFunctionInput(expression.name, input, specification, columns, subqueryTypes);
  if (path.kind !== 'literal' || typeof path.value !== 'string') {
    throw new Error(`${expression.name} requires a constant VARCHAR path`);
  }
  if (specification.kind === 'exists') return 'boolean';
  if (specification.kind === 'query') {
    const returningType = specification.returningType;
    if (returningType === undefined) {
      return expressionType(input, columns, subqueryTypes) === 'json' ? 'json' : 'varchar';
    }
    if (!isVarcharType(returningType) && returningType !== 'varbinary') {
      throw new Error(`JSON_QUERY RETURNING supports VARCHAR or VARBINARY, not ${returningType}`);
    }
    return returningType;
  }
  const returningType = specification.returningType ?? 'varchar';
  const supported = isCharacterType(returningType)
    || ['tinyint', 'smallint', 'integer', 'bigint', 'real', 'double', 'number', 'boolean', 'date'].includes(returningType)
    || decimalTypeParameters(returningType) !== undefined
    || isTemporalType(returningType);
  if (!supported) throw new Error(`JSON_VALUE does not support RETURNING ${returningType}`);
  return returningType;
}

function validateJsonFunctionInput(
  name: string,
  input: Expression,
  specification: JsonFunctionSpecification,
  columns: readonly Column[],
  subqueryTypes: ReadonlyMap<string, TrinoType>,
): void {
  const type = expressionType(input, columns, subqueryTypes);
  if (type === 'unknown' || type === 'json' || isCharacterType(type)) return;
  if (type === 'varbinary' && specification.formatInput) return;
  throw new Error(`${name} requires JSON or character input; VARBINARY input uses FORMAT JSON`);
}

function functionType(
  name: string,
  args: readonly Expression[],
  columns: readonly Column[],
  subqueryTypes: ReadonlyMap<string, TrinoType>,
): TrinoType {
  const normalizedName = name.toLowerCase();
  if (isColorFunction(normalizedName)) {
    return colorFunctionType(normalizedName, args.map((argument) => expressionType(argument, columns, subqueryTypes)));
  }
  if (isBingFunction(normalizedName)) {
    return bingFunctionType(normalizedName, args.map((argument) => expressionType(argument, columns, subqueryTypes)));
  }
  if (isSpatialFunction(normalizedName)) {
    return spatialFunctionType(normalizedName, args.map((argument) => expressionType(argument, columns, subqueryTypes)));
  }
  if (normalizedName === 'reduce_agg') {
    if (args.length !== 4) throw new TrinoSqlError('FUNCTION_NOT_FOUND', 'reduce_agg requires four arguments');
    const inputType = expressionType(args[0]!, columns, subqueryTypes);
    let stateType = expressionType(args[1]!, columns, subqueryTypes);
    if (parseComplexType(stateType) !== undefined) {
      throw new TrinoSqlError('NOT_SUPPORTED', `State type not supported for reduce_agg: ${stateType}`);
    }
    const lambdas = [args[2]!, args[3]!].map((argument) => {
      if (argument.kind !== 'call' || argument.lambdaParameters?.length !== 2 || argument.arguments.length !== 1) {
        throw new TrinoSqlError('INVALID_PARAMETER_USAGE', 'reduce_agg requires two-argument lambdas');
      }
      return argument as LambdaFunctionExpression;
    });
    for (let attempt = 0; attempt < 4; attempt++) {
      const inputResult = resolveLambdaResultType(lambdas[0]!, [stateType, inputType], columns, subqueryTypes);
      const combineResult = resolveLambdaResultType(lambdas[1]!, [stateType, stateType], columns, subqueryTypes);
      let common = commonResultType([stateType, inputResult, combineResult]);
      if (common === stateType) {
        const decimal = decimalTypeParameters(stateType);
        const temporal = temporalTypeParameters(stateType);
        const interval = intervalTypeParameters(stateType);
        if (parseComplexType(stateType) !== undefined || stateType === 'json' || stateType === 'number'
          || decimal !== undefined && decimal.precision > 18
          || temporal?.kind === 'timestamp' && temporal.precision > (temporal.withTimeZone ? 3 : 6)
          || temporal?.kind === 'time' && temporal.withTimeZone && temporal.precision > 9
          || interval?.family === 'dayTime' && interval.fractionalSecondPrecision > 6) {
          throw new TrinoSqlError('NOT_SUPPORTED', `State type not supported for reduce_agg: ${stateType}`);
        }
        return stateType;
      }
      if (attempt > 0 && isVarcharType(stateType) && isVarcharType(common)) common = 'varchar';
      stateType = common;
    }
    throw new TrinoSqlError('GENERIC_INTERNAL_ERROR', 'SignatureBinder.iterativeSolve does not converge after 4 iterations.');
  }
  if (normalizedName === 'geometric_mean') {
    const [type] = validateNumericFunctionCall(name, args, columns, subqueryTypes, 1, 1);
    if (type === 'number') throw new TrinoSqlError('FUNCTION_NOT_FOUND', 'No matching function for geometric_mean');
    return type === 'real' || type !== undefined && decimalTypeParameters(type) !== undefined ? 'real' : 'double';
  }
  if (normalizedName === 'listagg') {
    if (args.length !== 1) throw new TrinoSqlError('FUNCTION_NOT_FOUND', 'listagg requires one value');
    const type = expressionType(args[0]!, columns, subqueryTypes);
    if (type !== 'unknown' && !isVarcharType(type)) {
      throw new TrinoSqlError('TYPE_MISMATCH', 'listagg requires a VARCHAR value');
    }
    return 'varchar';
  }
  if (normalizedName === 'approx_percentile') {
    const types = args.map((argument) => expressionType(argument, columns, subqueryTypes));
    const valueType = types[0] ?? 'unknown';
    const percentileType = types.at(-1) ?? 'unknown';
    const percentileArray = parseComplexType(percentileType);
    const elementType = percentileArray?.kind === 'array' ? percentileArray.elementType : percentileType;
    if ((types.length !== 2 && types.length !== 3)
      || valueType !== 'unknown' && !isNumericTrinoType(valueType)
      || elementType !== 'unknown' && !isNumericTrinoType(elementType)
      || percentileArray !== undefined && percentileArray.kind !== 'array'
      || types.length === 3 && types[1] !== 'unknown' && !isNumericTrinoType(types[1]!)) {
      throw new TrinoSqlError('FUNCTION_NOT_FOUND', `No matching function for ${name}`);
    }
    const result = valueType === 'unknown' || isIntegerType(valueType) ? 'bigint'
      : valueType === 'double' || valueType === 'number' ? 'double' : 'real';
    return percentileArray?.kind === 'array' ? arrayType(result) : result;
  }
  if (normalizedName === 'numeric_histogram' || normalizedName === 'approx_most_frequent') {
    const types = args.map((argument) => expressionType(argument, columns, subqueryTypes));
    const integer = (type: TrinoType | undefined) => type === 'unknown' || type !== undefined && isIntegerType(type);
    const numeric = (type: TrinoType | undefined) => type === 'unknown' || type === 'real' || type === 'double'
      || type !== undefined && (isIntegerType(type) || decimalTypeParameters(type) !== undefined);
    if (normalizedName === 'numeric_histogram') {
      if ((types.length !== 2 && types.length !== 3) || !integer(types[0]) || !numeric(types[1])
        || types.length === 3 && !numeric(types[2])) {
        throw new TrinoSqlError('FUNCTION_NOT_FOUND', `No matching function for ${name}`);
      }
      const type = types[1] === 'double' ? 'double' : 'real';
      return mapType(type, type);
    }
    const value = types[1];
    if (types.length !== 3 || !integer(types[0]) || !integer(types[2])
      || value !== 'unknown' && (value === undefined || !isIntegerType(value) && !isCharacterType(value))) {
      throw new TrinoSqlError('FUNCTION_NOT_FOUND', `No matching function for ${name}`);
    }
    if (value === 'unknown') throw new TrinoSqlError('AMBIGUOUS_FUNCTION_CALL', 'Could not choose a best candidate for approx_most_frequent');
    return mapType(value !== undefined && isCharacterType(value) ? 'varchar' : 'bigint', 'bigint');
  }
  if (isSingleStatistic(normalizedName) || isPairedStatistic(normalizedName)) {
    const paired = isPairedStatistic(normalizedName);
    const types = args.map((argument) => expressionType(argument, columns, subqueryTypes));
    if (types.length !== (paired ? 2 : 1)
      || types.some((type) => type !== 'unknown' && !isNumericTrinoType(type))) {
      throw new TrinoSqlError('FUNCTION_NOT_FOUND', `No matching function for ${name}`);
    }
    if (!paired || types.includes('double') || types.includes('number')) return 'double';
    return 'real';
  }
  const binaryType = binaryFunctionType(
    name,
    args.map((argument) => argument.kind === 'call' && argument.lambdaParameters !== undefined
      ? 'unknown'
      : expressionType(argument, columns, subqueryTypes)),
  );
  if (binaryType !== undefined) return binaryType;
  if (isUrlFunction(normalizedName)) {
    return urlFunctionType(normalizedName, args.map((argument) => expressionType(argument, columns, subqueryTypes)));
  }
  if (isTextFunction(normalizedName)) {
    return textFunctionType(normalizedName, args.map((argument) => expressionType(argument, columns, subqueryTypes)));
  }
  if (normalizedName === 'format' || normalizedName === 'format_number') {
    return formatFunctionType(normalizedName, args.map((argument) => expressionType(argument, columns, subqueryTypes)));
  }
  switch (name.toLowerCase()) {
    case 'current_groups':
      if (args.length !== 0) throw new TrinoSqlError('FUNCTION_NOT_FOUND', 'No matching function for current_groups');
      return arrayType('varchar');
    case 'current_catalog':
    case 'current_path':
    case 'current_schema':
    case 'current_user':
    case 'current_role':
      if (args.length !== 0) throw new Error(`${name} does not accept arguments`);
      return 'varchar';
    case 'current_date':
      if (args.length !== 0) throw new Error(`${name} does not accept arguments`);
      return 'date';
    case 'current_time':
    case 'localtime': {
      if (args.length > 1) throw new Error(`${name} accepts at most one precision argument`);
      const precision = temporalPrecisionExpression(name, args, 3);
      return temporalType('time', precision, name.toLowerCase() === 'current_time');
    }
    case 'current_timestamp':
    case 'localtimestamp': {
      if (args.length > 1) throw new Error(`${name} accepts at most one precision argument`);
      const precision = temporalPrecisionExpression(name, args, 3);
      return temporalType('timestamp', precision, name.toLowerCase() === 'current_timestamp');
    }
    case 'now':
      if (args.length !== 0) throw new Error('now does not accept arguments');
      return temporalType('timestamp', 3, true);
    case 'current_timezone':
      if (args.length !== 0) throw new Error('current_timezone does not accept arguments');
      return 'varchar';
    case 'date':
      if (args.length !== 1) throw new Error(`${name} requires one argument`);
      return 'date';
    case 'date_add':
    case 'date_trunc': {
      const add = name.toLowerCase() === 'date_add';
      if (args.length !== (add ? 3 : 2)) throw new Error(`${name} requires ${add ? 'three' : 'two'} arguments`);
      validateStringArguments(name, args, [0], columns, subqueryTypes);
      if (add) validateIntegerFunctionArguments(name, args, [1], columns, subqueryTypes);
      const valueType = expressionType(args[add ? 2 : 1]!, columns, subqueryTypes);
      if (valueType === 'unknown') return 'unknown';
      if (temporalTypeParameters(valueType) === undefined) {
        throw new Error(`${name} requires a DATE, TIME, or TIMESTAMP value`);
      }
      return valueType;
    }
    case 'date_diff': {
      if (args.length !== 3) throw new Error(`${name} requires three arguments`);
      validateStringArguments(name, args, [0], columns, subqueryTypes);
      const temporalTypes = args.slice(1).map((argument) => expressionType(argument, columns, subqueryTypes))
        .filter((type) => type !== 'unknown');
      if (temporalTypes.length > 0 && commonTemporalType(temporalTypes) === undefined) {
        throw new Error('date_diff requires DATE, TIME, or TIMESTAMP values of the same temporal kind and time zone type');
      }
      return 'bigint';
    }
    case 'last_day_of_month': {
      if (args.length !== 1) throw new Error(`${name} requires one argument`);
      const valueType = expressionType(args[0]!, columns, subqueryTypes);
      const parameters = temporalTypeParameters(valueType);
      if (valueType !== 'unknown'
        && (parameters === undefined || parameters.kind === 'time')) {
        throw new Error(`${name} requires a DATE or TIMESTAMP value`);
      }
      return 'date';
    }
    case 'from_iso8601_date':
      if (args.length !== 1) throw new Error(`${name} requires one argument`);
      validateStringArguments(name, args, [0], columns, subqueryTypes);
      return 'date';
    case 'from_iso8601_timestamp':
      if (args.length !== 1) throw new Error(`${name} requires one argument`);
      validateStringArguments(name, args, [0], columns, subqueryTypes);
      return temporalType('timestamp', 3, true);
    case 'from_iso8601_timestamp_nanos':
      if (args.length !== 1) throw new Error(`${name} requires one argument`);
      validateStringArguments(name, args, [0], columns, subqueryTypes);
      return temporalType('timestamp', 9, true);
    case 'from_unixtime': {
      if (args.length < 1 || args.length > 3) throw new Error(`${name} requires one, two, or three arguments`);
      validateNumericFunctionCall(name, args.slice(0, 1), columns, subqueryTypes, 1, 1);
      if (args.length === 2) validateStringArguments(name, args, [1], columns, subqueryTypes);
      if (args.length === 3) validateIntegerFunctionArguments(name, args, [1, 2], columns, subqueryTypes);
      return temporalType('timestamp', 3, true);
    }
    case 'normal_cdf':
    case 'inverse_normal_cdf':
    case 'beta_cdf':
    case 'inverse_beta_cdf':
    case 't_cdf':
    case 't_pdf':
    case 'wilson_interval_lower':
    case 'wilson_interval_upper': {
      const types = args.map((argument) => expressionType(argument, columns, subqueryTypes));
      const wilson = normalizedName.startsWith('wilson_');
      const arity = normalizedName.startsWith('t_') ? 2 : 3;
      if (types.length !== arity || types.some((type, index) => type !== 'unknown'
        && (wilson && index < 2 ? !isIntegerType(type) : type === 'number' || !isNumericTrinoType(type)))) {
        throw new TrinoSqlError('FUNCTION_NOT_FOUND', `No matching function for ${name}`);
      }
      return 'double';
    }
    case 'parse_duration':
      if (args.length !== 1) throw new Error(`${name} requires one argument`);
      validateStringArguments(name, args, [0], columns, subqueryTypes);
      return intervalTypeFromParts('day', 'second', 9, 6);
    case 'parse_data_size':
    case 'parse_presto_data_size': {
      const type = args[0] === undefined ? undefined : expressionType(args[0], columns, subqueryTypes);
      if (args.length !== 1 || type !== 'unknown' && (type === undefined || !isCharacterType(type))) {
        throw new TrinoSqlError('FUNCTION_NOT_FOUND', `No matching function for ${name}`);
      }
      return decimalType(38, 0);
    }
    case 'human_readable_seconds':
      validateNumericFunctionCall(name, args, columns, subqueryTypes, 1, 1);
      return 'varchar';
    case 'date_format': {
      if (args.length !== 2) throw new Error(`${name} requires two arguments`);
      const valueType = expressionType(args[0]!, columns, subqueryTypes);
      const parameters = temporalTypeParameters(valueType);
      if (valueType !== 'unknown' && parameters?.kind !== 'timestamp') {
        throw new Error(`${name} requires a TIMESTAMP value`);
      }
      validateStringArguments(name, args, [1], columns, subqueryTypes);
      return 'varchar';
    }
    case 'date_parse':
      if (args.length !== 2) throw new Error(`${name} requires two arguments`);
      validateStringArguments(name, args, [0, 1], columns, subqueryTypes);
      return temporalType('timestamp', 3);
    case 'format_datetime': {
      if (args.length !== 2) throw new Error(`${name} requires two arguments`);
      const valueType = expressionType(args[0]!, columns, subqueryTypes);
      const parameters = temporalTypeParameters(valueType);
      if (valueType !== 'unknown' && parameters?.kind !== 'timestamp') {
        throw new Error(`${name} requires a TIMESTAMP value`);
      }
      validateStringArguments(name, args, [1], columns, subqueryTypes);
      return 'varchar';
    }
    case 'parse_datetime':
      if (args.length !== 2) throw new Error(`${name} requires two arguments`);
      validateStringArguments(name, args, [0, 1], columns, subqueryTypes);
      return temporalType('timestamp', 3, true);
    case 'from_unixtime_nanos': {
      if (args.length !== 1) throw new Error(`${name} requires one argument`);
      const valueType = validateNumericFunctionCall(name, args, columns, subqueryTypes, 1, 1)[0]!;
      if (valueType !== 'unknown' && !isExactNumericType(valueType)) {
        throw new Error(`${name} requires an exact numeric argument`);
      }
      return temporalType('timestamp', 9, true);
    }
    case 'to_unixtime': {
      if (args.length !== 1) throw new Error(`${name} requires one argument`);
      const valueType = expressionType(args[0]!, columns, subqueryTypes);
      const parameters = temporalTypeParameters(valueType);
      if (valueType !== 'unknown' && (parameters?.kind !== 'timestamp' || !parameters.withTimeZone)) {
        throw new Error(`${name} requires a TIMESTAMP WITH TIME ZONE value`);
      }
      return 'double';
    }
    case 'to_iso8601': {
      if (args.length !== 1) throw new Error(`${name} requires one argument`);
      const valueType = expressionType(args[0]!, columns, subqueryTypes);
      const parameters = temporalTypeParameters(valueType);
      if (valueType !== 'unknown' && (parameters === undefined || parameters.kind === 'time')) {
        throw new Error(`${name} requires a DATE or TIMESTAMP value`);
      }
      if (parameters === undefined) return 'varchar';
      if (parameters.kind === 'date') return varcharType(16);
      return varcharType((parameters.withTimeZone ? 28 : 22) + (parameters.precision === 0 ? 0 : parameters.precision + 1));
    }
    case '__at_time_zone__': {
      if (args.length !== 2) throw new Error('AT TIME ZONE requires two arguments');
      const valueType = expressionType(args[0]!, columns, subqueryTypes);
      const parameters = temporalTypeParameters(valueType);
      if (parameters === undefined
        || !(parameters.kind === 'timestamp' || parameters.kind === 'time' && parameters.withTimeZone)) {
        throw new Error('AT TIME ZONE requires a TIMESTAMP or TIME WITH TIME ZONE value');
      }
      const zoneType = expressionType(args[1]!, columns, subqueryTypes);
      const zoneInterval = intervalTypeParameters(zoneType);
      if (zoneType !== 'unknown' && !isCharacterType(zoneType) && zoneInterval === undefined) {
        throw new Error('AT TIME ZONE requires a VARCHAR or day-time INTERVAL zone');
      }
      if (zoneInterval !== undefined && zoneInterval.family !== 'dayTime') {
        throw new Error('AT TIME ZONE requires a day-time INTERVAL zone');
      }
      return temporalType(parameters.kind, parameters.precision, true);
    }
    case '__at_local__': {
      if (args.length !== 1) throw new Error('AT LOCAL requires one argument');
      const valueType = expressionType(args[0]!, columns, subqueryTypes);
      const parameters = temporalTypeParameters(valueType);
      if (parameters === undefined
        || !(parameters.kind === 'timestamp' || parameters.kind === 'time' && parameters.withTimeZone)) {
        throw new Error('AT LOCAL requires a TIMESTAMP or TIME WITH TIME ZONE value');
      }
      return temporalType(parameters.kind, parameters.precision, true);
    }
    case '__overlaps__': {
      if (args.length !== 2) throw new Error('OVERLAPS requires two period arguments');
      for (const argument of args) {
        const period = parseComplexType(expressionType(argument, columns, subqueryTypes));
        if (period?.kind !== 'row' || period.fields.length !== 2) {
          throw new Error('OVERLAPS requires each period to be a two-field ROW value');
        }
        const startType = period.fields[0]!.type;
        const endpointType = period.fields[1]!.type;
        const startParameters = temporalTypeParameters(startType);
        const endpointParameters = temporalTypeParameters(endpointType);
        const endpointInterval = intervalTypeParameters(endpointType);
        if (startType !== 'unknown' && startParameters === undefined) {
          throw new Error('OVERLAPS period starts must be datetime values');
        }
        if (endpointType !== 'unknown' && endpointParameters === undefined && endpointInterval === undefined) {
          throw new Error('OVERLAPS period endpoints must be datetime values or an interval');
        }
        if (startParameters !== undefined && endpointParameters !== undefined
          && commonTemporalType([startType, endpointType]) === undefined) {
          throw new Error('OVERLAPS period endpoints must have compatible datetime types');
        }
        if (startParameters?.kind === 'time' && endpointInterval?.family === 'yearMonth') {
          throw new Error('OVERLAPS cannot apply a year-month interval to TIME');
        }
      }
      return 'boolean';
    }
    case 'at_timezone': {
      if (args.length !== 2) throw new Error(`${name} requires two arguments`);
      const valueType = expressionType(args[0]!, columns, subqueryTypes);
      const parameters = temporalTypeParameters(valueType);
      if (parameters === undefined || !parameters.withTimeZone
        || (parameters.kind !== 'timestamp' && parameters.kind !== 'time')) {
        throw new Error(`${name} requires a TIMESTAMP or TIME WITH TIME ZONE value`);
      }
      validateStringArguments(name, args, [1], columns, subqueryTypes);
      return temporalType(parameters.kind, parameters.precision, true);
    }
    case 'with_timezone': {
      if (args.length !== 2) throw new Error(`${name} requires two arguments`);
      const valueType = expressionType(args[0]!, columns, subqueryTypes);
      const parameters = temporalTypeParameters(valueType);
      if (parameters === undefined || parameters.kind !== 'timestamp' || parameters.withTimeZone) {
        throw new Error(`${name} requires a TIMESTAMP without time zone`);
      }
      validateStringArguments(name, args, [1], columns, subqueryTypes);
      return temporalType('timestamp', parameters.precision, true);
    }
    case 'timezone': {
      if (args.length !== 1) throw new Error(`${name} requires one argument`);
      const valueType = expressionType(args[0]!, columns, subqueryTypes);
      const parameters = temporalTypeParameters(valueType);
      if (parameters === undefined || !parameters.withTimeZone
        || (parameters.kind !== 'timestamp' && parameters.kind !== 'time')) {
        throw new Error(`${name} requires a TIMESTAMP or TIME WITH TIME ZONE value`);
      }
      return 'varchar';
    }
    case 'if': {
      if (args.length !== 2 && args.length !== 3) throw new Error('if requires two or three arguments');
      const condition = expressionType(args[0]!, columns, subqueryTypes);
      if (condition !== 'unknown' && condition !== 'boolean') throw new Error('if condition must be BOOLEAN');
      return commonResultType(args.slice(1).map((argument) => expressionType(argument, columns, subqueryTypes)));
    }
    case 'nullif': {
      if (args.length !== 2 || args[0] === undefined || args[1] === undefined) {
        throw new Error('nullif requires two arguments');
      }
      const firstType = expressionType(args[0], columns, subqueryTypes);
      const secondType = expressionType(args[1], columns, subqueryTypes);
      assertNumberCompatibility(firstType, secondType, 'NULLIF');
      return firstType;
    }
    case 'greatest':
    case 'least': {
      if (args.length < 2) throw new Error(`${name} requires at least two arguments`);
      const types = args.map((argument) => expressionType(argument, columns, subqueryTypes));
      const firstType = types[0] ?? 'unknown';
      for (const type of types.slice(1)) assertNumberCompatibility(firstType, type, name.toUpperCase());
      const result = commonResultType(types);
      if (result === 'json' || parseComplexType(result) !== undefined) {
        throw new Error(`${name} requires orderable values`);
      }
      return result;
    }
    case 'grouping':
      return args.length <= 31 ? 'integer' : 'bigint';
    case 'acos':
    case 'asin':
    case 'atan':
    case 'cbrt':
    case 'cos':
    case 'cosh':
    case 'degrees':
    case 'exp':
    case 'ln':
    case 'log10':
    case 'log2':
    case 'radians':
    case 'sin':
    case 'sinh':
    case 'sqrt':
    case 'tan':
    case 'tanh':
      validateNumericFunctionCall(name, args, columns, subqueryTypes, 1, 1);
      return 'double';
    case 'atan2':
    case 'log':
    case 'pow':
    case 'power':
      validateNumericFunctionCall(name, args, columns, subqueryTypes, 2, 2);
      return 'double';
    case 'ceil':
    case 'ceiling':
    case 'floor':
    case 'sign': {
      const types = validateNumericFunctionCall(name, args, columns, subqueryTypes, 1, 1);
      if (types[0] === 'unknown') return 'tinyint';
      if (name.toLowerCase() === 'sign' && decimalTypeParameters(types[0]!) !== undefined) return decimalType(1, 0);
      if (name.toLowerCase() !== 'sign' && types[0] !== undefined) {
        const decimal = decimalTypeParameters(types[0]);
        if (decimal !== undefined) {
          return decimalType(
            Math.min(38, decimal.precision - decimal.scale + Math.min(decimal.scale, 1)),
            0,
          );
        }
      }
      return types[0] ?? 'unknown';
    }
    case 'truncate': {
      const types = validateNumericFunctionCall(name, args, columns, subqueryTypes, 1, 2);
      validateRoundingScale(name, types[1]);
      const input = types[0]!;
      if (input === 'unknown') return decimalType(1, 0);
      const decimal = decimalTypeParameters(input);
      const precision = decimal?.precision ?? integerDecimalPrecision(input);
      if (precision !== undefined) {
        const scale = decimal?.scale ?? 0;
        return args.length === 1 ? decimalType(Math.max(1, precision - scale), 0) : decimalType(precision, scale);
      }
      if (args.length === 2) throw new TrinoSqlError('FUNCTION_NOT_FOUND', 'truncate with a scale requires a decimal value');
      return input;
    }
    case 'e':
    case 'pi':
    case 'infinity':
    case 'nan':
      validateNumericFunctionCall(name, args, columns, subqueryTypes, 0, 0);
      return 'double';
    case 'is_finite':
    case 'is_infinite':
    case 'is_nan':
      validateNumericFunctionCall(name, args, columns, subqueryTypes, 1, 1);
      return 'boolean';
    case 'random':
    case 'rand': {
      if (args.length > 2) throw new Error(name + ' requires zero, one, or two arguments');
      const types = args.map((argument) => expressionType(argument, columns, subqueryTypes));
      if (types.length === 0) return 'double';
      for (const type of types) {
        if (type !== 'unknown' && !isIntegerType(type)) {
          throw new Error('Function ' + name + ' requires INTEGER or BIGINT bounds');
        }
      }
      if (types.length === 1) return types[0] ?? 'unknown';
      const known = types.filter((type) => type !== 'unknown');
      if (known.length === 0) return 'unknown';
      const result = commonNumericType(known);
      if (result === undefined || !isIntegerType(result)) {
        throw new Error('Function ' + name + ' requires INTEGER or BIGINT bounds');
      }
      return result;
    }
    case 'bit_count':
      if (args.length !== 2) throw new Error(`${name} requires two arguments`);
      validateIntegerFunctionArguments(name, args, [0, 1], columns, subqueryTypes);
      return 'bigint';
    case 'bitwise_and':
    case 'bitwise_or':
    case 'bitwise_xor':
      if (args.length !== 2) throw new Error(`${name} requires two arguments`);
      validateIntegerFunctionArguments(name, args, [0, 1], columns, subqueryTypes);
      return 'bigint';
    case 'bitwise_not':
      if (args.length !== 1) throw new Error(`${name} requires one argument`);
      validateIntegerFunctionArguments(name, args, [0], columns, subqueryTypes);
      return 'bigint';
    case 'bitwise_left_shift':
    case 'bitwise_right_shift':
    case 'bitwise_right_shift_arithmetic': {
      if (args.length !== 2) throw new Error(`${name} requires two arguments`);
      validateIntegerFunctionArguments(name, args, [0, 1], columns, subqueryTypes);
      const valueType = args[0] === undefined ? 'unknown' : expressionType(args[0], columns, subqueryTypes);
      const resultType: IntegerTrinoType = valueType !== 'unknown' && isIntegerType(valueType)
        ? valueType
        : 'bigint';
      const valueExpression = args[0];
      if (valueExpression !== undefined) bitwiseShiftInputTypes.set(valueExpression, resultType);
      return resultType;
    }
    case 'from_base':
      if (args.length !== 2) throw new Error(name + ' requires two arguments');
      validateStringArguments(name, args, [0], columns, subqueryTypes);
      validateIntegerFunctionArguments(name, args, [1], columns, subqueryTypes);
      return 'bigint';
    case 'to_base':
      if (args.length !== 2) throw new Error(name + ' requires two arguments');
      validateIntegerFunctionArguments(name, args, [0, 1], columns, subqueryTypes);
      return varcharType(64);
    case 'width_bucket': {
      if (args.length === 4) {
        validateNumericFunctionCall(name, args.slice(0, 3), columns, subqueryTypes, 3, 3);
        validateIntegerFunctionArguments(name, args, [3], columns, subqueryTypes);
        return 'bigint';
      }
      if (args.length === 2) {
        validateNumericFunctionCall(name, args.slice(0, 1), columns, subqueryTypes, 1, 1);
        const binsType = expressionType(args[1]!, columns, subqueryTypes);
        if (binsType !== 'unknown') {
          const bins = parseComplexType(binsType);
          if (bins?.kind !== 'array' || (bins.elementType !== 'unknown' && !isNumericTrinoType(bins.elementType))) {
            throw new Error('Function width_bucket requires an ARRAY of numeric values');
          }
        }
        return 'bigint';
      }
      throw new Error(name + ' requires either two or four arguments');
    }
    case 'transform':
    case 'filter':
    case 'any_match':
    case 'all_match':
    case 'none_match': {
      if (args.length !== 2) throw new Error(`${name} requires 2 arguments`);
      const inputType = expressionType(args[0]!, columns, subqueryTypes);
      const input = parseComplexType(inputType);
      if (input?.kind !== 'array') throw new Error(`${name} requires an ARRAY argument`);
      const lambda = requireLambdaExpression(name, args[1]!, 1);
      const resultType = resolveLambdaResultType(lambda, [input.elementType], columns, subqueryTypes);
      if (['filter', 'any_match', 'all_match', 'none_match'].includes(name.toLowerCase())
        && resultType !== 'unknown' && resultType !== 'boolean') {
        throw new Error(`${name} lambda must return BOOLEAN`);
      }
      return name.toLowerCase() === 'transform' ? arrayType(resultType)
        : name.toLowerCase() === 'filter' ? inputType : 'boolean';
    }
    case 'reduce': {
      if (args.length !== 4) throw new Error(`${name} requires 4 arguments`);
      const inputType = expressionType(args[0]!, columns, subqueryTypes);
      const input = parseComplexType(inputType);
      if (input?.kind !== 'array') throw new Error('reduce requires an ARRAY argument');
      let stateType = expressionType(args[1]!, columns, subqueryTypes);
      const inputFunction = requireLambdaExpression(name, args[2]!, 2);
      let inputFunctionType = resolveLambdaResultType(
        inputFunction,
        [stateType, input.elementType],
        columns,
        subqueryTypes,
      );
      for (let attempt = 0; attempt < 8; attempt++) {
        const commonStateType = commonResultType([stateType, inputFunctionType]);
        if (commonStateType === stateType) break;
        stateType = commonStateType;
        inputFunctionType = resolveLambdaResultType(
          inputFunction,
          [stateType, input.elementType],
          columns,
          subqueryTypes,
        );
      }
      if (commonResultType([stateType, inputFunctionType]) !== stateType) {
        throw new Error('reduce input lambda must return a value coercible to the state type');
      }
      inputFunction.lambdaParameterTypes = [stateType, input.elementType];
      const outputFunction = requireLambdaExpression(name, args[3]!, 1);
      return resolveLambdaResultType(outputFunction, [stateType], columns, subqueryTypes);
    }
    case 'sequence': {
      if (args.length !== 2 && args.length !== 3) throw new Error(`${name} requires 2 or 3 arguments`);
      const endpointTypes = args.slice(0, 2).map((argument) => expressionType(argument, columns, subqueryTypes));
      const knownEndpointTypes = endpointTypes.filter((type) => type !== 'unknown');
      if (knownEndpointTypes.length === 0 || knownEndpointTypes.every(isIntegerType)) {
        validateIntegerFunctionArguments(name, args, args.map((_argument, index) => index), columns, subqueryTypes);
        return arrayType('bigint');
      }
      const dateEndpoints = knownEndpointTypes.every((type) => type === 'date');
      const temporal = commonTemporalType(knownEndpointTypes);
      const temporalParameters = temporal === undefined ? undefined : temporalTypeParameters(temporal);
      if (dateEndpoints) {
        if (args.length === 3) {
          const stepType = expressionType(args[2]!, columns, subqueryTypes);
          if (stepType !== 'unknown' && !isIntervalType(stepType)) {
            throw new Error(`${name} requires an INTERVAL step for DATE values`);
          }
        }
        return arrayType('date');
      }
      if (temporalParameters?.kind === 'timestamp') {
        if (args.length !== 3) throw new Error(`${name} requires an INTERVAL step for TIMESTAMP values`);
        const stepType = expressionType(args[2]!, columns, subqueryTypes);
        if (stepType !== 'unknown' && !isIntervalType(stepType)) {
          throw new Error(`${name} requires an INTERVAL step for TIMESTAMP values`);
        }
        const stepParameters = stepType === 'unknown' ? undefined : intervalTypeParameters(stepType);
        const resultType = temporalType(
          'timestamp',
          Math.max(temporalParameters.precision, stepParameters?.fractionalSecondPrecision ?? 0, 3),
          temporalParameters.withTimeZone,
        );
        return arrayType(resultType);
      }
      throw new Error(`${name} requires integer, DATE, or compatible TIMESTAMP endpoints`);
    }
    case 'repeat': {
      if (args.length !== 2) throw new Error(`${name} requires 2 arguments`);
      validateIntegerFunctionArguments(name, args, [1], columns, subqueryTypes);
      return arrayType(expressionType(args[0]!, columns, subqueryTypes));
    }
    case 'ngrams':
    case 'combinations': {
      if (args.length !== 2) throw new Error(`${name} requires 2 arguments`);
      const inputType = expressionType(args[0]!, columns, subqueryTypes);
      const input = parseComplexType(inputType);
      if (inputType !== 'unknown' && input?.kind !== 'array') {
        throw new Error(`${name} requires an ARRAY argument`);
      }
      validateIntegerFunctionArguments(name, args, [1], columns, subqueryTypes);
      const elementType = input?.kind === 'array' ? input.elementType : 'unknown';
      return arrayType(arrayType(elementType));
    }
    case 'shuffle': {
      if (args.length !== 1) throw new Error(`${name} requires 1 argument`);
      const inputType = expressionType(args[0]!, columns, subqueryTypes);
      if (inputType !== 'unknown' && parseComplexType(inputType)?.kind !== 'array') {
        throw new Error(`${name} requires an ARRAY argument`);
      }
      return inputType === 'unknown' ? arrayType('unknown') : inputType;
    }
    case 'dot_product':
    case 'euclidean_distance':
    case 'cosine_similarity':
    case 'cosine_distance': {
      if (args.length !== 2) throw new Error(`${name} requires 2 arguments`);
      const inputTypes = args.map((argument) => expressionType(argument, columns, subqueryTypes));
      const arrays = inputTypes.map((inputType) => parseComplexType(inputType));
      if (arrays.some((array, index) => array?.kind !== 'array' && inputTypes[index] !== 'unknown')) {
        throw new Error(`${name} requires ARRAY(DOUBLE) arguments`);
      }
      for (const array of arrays) {
        if (array?.kind === 'array' && array.elementType !== 'unknown' && !isNumericTrinoType(array.elementType)) {
          throw new Error(`${name} requires ARRAY(DOUBLE) arguments`);
        }
      }
      return 'double';
    }
    case 'array_distinct': {
      if (args.length !== 1) throw new Error(`${name} requires 1 argument`);
      const inputType = expressionType(args[0]!, columns, subqueryTypes);
      const input = parseComplexType(inputType);
      if (inputType === 'unknown') return arrayType('unknown');
      if (input?.kind !== 'array') throw new Error(`${name} requires an ARRAY argument`);
      requireComparableFunctionType(name, input.elementType);
      return inputType;
    }
    case 'array_intersect':
    case 'array_union':
    case 'array_except': {
      if (args.length !== 2) throw new Error(`${name} requires 2 arguments`);
      const inputTypes = args.map((argument) => expressionType(argument, columns, subqueryTypes));
      const arrays = inputTypes.map((inputType) => parseComplexType(inputType));
      if (arrays.some((array, index) => array?.kind !== 'array' && inputTypes[index] !== 'unknown')) {
        throw new Error(`${name} requires ARRAY arguments`);
      }
      const elementTypes = arrays.map((array) => array?.kind === 'array' ? array.elementType : 'unknown');
      elementTypes.forEach((type) => requireComparableFunctionType(name, type));
      return arrayType(commonResultType(elementTypes));
    }
    case 'array_histogram': {
      if (args.length !== 1) throw new Error(`${name} requires 1 argument`);
      const inputType = expressionType(args[0]!, columns, subqueryTypes);
      const input = parseComplexType(inputType);
      if (inputType !== 'unknown' && input?.kind !== 'array') {
        throw new Error(`${name} requires an ARRAY argument`);
      }
      if (input?.kind === 'array') requireComparableFunctionType(name, input.elementType);
      return mapType(input?.kind === 'array' ? input.elementType : 'unknown', 'bigint');
    }
    case 'array_join': {
      if (args.length !== 2 && args.length !== 3) throw new Error(`${name} requires 2 or 3 arguments`);
      const inputType = expressionType(args[0]!, columns, subqueryTypes);
      if (inputType !== 'unknown' && parseComplexType(inputType)?.kind !== 'array') {
        throw new Error(`${name} requires an ARRAY argument`);
      }
      validateStringArguments(name, args, [1, 2], columns, subqueryTypes);
      return 'varchar';
    }
    case 'contains_sequence': {
      if (args.length !== 2) throw new Error(`${name} requires 2 arguments`);
      const inputTypes = args.map((argument) => expressionType(argument, columns, subqueryTypes));
      const arrays = inputTypes.map((inputType) => parseComplexType(inputType));
      if (arrays.some((array, index) => array?.kind !== 'array' && inputTypes[index] !== 'unknown')) {
        throw new Error(`${name} requires ARRAY arguments`);
      }
      commonResultType(arrays.map((array) => array?.kind === 'array' ? array.elementType : 'unknown'));
      return 'boolean';
    }
    case 'slice': {
      if (args.length !== 3) throw new Error(`${name} requires 3 arguments`);
      const inputType = expressionType(args[0]!, columns, subqueryTypes);
      if (inputType !== 'unknown' && parseComplexType(inputType)?.kind !== 'array') {
        throw new Error(`${name} requires an ARRAY argument`);
      }
      validateIntegerFunctionArguments(name, args, [1, 2], columns, subqueryTypes);
      return inputType === 'unknown' ? arrayType('unknown') : inputType;
    }
    case 'trim_array': {
      if (args.length !== 2) throw new Error(`${name} requires 2 arguments`);
      const inputType = expressionType(args[0]!, columns, subqueryTypes);
      if (inputType !== 'unknown' && parseComplexType(inputType)?.kind !== 'array') {
        throw new Error(`${name} requires an ARRAY argument`);
      }
      validateIntegerFunctionArguments(name, args, [1], columns, subqueryTypes);
      return inputType === 'unknown' ? arrayType('unknown') : inputType;
    }
    case 'array_sort': {
      if (args.length !== 1 && args.length !== 2) throw new Error(`${name} requires 1 or 2 arguments`);
      const inputType = expressionType(args[0]!, columns, subqueryTypes);
      const input = parseComplexType(inputType);
      if (inputType !== 'unknown' && input?.kind !== 'array') {
        throw new Error(`${name} requires an ARRAY argument`);
      }
      const elementType = input?.kind === 'array' ? input.elementType : 'unknown';
      if (args.length === 1) {
        if (!isOrderableType(elementType)) throw new Error('array_sort requires orderable elements');
        return inputType === 'unknown' ? arrayType('unknown') : inputType;
      }
      const comparator = requireLambdaExpression(name, args[1]!, 2);
      const resultType = resolveLambdaResultType(comparator, [elementType, elementType], columns, subqueryTypes);
      if (resultType !== 'unknown' && !isIntegerType(resultType)) {
        throw new TrinoSqlError('INVALID_FUNCTION_ARGUMENT', 'array_sort comparator must return an INTEGER value');
      }
      return inputType === 'unknown' ? arrayType('unknown') : inputType;
    }
    case 'array_first': {
      if (args.length !== 1 && args.length !== 2) throw new Error(`${name} requires 1 or 2 arguments`);
      const inputType = expressionType(args[0]!, columns, subqueryTypes);
      const input = parseComplexType(inputType);
      if (inputType === 'unknown') return 'unknown';
      if (input?.kind !== 'array') throw new Error(`${name} requires an ARRAY argument`);
      if (args.length === 1) return input.elementType;
      const lambda = requireLambdaExpression(name, args[1]!, 1);
      const resultType = resolveLambdaResultType(lambda, [input.elementType], columns, subqueryTypes);
      if (resultType !== 'unknown' && resultType !== 'boolean') {
        throw new Error('array_first lambda must return BOOLEAN');
      }
      return input.elementType;
    }
    case 'array_last': {
      if (args.length !== 1) throw new Error(`${name} requires 1 argument`);
      const inputType = expressionType(args[0]!, columns, subqueryTypes);
      const input = parseComplexType(inputType);
      if (inputType === 'unknown') return 'unknown';
      if (input?.kind !== 'array') throw new Error(`${name} requires an ARRAY argument`);
      return input.elementType;
    }
    case 'array_min':
    case 'array_max': {
      if (args.length !== 1) throw new Error(`${name} requires 1 argument`);
      const inputType = expressionType(args[0]!, columns, subqueryTypes);
      const input = parseComplexType(inputType);
      if (inputType === 'unknown') return 'unknown';
      if (input?.kind !== 'array') throw new Error(`${name} requires an ARRAY argument`);
      if (!isOrderableType(input.elementType)) throw new Error(`${name} requires orderable elements`);
      return input.elementType;
    }
    case 'flatten': {
      if (args.length !== 1) throw new Error(`${name} requires 1 argument`);
      const inputType = expressionType(args[0]!, columns, subqueryTypes);
      const input = parseComplexType(inputType);
      if (inputType === 'unknown') return arrayType('unknown');
      if (input?.kind !== 'array') throw new Error('flatten requires an ARRAY of ARRAY values');
      const inner = parseComplexType(input.elementType);
      if (inner?.kind !== 'array') throw new Error('flatten requires an ARRAY of ARRAY values');
      return arrayType(inner.elementType);
    }
    case 'contains':
    case 'array_position':
    case 'array_remove': {
      if (args.length !== 2) throw new Error(`${name} requires 2 arguments`);
      const inputType = expressionType(args[0]!, columns, subqueryTypes);
      const input = parseComplexType(inputType);
      if (inputType !== 'unknown' && input?.kind !== 'array') {
        throw new Error(`${name} requires an ARRAY argument`);
      }
      const elementType = input?.kind === 'array' ? input.elementType : 'unknown';
      const valueType = expressionType(args[1]!, columns, subqueryTypes);
      assertNumberCompatibility(elementType, valueType, name.toUpperCase());
      const resultElementType = commonResultType([elementType, valueType]);
      requireComparableFunctionType(name, resultElementType);
      if (name.toLowerCase() === 'array_position') return 'bigint';
      if (name.toLowerCase() === 'array_remove') return arrayType(resultElementType);
      return 'boolean';
    }
    case 'arrays_overlap': {
      if (args.length !== 2) throw new Error(`${name} requires 2 arguments`);
      const inputTypes = args.map((argument) => expressionType(argument, columns, subqueryTypes));
      const arrays = inputTypes.map((inputType) => parseComplexType(inputType));
      if (arrays.some((array, index) => array?.kind !== 'array' && inputTypes[index] !== 'unknown')) {
        throw new Error(`${name} requires ARRAY arguments`);
      }
      const elementTypes = arrays.map((array) => array?.kind === 'array' ? array.elementType : 'unknown');
      elementTypes.forEach((type) => requireComparableFunctionType(name, type));
      assertNumberCompatibility(elementTypes[0] ?? 'unknown', elementTypes[1] ?? 'unknown', name.toUpperCase());
      commonResultType(elementTypes);
      return 'boolean';
    }
    case 'zip': {
      if (args.length < 2) throw new Error(`${name} requires at least two ARRAY arguments`);
      const elementTypes = args.map((argument) => {
        const inputType = expressionType(argument, columns, subqueryTypes);
        const input = parseComplexType(inputType);
        if (inputType !== 'unknown' && input?.kind !== 'array') {
          throw new Error('zip requires ARRAY arguments');
        }
        return input?.kind === 'array' ? input.elementType : 'unknown';
      });
      return arrayType(rowType(elementTypes.map((type) => ({ type }))));
    }
    case 'zip_with': {
      if (args.length !== 3) throw new Error(`${name} requires 3 arguments`);
      const inputTypes = args.slice(0, 2).map((argument) => expressionType(argument, columns, subqueryTypes));
      const arrays = inputTypes.map((inputType) => parseComplexType(inputType));
      if (arrays.some((array, index) => array?.kind !== 'array' && inputTypes[index] !== 'unknown')) {
        throw new Error('zip_with requires ARRAY arguments');
      }
      const lambda = requireLambdaExpression(name, args[2]!, 2);
      const resultType = resolveLambdaResultType(lambda, arrays.map((array) =>
        array?.kind === 'array' ? array.elementType : 'unknown'), columns, subqueryTypes);
      return arrayType(resultType);
    }
    case 'map_filter':
    case 'transform_keys':
    case 'transform_values': {
      if (args.length !== 2) throw new Error(`${name} requires 2 arguments`);
      const inputType = expressionType(args[0]!, columns, subqueryTypes);
      const input = parseComplexType(inputType);
      if (input?.kind !== 'map') throw new Error(`${name} requires a MAP argument`);
      const lambda = requireLambdaExpression(name, args[1]!, 2);
      const resultType = resolveLambdaResultType(lambda, [input.keyType, input.valueType], columns, subqueryTypes);
      if (name.toLowerCase() === 'map_filter') {
        if (resultType !== 'unknown' && resultType !== 'boolean') {
          throw new Error('map_filter lambda must return BOOLEAN');
        }
        return inputType;
      }
      return name.toLowerCase() === 'transform_keys'
        ? mapType(resultType, input.valueType)
        : mapType(input.keyType, resultType);
    }
    case 'map_zip_with': {
      if (args.length !== 3) throw new Error(`${name} requires 3 arguments`);
      const inputTypes = args.slice(0, 2).map((argument) => expressionType(argument, columns, subqueryTypes));
      const maps = inputTypes.map((inputType) => parseComplexType(inputType));
      if (maps.some((map) => map?.kind !== 'map')) throw new Error('map_zip_with requires MAP arguments');
      const left = maps[0]!;
      const right = maps[1]!;
      if (left.kind !== 'map' || right.kind !== 'map') throw new Error('map_zip_with requires MAP arguments');
      const keyType = commonResultType([left.keyType, right.keyType]);
      const lambda = requireLambdaExpression(name, args[2]!, 3);
      const resultType = resolveLambdaResultType(lambda, [keyType, left.valueType, right.valueType], columns, subqueryTypes);
      return mapType(keyType, resultType);
    }
    case 'array': {
      const elementType = commonResultType(args.map((argument) => expressionType(argument, columns, subqueryTypes)));
      return arrayType(elementType);
    }
    case 'row':
      return rowType(args.map((argument) => ({ type: expressionType(argument, columns, subqueryTypes) })));
    case 'map': {
      if (args.length === 0) return mapType('unknown', 'unknown');
      if (args.length !== 2 || args[0] === undefined || args[1] === undefined) return 'unknown';
      const keys = parseComplexType(expressionType(args[0], columns, subqueryTypes));
      const values = parseComplexType(expressionType(args[1], columns, subqueryTypes));
      if (keys?.kind !== 'array' || values?.kind !== 'array') throw new Error('MAP requires two ARRAY arguments');
      requireComparableFunctionType(name, keys.elementType);
      return mapType(keys.elementType, values.elementType);
    }
    case '__field__': {
      const base = args[0];
      const field = args[1];
      if (base === undefined || field?.kind !== 'literal' || typeof field.value !== 'string') return 'unknown';
      const baseType = expressionType(base, columns, subqueryTypes);
      if (baseType === 'unknown') return 'unknown';
      if (parseComplexType(baseType)?.kind !== 'row') throw new Error('Field access requires a ROW value');
      const fieldType = rowFieldType(baseType, field.value);
      if (fieldType === undefined) throw new Error('ROW field ' + field.value + ' cannot be resolved');
      return fieldType;
    }
    case '__subscript__': {
      const base = args[0];
      if (base === undefined) return 'unknown';
      const baseType = expressionType(base, columns, subqueryTypes);
      if (baseType === 'variant') {
        const indexType = args[1] === undefined ? 'unknown' : expressionType(args[1], columns, subqueryTypes);
        if (indexType !== 'unknown' && !isIntegerType(indexType) && !isVarcharType(indexType)) {
          throw new TrinoSqlError('TYPE_MISMATCH', 'VARIANT subscript requires an integer or VARCHAR');
        }
        return 'variant';
      }
      const descriptor = parseComplexType(baseType);
      if (descriptor?.kind === 'array') return descriptor.elementType;
      if (descriptor?.kind === 'map') return descriptor.valueType;
      if (descriptor?.kind === 'row') {
        const index = args[1];
        if (index?.kind !== 'literal' || (typeof index.value !== 'number' && typeof index.value !== 'bigint')) {
          throw new Error('ROW subscript must be a constant integer');
        }
        const position = Number(index.value);
        if (!Number.isSafeInteger(position) || position < 1 || position > descriptor.fields.length) {
          throw new Error('ROW subscript is outside the field range');
        }
        return descriptor.fields[position - 1]?.type ?? 'unknown';
      }
      if (descriptor === undefined && expressionType(base, columns, subqueryTypes) !== 'unknown') {
        throw new Error('Subscript requires an ARRAY, MAP, or ROW value');
      }
      return 'unknown';
    }
    case 'bitwise_and_agg':
    case 'bitwise_or_agg':
    case 'bitwise_xor_agg':
      if (args.length !== 1) throw new Error(`${name} requires one argument`);
      validateIntegerFunctionArguments(name, args, [0], columns, subqueryTypes);
      return 'bigint';
    case 'variant_is_null': {
      if (args.length !== 1) throw new TrinoSqlError('FUNCTION_NOT_FOUND', 'variant_is_null requires one argument');
      const type = expressionType(args[0]!, columns, subqueryTypes);
      if (type !== 'variant' && type !== 'unknown') throw new TrinoSqlError('FUNCTION_NOT_FOUND', 'No matching function for variant_is_null');
      return 'boolean';
    }
    case 'decode_variant': {
      if (args.length !== 2 || args.some((argument) => !['varbinary', 'unknown'].includes(expressionType(argument, columns, subqueryTypes)))) {
        throw new TrinoSqlError('FUNCTION_NOT_FOUND', 'No matching function for decode_variant');
      }
      return 'variant';
    }
    case 'cardinality': {
      if (args.length !== 1) throw new TrinoSqlError('FUNCTION_NOT_FOUND', 'cardinality requires one argument');
      const type = expressionType(args[0]!, columns, subqueryTypes);
      const complex = parseComplexType(type);
      if (type !== 'unknown' && type !== 'hyperloglog' && type !== 'p4hyperloglog' && type !== 'setdigest'
        && complex?.kind !== 'array' && complex?.kind !== 'map') {
        throw new TrinoSqlError('FUNCTION_NOT_FOUND', 'No matching function for cardinality');
      }
      return 'bigint';
    }
    case 'empty_approx_set':
      if (args.length !== 0) throw new TrinoSqlError('FUNCTION_NOT_FOUND', 'empty_approx_set requires no arguments');
      return 'hyperloglog';
    case 'make_set_digest': {
      if (args.length !== 1) throw new TrinoSqlError('FUNCTION_NOT_FOUND', 'make_set_digest requires one argument');
      const type = expressionType(args[0]!, columns, subqueryTypes);
      if (!supportsSetDigestInput(type)) {
        throw new TrinoSqlError('FUNCTION_IMPLEMENTATION_MISSING', 'Unsupported type for make_set_digest: ' + type);
      }
      return 'setdigest';
    }
    case 'merge_set_digest':
      if (args.length !== 1 || !['setdigest', 'unknown'].includes(expressionType(args[0]!, columns, subqueryTypes))) {
        throw new TrinoSqlError('FUNCTION_NOT_FOUND', 'No matching function for merge_set_digest');
      }
      return 'setdigest';
    case 'hash_counts':
    case 'jaccard_index':
    case 'intersection_cardinality': {
      const arity = normalizedName === 'hash_counts' ? 1 : 2;
      if (args.length !== arity || args.some((argument) => !['setdigest', 'unknown'].includes(expressionType(argument, columns, subqueryTypes)))) {
        throw new TrinoSqlError('FUNCTION_NOT_FOUND', `No matching function for ${name}`);
      }
      return normalizedName === 'hash_counts' ? mapType('bigint', 'smallint') : normalizedName === 'jaccard_index' ? 'double' : 'bigint';
    }
    case 'qdigest_agg': {
      if (args.length < 1 || args.length > 3) throw new TrinoSqlError('FUNCTION_NOT_FOUND', 'No matching function for qdigest_agg');
      const type = expressionType(args[0]!, columns, subqueryTypes);
      const weight = args[1] === undefined ? 'unknown' : expressionType(args[1], columns, subqueryTypes);
      const accuracy = args[2] === undefined ? 'unknown' : expressionType(args[2], columns, subqueryTypes);
      if (type !== 'unknown' && (type === 'number' || !isNumericTrinoType(type))
        || weight !== 'unknown' && !isIntegerType(weight)
        || accuracy !== 'unknown' && (accuracy === 'number' || !isNumericTrinoType(accuracy))) {
        throw new TrinoSqlError('FUNCTION_NOT_FOUND', 'No matching function for qdigest_agg');
      }
      const valueType = type === 'unknown' || isIntegerType(type) ? 'bigint' : type === 'double' ? 'double' : 'real';
      return `qdigest(${valueType})`;
    }
    case 'quantile_at_value': {
      if (args.length !== 2) throw new TrinoSqlError('FUNCTION_NOT_FOUND', 'No matching function for quantile_at_value');
      const digestType = expressionType(args[0]!, columns, subqueryTypes);
      const valueType = expressionType(args[1]!, columns, subqueryTypes);
      const element = quantileDigestValueType(digestType);
      if (digestType !== 'unknown' && element === undefined
        || valueType !== 'unknown' && (valueType === 'number' || !isNumericTrinoType(valueType))
        || element === 'bigint' && valueType !== 'unknown' && !isIntegerType(valueType)
        || element === 'real' && valueType === 'double') {
        throw new TrinoSqlError('FUNCTION_NOT_FOUND', 'No matching function for quantile_at_value');
      }
      return 'double';
    }
    case 'tdigest_agg':
      if (args.length < 1 || args.length > 2 || args.some((argument) => {
        const type = expressionType(argument, columns, subqueryTypes);
        return type !== 'unknown' && (type === 'number' || !isNumericTrinoType(type));
      })) throw new TrinoSqlError('FUNCTION_NOT_FOUND', 'No matching function for tdigest_agg');
      return 'tdigest';
    case 'value_at_quantile':
    case 'values_at_quantiles': {
      if (args.length !== 2) throw new TrinoSqlError('FUNCTION_NOT_FOUND', `No matching function for ${name}`);
      const digestType = expressionType(args[0]!, columns, subqueryTypes);
      const digestValueType = quantileDigestValueType(digestType);
      const quantileType = expressionType(args[1]!, columns, subqueryTypes);
      const array = parseComplexType(quantileType);
      const element = normalizedName === 'values_at_quantiles' && array?.kind === 'array' ? array.elementType : quantileType;
      if (digestType === 'unknown') throw new TrinoSqlError('AMBIGUOUS_FUNCTION_CALL', `Could not choose a best candidate for ${name}`);
      if (digestType !== 'tdigest' && digestValueType === undefined
        || normalizedName === 'values_at_quantiles' && quantileType !== 'unknown' && array?.kind !== 'array'
        || element !== 'unknown' && (element === 'number' || !isNumericTrinoType(element))) {
        throw new TrinoSqlError('FUNCTION_NOT_FOUND', `No matching function for ${name}`);
      }
      const result = digestValueType ?? 'double';
      return normalizedName === 'values_at_quantiles' ? arrayType(result) : result;
    }
    case 'approx_set': {
      const type = args[0] === undefined ? undefined : expressionType(args[0], columns, subqueryTypes);
      if (args.length !== 1 || type === undefined || type !== 'unknown' && !isIntegerType(type)
        && type !== 'real' && type !== 'double' && decimalTypeParameters(type) === undefined && !isCharacterType(type)) {
        throw new TrinoSqlError('FUNCTION_NOT_FOUND', 'No matching function for approx_set');
      }
      return 'hyperloglog';
    }
    case 'spatial_partitioning':
      if (args.length !== 1 || !['geometry', 'unknown'].includes(expressionType(args[0]!, columns, subqueryTypes))) {
        throw new TrinoSqlError('FUNCTION_NOT_FOUND', 'No matching function for ' + name);
      }
      return 'varchar';
    case 'convex_hull_agg':
    case 'geometry_collect_agg':
    case 'geometry_union_agg':
      if (args.length !== 1 || !['geometry', 'unknown'].includes(expressionType(args[0]!, columns, subqueryTypes))) {
        throw new TrinoSqlError('FUNCTION_NOT_FOUND', 'No matching function for ' + name);
      }
      return 'geometry';
    case 'merge': {
      const type = args[0] === undefined ? undefined : expressionType(args[0], columns, subqueryTypes);
      if (args.length === 1 && type === 'unknown') {
        throw new TrinoSqlError('AMBIGUOUS_FUNCTION_CALL', 'Could not choose a best candidate for merge');
      }
      if (args.length !== 1 || type !== 'hyperloglog' && type !== 'p4hyperloglog' && type !== 'tdigest' && quantileDigestValueType(type ?? '') === undefined) {
        throw new TrinoSqlError('FUNCTION_NOT_FOUND', 'No matching function for merge');
      }
      if (type !== undefined && quantileDigestValueType(type) !== undefined) return type;
      return type === 'tdigest' ? 'tdigest' : 'hyperloglog';
    }
    case 'count':
    case 'count_if':
    case 'length':
    case 'year':
    case 'month':
    case 'day':
    case 'day_of_month':
    case 'hour':
    case 'minute':
    case 'second':
      if (args[0] !== undefined) {
        const argumentType = expressionType(args[0], columns, subqueryTypes);
        if (isIntervalType(argumentType)) validateIntervalField(argumentType, name);
      }
      return 'bigint';
    case 'approx_distinct':
      if (args.length !== 1 && args.length !== 2) throw new Error(`${name} requires one or two arguments`);
      if (args.length === 2) validateNumericFunctionCall(name, [args[1]!], columns, subqueryTypes, 1, 1);
      return 'bigint';
    case 'day_of_week':
    case 'dow':
    case 'day_of_year':
    case 'doy':
    case 'quarter':
    case 'week':
    case 'week_of_year':
    case 'year_of_week':
    case 'yow':
    case 'millisecond':
    case 'timezone_hour':
    case 'timezone_minute': {
      if (args.length !== 1) throw new Error(`${name} requires one argument`);
      const valueType = expressionType(args[0]!, columns, subqueryTypes);
      const parameters = temporalTypeParameters(valueType);
      const field = name.toLowerCase();
      const calendarField = [
        'day_of_week', 'dow', 'day_of_year', 'doy', 'quarter', 'week', 'week_of_year', 'year_of_week', 'yow',
      ].includes(field);
      const timezoneField = field === 'timezone_hour' || field === 'timezone_minute';
      const supported = parameters !== undefined && (calendarField
        ? parameters.kind === 'date' || parameters.kind === 'timestamp'
        : timezoneField
          ? parameters.kind === 'timestamp' && parameters.withTimeZone
          : parameters.kind === 'time' || parameters.kind === 'timestamp');
      if (valueType !== 'unknown' && !supported) {
        const expected = calendarField ? 'a DATE or TIMESTAMP value'
          : timezoneField ? 'a TIMESTAMP WITH TIME ZONE value' : 'a TIME or TIMESTAMP value';
        throw new Error(`${name} requires ${expected}`);
      }
      return 'bigint';
    }
    case 'to_milliseconds':
      if (args[0] !== undefined) {
        const argumentType = expressionType(args[0], columns, subqueryTypes);
        const parameters = intervalTypeParameters(argumentType);
        if ((parameters !== undefined && parameters.family !== 'dayTime')
          || (argumentType !== 'unknown' && parameters === undefined)) {
          throw new Error('to_milliseconds requires a day-time interval');
        }
      }
      return 'bigint';
    case 'mod': {
      if (args.length !== 2 || args[0] === undefined || args[1] === undefined) return 'unknown';
      const leftType = expressionType(args[0], columns, subqueryTypes);
      const rightType = expressionType(args[1], columns, subqueryTypes);
      const nullDecimalType = decimalArithmeticWithUnknown('%', leftType, rightType);
      if (nullDecimalType !== undefined) return nullDecimalType;
      if (leftType === 'unknown') return rightType;
      if (rightType === 'unknown') return leftType;
      if (leftType === 'number' || rightType === 'number') {
        if (!isExactNumericType(leftType) || !isExactNumericType(rightType)) {
          throw new Error(`Function ${name} cannot be applied to ${leftType} and ${rightType}`);
        }
        return 'number';
      }
      const common = commonNumericType([leftType, rightType]);
      if (common === undefined) return 'unknown';
      if (common === 'double' || common === 'real' || isIntegerType(common)) return common;
      const leftDecimal = numericParameters(leftType);
      const rightDecimal = numericParameters(rightType);
      if (leftDecimal !== undefined && rightDecimal !== undefined) {
        return decimalArithmeticType('%', leftDecimal, rightDecimal);
      }
      return common;
    }
    case 'avg':
      {
        const argumentType = args[0] === undefined ? 'unknown' : expressionType(args[0], columns, subqueryTypes);
        if (argumentType === 'number') return 'number';
        if (argumentType === 'real') return 'real';
        const decimal = decimalTypeParameters(argumentType);
        return decimal === undefined ? 'double' : argumentType;
      }
    case 'sum':
      {
        if (args[0] === undefined) return 'unknown';
        const argumentType = expressionType(args[0], columns, subqueryTypes);
        if (argumentType === 'number') return 'number';
        if (isIntegerType(argumentType)) return 'bigint';
        const decimal = decimalTypeParameters(argumentType);
        return decimal === undefined ? argumentType : decimalType(38, decimal.scale);
      }
    case 'min':
    case 'max': {
      const argumentType = args[0] === undefined ? 'unknown' : expressionType(args[0], columns, subqueryTypes);
      if (!isOrderableType(argumentType)) throw new TrinoSqlError('FUNCTION_NOT_FOUND', `${name} requires an orderable argument`);
      if (args[1] !== undefined) {
        const countType = expressionType(args[1], columns, subqueryTypes);
        if (countType !== 'unknown' && !isIntegerType(countType)) {
          throw new TrinoSqlError('FUNCTION_NOT_FOUND', `${name} requires a BIGINT count`);
        }
        return arrayType(argumentType);
      }
      return argumentType;
    }
    case 'arbitrary':
    case 'any_value':
      return args[0] === undefined ? 'unknown' : expressionType(args[0], columns, subqueryTypes);
    case 'min_by':
    case 'max_by': {
      if (args.length !== 2 && args.length !== 3) throw new TrinoSqlError('FUNCTION_NOT_FOUND', `${name} requires two or three arguments`);
      const valueType = expressionType(args[0]!, columns, subqueryTypes);
      const keyType = expressionType(args[1]!, columns, subqueryTypes);
      if (!isOrderableType(keyType)) throw new TrinoSqlError('TYPE_MISMATCH', `${name} requires an orderable key`);
      if (args[2] !== undefined) {
        const countType = expressionType(args[2], columns, subqueryTypes);
        if (countType !== 'unknown' && !isIntegerType(countType)) {
          throw new TrinoSqlError('FUNCTION_NOT_FOUND', `${name} requires a BIGINT count`);
        }
        return arrayType(valueType);
      }
      return valueType;
    }
    case 'map_agg':
    case 'multimap_agg': {
      if (args.length !== 2) throw new TrinoSqlError('FUNCTION_NOT_FOUND', `${name} requires two arguments`);
      const keyType = expressionType(args[0]!, columns, subqueryTypes);
      requireComparableFunctionType(name, keyType);
      const valueType = expressionType(args[1]!, columns, subqueryTypes);
      return mapType(keyType, name === 'multimap_agg' ? arrayType(valueType) : valueType);
    }
    case 'histogram': {
      const type = args[0] === undefined ? 'unknown' : expressionType(args[0], columns, subqueryTypes);
      requireComparableFunctionType(name, type);
      return mapType(type, 'bigint');
    }
    case 'checksum':
      if (args.length !== 1) throw new TrinoSqlError('FUNCTION_NOT_FOUND', 'checksum requires one argument');
      requireComparableFunctionType(name, expressionType(args[0]!, columns, subqueryTypes));
      return 'varbinary';
    case 'map_union': {
      const type = args[0] === undefined ? 'unknown' : expressionType(args[0], columns, subqueryTypes);
      if (type === 'unknown') return mapType('unknown', 'unknown');
      if (parseComplexType(type)?.kind !== 'map') {
        throw new TrinoSqlError('FUNCTION_NOT_FOUND', 'map_union requires a MAP value');
      }
      return type;
    }
    case 'abs': {
      const [type] = validateNumericFunctionCall(name, args, columns, subqueryTypes, 1, 1);
      return type === 'unknown' ? 'tinyint' : type!;
    }
    case 'bool_and':
    case 'bool_or':
    case 'every':
      return 'boolean';
    case 'array_agg':
      return args[0] === undefined ? arrayType('unknown') : arrayType(expressionType(args[0], columns, subqueryTypes));
    case 'round': {
      const types = validateNumericFunctionCall(name, args, columns, subqueryTypes, 1, 2);
      validateRoundingScale(name, types[1]);
      const argumentType = types[0]!;
      if (argumentType === 'unknown') return 'tinyint';
      if (argumentType === 'number') return 'number';
      const decimal = decimalTypeParameters(argumentType);
      if (decimal === undefined) return argumentType;
      if (args.length === 1) {
        return decimalType(
          Math.min(38, decimal.precision - decimal.scale + Math.min(1, decimal.scale)),
          0,
        );
      }
      return decimalType(Math.min(38, decimal.precision + 1), decimal.scale);
    }
    case 'coalesce':
      if (args.length === 0) throw new Error('coalesce requires at least one argument');
      return commonResultType(args.map((argument) => expressionType(argument, columns, subqueryTypes)));
    case 'try':
      if (args.length !== 1) throw new TrinoSqlError('SYNTAX_ERROR', 'TRY requires one argument');
      return expressionType(args[0]!, columns, subqueryTypes);
    case 'lower':
    case 'upper': {
      if (args.length !== 1) throw new Error(`${name} requires one argument`);
      validateStringArguments(name, args, [0], columns, subqueryTypes);
      const input = expressionType(args[0]!, columns, subqueryTypes);
      return characterTypeParameters(input)?.kind === 'char' ? input : varcharFromCharacterType(input);
    }
    case 'json_parse':
      validateStringArguments(name, args, [0], columns, subqueryTypes);
      return 'json';
    case 'is_json_scalar': {
      const type = args[0] === undefined ? undefined : expressionType(args[0], columns, subqueryTypes);
      if (args.length !== 1 || type !== 'unknown' && type !== 'json' && (type === undefined || !isVarcharType(type))) {
        throw new TrinoSqlError('FUNCTION_NOT_FOUND', 'No matching function for is_json_scalar');
      }
      return 'boolean';
    }
    case 'json_scalar': {
      const type = args[0] === undefined ? undefined : expressionType(args[0], columns, subqueryTypes);
      if (args.length !== 1 || type === undefined || type !== 'unknown' && type !== 'boolean'
        && !isNumericTrinoType(type) && !isCharacterType(type) && temporalTypeParameters(type) === undefined) {
        throw new TrinoSqlError('FUNCTION_NOT_FOUND', 'No matching function for json_scalar');
      }
      return 'json';
    }
    case 'json_format':
      validateJsonArguments(name, args, [0], columns, subqueryTypes);
      return 'varchar';
    case 'json_extract':
      validateJsonOrStringArgument(name, args, 0, columns, subqueryTypes);
      validateStringArguments(name, args, [1], columns, subqueryTypes);
      return 'json';
    case 'json_extract_scalar':
      validateJsonOrStringArgument(name, args, 0, columns, subqueryTypes);
      validateStringArguments(name, args, [1], columns, subqueryTypes);
      return args[0] === undefined ? 'varchar' : varcharFromCharacterType(expressionType(args[0], columns, subqueryTypes));
    case 'json_array_get':
      validateJsonOrStringArgument(name, args, 0, columns, subqueryTypes);
      return 'json';
    case 'json_array_length':
    case 'json_size':
      validateJsonOrStringArgument(name, args, 0, columns, subqueryTypes);
      if (name.toLowerCase() === 'json_size') validateStringArguments(name, args, [1], columns, subqueryTypes);
      return 'bigint';
    case 'json_array_contains':
      validateJsonOrStringArgument(name, args, 0, columns, subqueryTypes);
      return 'boolean';
    case 'substring':
    case 'substr': {
      if (args.length !== 2 && args.length !== 3) throw new Error(name + ' requires 2 or 3 arguments');
      const sourceType = args[0] === undefined ? 'unknown' : expressionType(args[0], columns, subqueryTypes);
      validateIntegerFunctionArguments(name, args, [1, 2], columns, subqueryTypes);
      if (sourceType === 'varbinary') return 'varbinary';
      validateStringArguments(name, args, [0], columns, subqueryTypes);
      return varcharFromCharacterType(sourceType);
    }
    case 'replace': {
      if (args.length !== 2 && args.length !== 3) throw new Error(`${name} requires 2 or 3 arguments`);
      validateStringArguments(name, args, args.map((_argument, index) => index), columns, subqueryTypes);
      const source = expressionType(args[0]!, columns, subqueryTypes);
      return args.length === 2 ? varcharFromCharacterType(source)
        : stringExpansionType(source, expressionType(args[2]!, columns, subqueryTypes), false);
    }
    case 'trim':
    case 'ltrim':
    case 'rtrim':
    case '__trim_leading__':
    case '__trim_trailing__':
    case '__trim_both__':
      validateStringArguments(name, args, args.map((_argument, index) => index).filter((index) =>
        name.toLowerCase() !== 'substring' && name.toLowerCase() !== 'substr'
          || index === 0,
      ), columns, subqueryTypes);
      return args[0] === undefined ? 'varchar' : varcharFromCharacterType(expressionType(args[0], columns, subqueryTypes));
    case 'reverse': {
      if (args.length !== 1) throw new Error(`${name} requires 1 argument`);
      const inputType = expressionType(args[0]!, columns, subqueryTypes);
      if (inputType === 'unknown') return 'varchar';
      if (parseComplexType(inputType)?.kind === 'array') return inputType;
      if (inputType === 'varbinary') return 'varbinary';
      if (!isCharacterType(inputType)) throw new Error(`${name} requires a VARCHAR or ARRAY argument`);
      return characterTypeParameters(inputType)?.kind === 'char' ? inputType : varcharFromCharacterType(inputType);
    }
    case 'lpad':
    case 'rpad':
      if (args.length !== 3) throw new Error(`${name} requires 3 arguments`);
      validateIntegerFunctionArguments(name, args, [1], columns, subqueryTypes);
      {
        const sourceType = args[0] === undefined ? 'unknown' : expressionType(args[0], columns, subqueryTypes);
        const paddingType = args[2] === undefined ? 'unknown' : expressionType(args[2], columns, subqueryTypes);
        if (sourceType === 'varbinary' || paddingType === 'varbinary') {
          if (sourceType !== 'unknown' && sourceType !== 'varbinary'
            || paddingType !== 'unknown' && paddingType !== 'varbinary') {
            throw new Error(name + ' requires matching VARCHAR or VARBINARY arguments');
          }
          return 'varbinary';
        }
      }
      validateStringArguments(name, args, [0, 2], columns, subqueryTypes);
      return 'varchar';
    case 'split':
      if (args.length !== 2 && args.length !== 3) throw new Error(`${name} requires 2 or 3 arguments`);
      validateStringArguments(name, args, [0, 1], columns, subqueryTypes);
      if (args.length === 3) validateIntegerFunctionArguments(name, args, [2], columns, subqueryTypes);
      return arrayType(varcharFromCharacterType(expressionType(args[0]!, columns, subqueryTypes)));
    case 'split_part':
      if (args.length !== 3) throw new Error(`${name} requires 3 arguments`);
      validateStringArguments(name, args, [0, 1], columns, subqueryTypes);
      validateIntegerFunctionArguments(name, args, [2], columns, subqueryTypes);
      return varcharFromCharacterType(expressionType(args[0]!, columns, subqueryTypes));
    case 'regexp_count':
      if (args.length !== 2) throw new Error(`${name} requires 2 arguments`);
      validateStringArguments(name, args, [0, 1], columns, subqueryTypes);
      return 'bigint';
    case 'regexp_extract':
    case 'regexp_extract_all':
      if (args.length !== 2 && args.length !== 3) throw new Error(`${name} requires 2 or 3 arguments`);
      validateStringArguments(name, args, [0, 1], columns, subqueryTypes);
      if (args.length === 3) validateIntegerFunctionArguments(name, args, [2], columns, subqueryTypes);
      {
        const result = varcharFromCharacterType(expressionType(args[0]!, columns, subqueryTypes));
        return name.toLowerCase() === 'regexp_extract' ? result : arrayType(result);
      }
    case 'regexp_like':
      if (args.length !== 2) throw new Error(`${name} requires 2 arguments`);
      validateStringArguments(name, args, [0, 1], columns, subqueryTypes);
      return 'boolean';
    case 'regexp_position':
      if (args.length !== 2 && args.length !== 3 && args.length !== 4) {
        throw new Error(`${name} requires 2, 3, or 4 arguments`);
      }
      validateStringArguments(name, args, [0, 1], columns, subqueryTypes);
      if (args.length >= 3) validateIntegerFunctionArguments(name, args, [2], columns, subqueryTypes);
      if (args.length === 4) validateIntegerFunctionArguments(name, args, [3], columns, subqueryTypes);
      return 'integer';
    case 'regexp_replace':
      if (args.length !== 2 && args.length !== 3) throw new Error(`${name} requires 2 or 3 arguments`);
      validateStringArguments(name, args, [0, 1], columns, subqueryTypes);
      if (args.length === 3) {
        const replacement = args[2]!;
        if (replacement.kind === 'call' && replacement.lambdaParameters !== undefined) {
          const replacementType = resolveLambdaResultType(replacement as LambdaFunctionExpression,
            [arrayType('varchar')], columns, subqueryTypes);
          if (replacementType !== 'unknown' && !isCharacterType(replacementType)) {
            throw new Error('regexp_replace lambda must return VARCHAR');
          }
        } else {
          validateStringArguments(name, args, [2], columns, subqueryTypes);
        }
      }
      {
        const source = expressionType(args[0]!, columns, subqueryTypes);
        return args.length === 2 ? varcharFromCharacterType(source)
          : args[2]?.kind === 'call' && args[2].lambdaParameters !== undefined ? 'varchar'
          : stringExpansionType(source, expressionType(args[2]!, columns, subqueryTypes), true);
      }
    case 'regexp_split':
      if (args.length !== 2) throw new Error(`${name} requires 2 arguments`);
      validateStringArguments(name, args, [0, 1], columns, subqueryTypes);
      return arrayType(varcharFromCharacterType(expressionType(args[0]!, columns, subqueryTypes)));
    case 'strpos':
      validateStringArguments(name, args, [0, 1], columns, subqueryTypes);
      return 'bigint';
    case 'starts_with':
    case 'ends_with':
      validateStringArguments(name, args, [0, 1], columns, subqueryTypes);
      return 'boolean';
    case 'concat': {
      const types = args.map((argument) => expressionType(argument, columns, subqueryTypes));
      if (types.length > 0 && types.every((type) => characterTypeParameters(type)?.kind === 'char')) {
        return concatenatedCharacterType(types);
      }
      return commonResultType(types) === 'varbinary' ? 'varbinary' : 'varchar';
    }
    case 'map_concat': {
      if (args.length < 2) throw new Error('map_concat requires at least two arguments');
      const types = args.map((argument) => expressionType(argument, columns, subqueryTypes));
      if (types.some((type) => type !== 'unknown' && parseComplexType(type)?.kind !== 'map')) {
        throw new Error('map_concat requires MAP arguments');
      }
      return commonResultType(types);
    }
    case 'map_keys':
    case 'map_values': {
      const argument = args[0];
      if (argument === undefined) return 'unknown';
      const descriptor = parseComplexType(expressionType(argument, columns, subqueryTypes));
      if (descriptor?.kind !== 'map') return 'unknown';
      return arrayType(name.toLowerCase() === 'map_keys' ? descriptor.keyType : descriptor.valueType);
    }
    case 'map_entries': {
      const argument = args[0];
      if (argument === undefined) return 'unknown';
      const descriptor = parseComplexType(expressionType(argument, columns, subqueryTypes));
      if (descriptor?.kind !== 'map') return 'unknown';
      return arrayType(rowType([{ type: descriptor.keyType }, { type: descriptor.valueType }]));
    }
    case 'multimap_from_entries': {
      const type = args[0] === undefined ? undefined : expressionType(args[0], columns, subqueryTypes);
      if (args.length === 1 && (type === 'unknown'
        || parseComplexType(type!)?.kind === 'array'
          && (parseComplexType(type!) as Extract<ReturnType<typeof parseComplexType>, { kind: 'array' }>).elementType === 'unknown')) {
        return mapType('unknown', arrayType('unknown'));
      }
      const array = type === undefined ? undefined : parseComplexType(type);
      const row = array?.kind === 'array' ? parseComplexType(array.elementType) : undefined;
      if (args.length !== 1 || row?.kind !== 'row' || row.fields.length !== 2) {
        throw new TrinoSqlError('FUNCTION_NOT_FOUND', 'No matching function for multimap_from_entries');
      }
      return mapType(row.fields[0]!.type, arrayType(row.fields[1]!.type));
    }
    case 'map_from_entries': {
      const argument = args[0];
      if (argument === undefined) return 'unknown';
      const array = parseComplexType(expressionType(argument, columns, subqueryTypes));
      if (array?.kind !== 'array') return 'unknown';
      const row = parseComplexType(array.elementType);
      if (row?.kind !== 'row' || row.fields.length !== 2) return 'unknown';
      return mapType(row.fields[0]!.type, row.fields[1]!.type);
    }
    case 'element_at': {
      const base = args[0];
      if (base === undefined) return 'unknown';
      const descriptor = parseComplexType(expressionType(base, columns, subqueryTypes));
      if (descriptor?.kind === 'array') return descriptor.elementType;
      if (descriptor?.kind === 'map') return descriptor.valueType;
      if (descriptor?.kind === 'row') throw new Error('element_at requires an ARRAY or MAP value');
      return 'unknown';
    }
    default:
      return 'unknown';
  }
}

export function isOrderableType(type: TrinoType): boolean {
  if (type === 'unknown') return true;
  if (type === 'json' || type === 'hyperloglog' || type === 'p4hyperloglog' || type === 'tdigest' || type === 'setdigest'
    || type === 'geometry' || type === 'sphericalgeography' || type === 'bingtile' || type === 'kdbtree' || type === 'color' || type === 'variant' || quantileDigestValueType(type) !== undefined) return false;
  const descriptor = parseComplexType(type);
  if (descriptor === undefined) return true;
  if (descriptor.kind === 'map') return false;
  if (descriptor.kind === 'array') return isOrderableType(descriptor.elementType);
  return descriptor.fields.every((field) => isOrderableType(field.type));
}

export function isComparableType(type: TrinoType): boolean {
  if (type === 'hyperloglog' || type === 'p4hyperloglog' || type === 'tdigest' || type === 'setdigest'
    || type === 'kdbtree' || quantileDigestValueType(type) !== undefined) return false;
  const descriptor = parseComplexType(type);
  if (descriptor?.kind === 'array') return isComparableType(descriptor.elementType);
  if (descriptor?.kind === 'map') return isComparableType(descriptor.keyType) && isComparableType(descriptor.valueType);
  if (descriptor?.kind === 'row') return descriptor.fields.every((field) => isComparableType(field.type));
  return true;
}

function requireComparableFunctionType(name: string, type: TrinoType): void {
  if (!isComparableType(type)) throw new TrinoSqlError('FUNCTION_NOT_FOUND', `${name} requires a comparable type, got ${type}`);
}

function requireLambdaExpression(
  name: string,
  expression: Expression,
  parameterCount: number,
): LambdaFunctionExpression {
  if (expression.kind !== 'call' || expression.lambdaParameters === undefined
    || expression.arguments.length !== 1 || expression.lambdaParameters.length !== parameterCount) {
    throw new Error(`${name} requires a lambda with ${parameterCount} parameter${parameterCount === 1 ? '' : 's'}`);
  }
  return expression as LambdaFunctionExpression;
}

function resolveLambdaResultType(
  lambda: LambdaFunctionExpression,
  parameterTypes: readonly TrinoType[],
  columns: readonly Column[],
  subqueryTypes: ReadonlyMap<string, TrinoType>,
): TrinoType {
  const body = lambda.arguments[0];
  if (body === undefined) throw new Error('Lambda body is missing');
  if (containsAggregate(body)) throw new Error('Aggregations are not supported in lambda expressions');
  if (containsWindowFunctionOrSubquery(body)) {
    throw new Error('Window functions and subqueries are not supported in lambda expressions');
  }
  const parameters = lambda.lambdaParameters.map((name, index) => ({
    name,
    type: parameterTypes[index] ?? 'unknown',
    nullable: true,
  }));
  lambda.lambdaParameterTypes = [...parameterTypes];
  const resultType = expressionType(body, [...parameters, ...columns], subqueryTypes);
  lambda.lambdaReturnType = resultType;
  return resultType;
}

function containsWindowFunctionOrSubquery(expression: Expression): boolean {
  if (expression.kind === 'inSubquery' || expression.kind === 'existsSubquery' || expression.kind === 'scalarSubquery') return true;
  if (expression.kind === 'quantifiedComparison' && expression.source.kind === 'query') return true;
  if (expression.kind === 'call' && expression.over !== undefined) return true;
  return lambdaExpressionChildren(expression).some(containsWindowFunctionOrSubquery);
}

function lambdaExpressionChildren(expression: Expression): readonly Expression[] {
  switch (expression.kind) {
    case 'binary':
    case 'isDistinctFrom':
      return [expression.left, expression.right];
    case 'between':
      return [expression.value, expression.lower, expression.upper];
    case 'in':
      return [expression.value, ...expression.values];
    case 'inSubquery':
      return [expression.value];
    case 'quantifiedComparison':
      return [expression.value, ...(expression.source.kind === 'values' ? expression.source.values : [])];
    case 'like':
      return [expression.value, expression.pattern, ...(expression.escape === undefined ? [] : [expression.escape])];
    case 'case':
      return [
        ...(expression.operand === undefined ? [] : [expression.operand]),
        ...expression.branches.flatMap((branch) => [branch.condition, branch.result]),
        ...(expression.elseExpression === undefined ? [] : [expression.elseExpression]),
      ];
    case 'unary':
    case 'isNull':
      return [expression.expression];
    case 'call':
      return aggregateCallChildren(expression);
    default:
      return [];
  }
}

function validateNumericFunctionCall(
  name: string,
  args: readonly Expression[],
  columns: readonly Column[],
  subqueryTypes: ReadonlyMap<string, TrinoType>,
  minimum: number,
  maximum: number,
): TrinoType[] {
  if (args.length < minimum || args.length > maximum) {
    const arity = minimum === maximum ? `${minimum}` : `${minimum} to ${maximum}`;
    throw new TrinoSqlError('FUNCTION_NOT_FOUND', `${name} requires ${arity} numeric argument${maximum === 1 ? '' : 's'}`);
  }
  const types = args.map((argument) => expressionType(argument, columns, subqueryTypes));
  for (const type of types) {
    if (type !== 'unknown' && !isNumericTrinoType(type)) {
      throw new TrinoSqlError('FUNCTION_NOT_FOUND', `Function ${name} requires numeric arguments`);
    }
  }
  return types;
}

function validateRoundingScale(name: string, type: TrinoType | undefined): void {
  if (type !== undefined && type !== 'unknown' && type !== 'tinyint' && type !== 'smallint' && type !== 'integer') {
    throw new TrinoSqlError('FUNCTION_NOT_FOUND', name + ' scale must be an INTEGER');
  }
}

function isNumericTrinoType(type: TrinoType): boolean {
  return isExactNumericType(type) || type === 'real' || type === 'double';
}

function validateStringArguments(
  name: string,
  args: readonly Expression[],
  indexes: readonly number[],
  columns: readonly Column[],
  subqueryTypes: ReadonlyMap<string, TrinoType>,
): void {
  for (const index of indexes) {
    const argument = args[index];
    if (argument === undefined) continue;
    const type = expressionType(argument, columns, subqueryTypes);
    if (type !== 'unknown' && !isCharacterType(type)) {
      throw new Error(`Function ${name} requires VARCHAR arguments`);
    }
  }
}

function validateIntegerFunctionArguments(
  name: string,
  args: readonly Expression[],
  indexes: readonly number[],
  columns: readonly Column[],
  subqueryTypes: ReadonlyMap<string, TrinoType>,
): void {
  for (const index of indexes) {
    const argument = args[index];
    if (argument === undefined) continue;
    const type = expressionType(argument, columns, subqueryTypes);
    if (type !== 'unknown' && !isIntegerType(type)) {
      throw new Error('Function ' + name + ' requires integer arguments');
    }
  }
}

function validateJsonArguments(
  name: string,
  args: readonly Expression[],
  indexes: readonly number[],
  columns: readonly Column[],
  subqueryTypes: ReadonlyMap<string, TrinoType>,
): void {
  for (const index of indexes) {
    const argument = args[index];
    if (argument === undefined) continue;
    const type = expressionType(argument, columns, subqueryTypes);
    if (type !== 'unknown' && type !== 'json') throw new Error(`Function ${name} requires JSON arguments`);
  }
}

function validateJsonOrStringArgument(
  name: string,
  args: readonly Expression[],
  index: number,
  columns: readonly Column[],
  subqueryTypes: ReadonlyMap<string, TrinoType>,
): void {
  const argument = args[index];
  if (argument === undefined) return;
  const type = expressionType(argument, columns, subqueryTypes);
  if (type !== 'unknown' && type !== 'json' && !isCharacterType(type)) {
    throw new Error(`Function ${name} requires a JSON or VARCHAR value`);
  }
}

function temporalZoneArgument(
  name: string,
  args: readonly TrinoValue[],
  index: number,
  allowInterval: boolean,
): string {
  const value = args[index];
  if (isIntervalValue(value) && allowInterval) {
    const parameters = intervalTypeParameters(value.type);
    const picosPerMinute = 60_000_000_000_000n;
    if (parameters?.family !== 'dayTime' || value.value % picosPerMinute !== 0n) {
      throw new Error('AT TIME ZONE interval offsets must use whole minutes');
    }
    const minutes = value.value / picosPerMinute;
    if (minutes < -840n || minutes > 840n) throw new Error('AT TIME ZONE interval offsets must be between -14:00 and +14:00');
    const absolute = minutes < 0n ? -minutes : minutes;
    const sign = minutes < 0n ? '-' : '+';
    return `${sign}${String(absolute / 60n).padStart(2, '0')}:${String(absolute % 60n).padStart(2, '0')}`;
  }
  return stringFunctionArgument(name, args, index);
}

function timeZoneFromOffsetMinutes(minutes: bigint): string {
  if (minutes < -840n || minutes > 840n) {
    throw new Error('from_unixtime time zone offsets must be between -14:00 and +14:00');
  }
  const absoluteMinutes = minutes < 0n ? -minutes : minutes;
  return `${minutes < 0n ? '-' : '+'}${String(absoluteMinutes / 60n).padStart(2, '0')}:${String(absoluteMinutes % 60n).padStart(2, '0')}`;
}

function overlapPeriod(value: TrinoValue): { readonly start: TemporalValue | null; readonly end: TemporalValue | null } | undefined {
  if (!isRowValue(value) || value.values.length !== 2) {
    throw new Error('OVERLAPS requires each period to be a two-field ROW value');
  }
  let start = value.values[0] ?? null;
  const endpoint = value.values[1] ?? null;
  if (start !== null && !isTemporalValue(start)) {
    throw new Error('OVERLAPS period starts must be datetime values');
  }
  let end: TrinoValue | null = endpoint;
  if (isIntervalValue(endpoint)) {
    if (start === null) return undefined;
    const calculatedEnd = temporalIntervalArithmetic('+', start, endpoint);
    if (calculatedEnd === undefined || !isTemporalValue(calculatedEnd)) {
      throw new Error('OVERLAPS could not apply the period interval');
    }
    end = calculatedEnd;
  } else if (end !== null && !isTemporalValue(end)) {
    throw new Error('OVERLAPS period endpoints must be datetime values or an interval');
  }
  if (start !== null && end !== null) {
    if (!isTemporalValue(end)) throw new Error('OVERLAPS period endpoints must be datetime values');
    if (compareValues(start, end) > 0) [start, end] = [end, start];
  }
  return { start, end: end as TemporalValue | null };
}

function queryTimestamp(context: QueryEvaluationContext, precision: number): ReturnType<typeof temporalValue> {
  const instant = new Date(context.queryStartTime);
  if (Number.isNaN(instant.getTime())) throw new Error('Query start time is invalid');
  const utcText = instant.toISOString().replace('T', ' ');
  const value = temporalValue(utcText, temporalType('timestamp', precision, true));
  return temporalAtTimeZone(value, context.timeZone);
}

function temporalPrecisionValue(name: string, args: readonly TrinoValue[], defaultPrecision: number): number {
  if (args.length === 0) return defaultPrecision;
  const value = args[0];
  const precision = typeof value === 'bigint'
    ? value >= 0n && value <= 12n ? Number(value) : undefined
    : typeof value === 'number' && Number.isSafeInteger(value) ? value : undefined;
  if (precision === undefined || precision < 0 || precision > 12) {
    throw new Error(`${name} precision must be an integer between 0 and 12`);
  }
  return precision;
}

function temporalPrecisionExpression(name: string, args: readonly Expression[], defaultPrecision: number): number {
  if (args.length === 0) return defaultPrecision;
  const argument = args[0];
  const value = argument?.kind === 'literal' ? argument.value : undefined;
  const precision = typeof value === 'bigint'
    ? value >= 0n && value <= 12n ? Number(value) : undefined
    : typeof value === 'number' && Number.isSafeInteger(value) ? value : undefined;
  if (precision === undefined || precision < 0 || precision > 12) {
    throw new Error(`${name} precision must be a constant integer between 0 and 12`);
  }
  return precision;
}

function stringFunctionArgument(name: string, args: readonly TrinoValue[], index: number): string {
  const value = args[index];
  if (typeof value === 'string') return value;
  if (isCharValue(value)) return trimCharPadding(value.value);
  throw new Error(`${name} requires VARCHAR arguments`);
}

function integerFunctionArgument(name: string, args: readonly TrinoValue[], index: number): number {
  const value = args[index];
  if (typeof value === 'bigint') {
    if (value < BigInt(Number.MIN_SAFE_INTEGER) || value > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new Error(`${name} requires an integer within the supported range`);
    }
    return Number(value);
  }
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    throw new Error(`${name} requires an integer argument`);
  }
  return value;
}

function bigintFunctionArgument(name: string, args: readonly TrinoValue[], index: number): bigint {
  const value = args[index];
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number' && Number.isSafeInteger(value)) return BigInt(value);
  throw new Error(name + ' requires an integer argument');
}

function stringOccurrences(source: string, search: string): readonly number[] {
  if (search.length === 0) return [0];
  const characters = [...source];
  const needle = [...search];
  const occurrences: number[] = [];
  for (let index = 0; index + needle.length <= characters.length;) {
    if (needle.every((character, offset) => characters[index + offset] === character)) {
      occurrences.push(index);
      index++;
    } else {
      index++;
    }
  }
  return occurrences;
}

function trimString(
  source: string,
  side: 'leading' | 'trailing' | 'both',
  characters?: string,
): string {
  const trimCharacters = characters === undefined ? undefined : new Set([...characters]);
  if (trimCharacters?.size === 0) return source;
  const sourceCharacters = [...source];
  const shouldTrim = (character: string): boolean => {
    if (trimCharacters !== undefined) return trimCharacters.has(character);
    const code = character.codePointAt(0)!;
    return (code >= 0x09 && code <= 0x0d) || (code >= 0x1c && code <= 0x20)
      || code === 0x1680 || (code >= 0x2000 && code <= 0x2006)
      || (code >= 0x2008 && code <= 0x200a) || (code >= 0x2028 && code <= 0x2029)
      || code === 0x205f || code === 0x3000;
  };
  let start = 0;
  let end = sourceCharacters.length;
  if (side !== 'trailing') {
    while (start < end && shouldTrim(sourceCharacters[start]!)) start++;
  }
  if (side !== 'leading') {
    while (end > start && shouldTrim(sourceCharacters[end - 1]!)) end--;
  }
  return sourceCharacters.slice(start, end).join('');
}

function requireArity(name: string, args: readonly TrinoValue[], arity: number): void {
  if (args.length !== arity) throw new Error(`${name} requires ${arity} argument${arity === 1 ? '' : 's'}`);
}

function requireArityBetween(name: string, args: readonly TrinoValue[], minimum: number, maximum: number): void {
  if (args.length < minimum || args.length > maximum) {
    const expected = minimum === maximum ? `${minimum}` : `${minimum} or ${maximum}`;
    throw new Error(`${name} requires ${expected} arguments`);
  }
}
