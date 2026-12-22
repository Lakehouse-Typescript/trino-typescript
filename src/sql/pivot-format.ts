import { isDecimalValue, isIntervalValue, isNumberValue, isTemporalValue } from '../types.js';
import type { Expression } from './ast.js';
import { decimalToString } from './decimal.js';
import { tokenize } from './lexer.js';
import { numberToString } from './number.js';

function quoteString(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

function formatDouble(value: number): string {
  const sign = Object.is(value, -0) ? '-' : '';
  return sign + Math.abs(value).toExponential().replace(/e\+?(-?\d+)$/, 'E$1');
}

// PIVOT uses the formatted expression as the column name when no alias is given.
export function formatPivotExpression(expression: Expression, sources: WeakMap<Expression, string>): string {
  const format = (child: Expression): string => formatPivotExpression(child, sources);
  const source = sources.get(expression);
  const tokens = source === undefined ? [] : tokenize(source);
  const first = tokens[0];

  switch (expression.kind) {
    case 'literal': {
      const value = expression.value;
      if (value === null) return 'null';
      if (typeof value === 'boolean') return String(value);
      if (value instanceof Uint8Array) return `X'${Buffer.from(value).toString('hex').toUpperCase()}'`;
      if (isDecimalValue(value)) {
        const text = first?.kind === 'identifier' && first.value.toUpperCase() === 'DECIMAL' && tokens[1]?.kind === 'string'
          ? tokens[1].value
          : first?.kind === 'number' ? first.value : decimalToString(value);
        return `DECIMAL ${quoteString(text)}`;
      }
      if (isNumberValue(value)) return `NUMBER ${quoteString(numberToString(value))}`;
      if (isTemporalValue(value) || isIntervalValue(value)) return source ?? String(value.value);
      if (typeof value === 'bigint') {
        if (first?.kind === 'number') return first.value;
        if (first?.value === '-' && tokens[1]?.kind === 'number') return `-${tokens[1].value}`;
        return String(value);
      }
      if (typeof value === 'number') return formatDouble(value);
      if (typeof value === 'string') return quoteString(value);
      return source ?? String(value);
    }
    case 'column':
      return source ?? expression.parts.join('.');
    case 'star':
      return expression.qualifier === undefined ? '*' : `${expression.qualifier}.*`;
    case 'unary': {
      if ((expression.operator === '-' || expression.operator === '+') && first?.value === '-'
        && tokens[1]?.kind === 'number' && tokens[2]?.kind === 'eof') {
        const number = tokens[1].value;
        if (/[eE]/.test(number)) return formatDouble(-Number(number));
        if (number.includes('.')) return `DECIMAL ${quoteString(`-${number}`)}`;
      }
      const value = format(expression.expression);
      if (expression.operator === 'NOT') return `(NOT ${value})`;
      if (expression.operator === '+') return `+${value}`;
      return value.startsWith('(') ? `-${value}` : `-(${value})`;
    }
    case 'binary':
      return expression.operator === '||'
        ? `concat(${format(expression.left)}, ${format(expression.right)})`
        : `(${format(expression.left)} ${expression.operator} ${format(expression.right)})`;
    case 'isDistinctFrom':
      return `(${format(expression.left)} IS ${expression.negated ? 'NOT ' : ''}DISTINCT FROM ${format(expression.right)})`;
    case 'isNull':
      return `(${format(expression.expression)} IS ${expression.negated ? 'NOT ' : ''}NULL)`;
    case 'between':
      return `(${format(expression.value)} ${expression.negated ? 'NOT ' : ''}BETWEEN ${expression.symmetric ? 'SYMMETRIC ' : ''}${format(expression.lower)} AND ${format(expression.upper)})`;
    case 'in':
      return `(${format(expression.value)} ${expression.negated ? 'NOT ' : ''}IN (${expression.values.map(format).join(', ')}))`;
    case 'like':
      return `(${format(expression.value)} ${expression.negated ? 'NOT ' : ''}LIKE ${format(expression.pattern)}${expression.escape === undefined ? '' : ` ESCAPE ${format(expression.escape)}`})`;
    case 'case': {
      const operand = expression.operand === undefined ? '' : ` ${format(expression.operand)}`;
      const branches = expression.branches.map((branch) => ` WHEN ${format(branch.condition)} THEN ${format(branch.result)}`).join('');
      const otherwise = expression.elseExpression === undefined ? '' : ` ELSE ${format(expression.elseExpression)}`;
      return `(CASE${operand}${branches}${otherwise} END)`;
    }
    case 'call': {
      if (expression.castType !== undefined) {
        const type = source?.match(/\sAS\s+([\s\S]+)\)$/i)?.[1]?.trim()
          .replace(/\s*,\s*/g, ', ').replace(/\s*\(\s*/g, '(').replace(/\s*\)/g, ')') ?? expression.castType;
        return `${expression.tryCast ? 'TRY_CAST' : 'CAST'}(${format(expression.arguments[0]!)} AS ${type})`;
      }
      const name = ['coalesce', 'nullif', 'if', 'try', 'row'].includes(expression.name.toLowerCase())
        ? expression.name.toUpperCase() : expression.name;
      if (expression.name.toLowerCase() === 'array') return `ARRAY[${expression.arguments.map(format).join(',')}]`;
      return `${name}(${expression.arguments.map(format).join(', ')})`;
    }
    default:
      return source ?? '';
  }
}
