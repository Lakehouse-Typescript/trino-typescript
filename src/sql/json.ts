import type { JsonNode, JsonValue, TrinoType, TrinoValue } from '../types.js';
import {
  isArrayValue,
  isCharValue,
  isDecimalValue,
  isIntervalValue,
  isJsonValue,
  isMapValue,
  isNumberValue,
  isRowValue,
  isTemporalValue,
} from '../types.js';
import { decimalToString } from './decimal.js';
import { intervalToString } from './interval.js';
import {
  numberAbs,
  numberArithmetic,
  numberCanonicalString,
  numberCompare,
  numberFromParts,
  numberFromString,
  numberNegate,
  numberToString,
} from './number.js';
import { trimCharPadding } from './characters.js';
import { formatTemporalValue } from './temporal.js';
import { TrinoSqlError } from './errors.js';
import { parseComplexType } from './complex.js';
import { formatFloatingPointKey } from './floating-point.js';

export function parseJsonText(text: string): JsonValue {
  return { kind: 'json', value: new JsonParser(text).parse() };
}

export function jsonValueFromNode(value: JsonNode): JsonValue {
  return { kind: 'json', value };
}

export function jsonFormat(value: JsonValue): string {
  return formatNode(value.value);
}

export function jsonNodeKey(value: JsonNode): string {
  return JSON.stringify(jsonNodeKeyParts(value));
}

export function jsonValueFromSqlValue(value: TrinoValue, type?: TrinoType): JsonValue {
  return { kind: 'json', value: nodeFromSqlValue(value, type) };
}

export function jsonNodeToPlainValue(value: JsonNode): unknown {
  switch (value.kind) {
    case 'null': return null;
    case 'boolean': return value.value;
    case 'number': return value.text;
    case 'string': return value.value;
    case 'array': return value.values.map(jsonNodeToPlainValue);
    case 'object': return Object.fromEntries(value.entries.map(({ key, value: item }) => [key, jsonNodeToPlainValue(item)]));
  }
}

export function jsonPathValue(value: JsonNode, path: string): JsonNode | undefined {
  let steps: readonly JsonPathStep[];
  try {
    steps = parseJsonPath(path);
  } catch {
    throw new TrinoSqlError('INVALID_FUNCTION_ARGUMENT', `Invalid JSON path: '${path}'`);
  }
  let current: JsonNode | undefined = value;
  for (const step of steps) {
    if (current === undefined) return undefined;
    if (step.kind === 'member') {
      if (current.kind !== 'object') {
        current = undefined;
      } else {
        let member: JsonNode | undefined;
        for (const entry of current.entries) {
          if (entry.key === step.name) member = entry.value;
        }
        current = member;
      }
    } else if (current.kind === 'array') {
      const index = step.index < 0 ? current.values.length + step.index : step.index;
      current = Number.isSafeInteger(index) && index >= 0 ? current.values[index] : undefined;
    } else {
      current = undefined;
    }
  }
  return current;
}

export function evaluateSqlJsonPath(
  root: JsonNode,
  path: string,
  variables: ReadonlyMap<string, JsonNode> = new Map(),
): readonly JsonNode[] {
  return evaluateSqlJsonPathExpression(root, path, variables, undefined, 'lax');
}

function evaluateSqlJsonPathExpression(
  root: JsonNode,
  expression: string,
  variables: ReadonlyMap<string, JsonNode>,
  currentItem: JsonNode | undefined,
  inheritedMode: 'lax' | 'strict',
): readonly JsonNode[] {
  const parsedMode = extractSqlJsonPathMode(expression, inheritedMode);
  const source = stripSqlJsonPathParentheses(parsedMode.expression);
  const arithmetic = splitSqlJsonPathArithmetic(source);
  if (arithmetic !== undefined) {
    const left = evaluateSqlJsonPathExpression(root, arithmetic.left, variables, currentItem, parsedMode.mode);
    const right = evaluateSqlJsonPathExpression(root, arithmetic.right, variables, currentItem, parsedMode.mode);
    if (left.length !== 1 || right.length !== 1) {
      throw new Error('JSON path arithmetic requires singleton operands');
    }
    const leftNode = left[0]!;
    const rightNode = right[0]!;
    if (leftNode.kind !== 'number' || rightNode.kind !== 'number') {
      throw new Error('JSON path arithmetic requires numeric operands');
    }
    const result = numberArithmetic(arithmetic.operator, numberFromString(leftNode.text), numberFromString(rightNode.text));
    return [{ kind: 'number', text: numberToString(result) }];
  }
  const unary = /^([+-])\s*(.+)$/s.exec(source);
  if (unary !== null) {
    const values = evaluateSqlJsonPathExpression(root, unary[2]!, variables, currentItem, parsedMode.mode);
    return values.map((value) => {
      if (value.kind !== 'number') throw new Error('JSON path unary arithmetic requires numeric items');
      const number = numberFromString(value.text);
      return { kind: 'number', text: numberToString(unary[1] === '-' ? numberNegate(number) : number) };
    });
  }
  const literal = parseSqlJsonPathLiteral(source);
  if (literal !== undefined) return [literal];
  return evaluateSqlJsonPathProgram(root, source, variables, currentItem, parsedMode.mode);
}

function evaluateSqlJsonPathProgram(
  root: JsonNode,
  path: string,
  variables: ReadonlyMap<string, JsonNode>,
  currentItem: JsonNode | undefined,
  inheritedMode: 'lax' | 'strict',
): readonly JsonNode[] {
  const program = parseSqlJsonPath(path, inheritedMode);
  const initial = program.root === 'current'
    ? currentItem
    : program.variable === undefined
      ? root
      : variables.get(program.variable);
  if (initial === undefined) {
    if (program.root === 'current') throw new Error('JSON path current item is not available');
    throw new Error(`JSON path variable $${program.variable} was not passed`);
  }
  let values: readonly JsonNode[] = [initial];
  for (const step of program.steps) {
    if (step.kind === 'member' || step.kind === 'memberWildcard') {
      const inputs = program.mode === 'lax' ? unwrapJsonArrays(values) : values;
      const results: JsonNode[] = [];
      for (const input of inputs) {
        if (input.kind !== 'object') {
          if (program.mode === 'strict') throw new Error('JSON path member accessor requires an object');
          continue;
        }
        const start = results.length;
        for (const entry of input.entries) {
          if (step.kind === 'memberWildcard' || entry.key === step.name) results.push(entry.value);
        }
        if (results.length === start && step.kind === 'member' && program.mode === 'strict') {
          throw new Error(`JSON object has no member ${step.name}`);
        }
      }
      values = results;
      continue;
    }
    if (step.kind === 'descendant') {
      const results: JsonNode[] = [];
      for (const input of values) collectDescendantMembers(input, step.name, results);
      values = results;
      continue;
    }
    if (step.kind === 'arrayWildcard') {
      if (values.length === 1 && values[0]?.kind === 'array') {
        values = values[0].values;
        continue;
      }
      const results: JsonNode[] = [];
      for (const input of values) {
        if (input.kind === 'array') {
          for (const item of input.values) results.push(item);
        } else if (program.mode === 'lax') results.push(input);
        else throw new Error('JSON path wildcard subscript requires an array');
      }
      values = results;
      continue;
    }
    if (step.kind === 'filter') {
      const inputs = program.mode === 'lax' ? unwrapJsonArrays(values) : values;
      values = inputs.filter((input) => evaluateSqlJsonPathPredicate(
        root,
        step.predicate,
        variables,
        input,
        program.mode,
      ) === true);
      continue;
    }
    if (step.kind === 'method') {
      values = evaluateSqlJsonPathMethod(values, step.name, program.mode);
      continue;
    }
    const results: JsonNode[] = [];
    for (const input of values) {
      const array = input.kind === 'array'
        ? input.values
        : program.mode === 'lax'
          ? [input]
          : (() => { throw new Error('JSON path subscript requires an array'); })();
      for (const range of step.ranges) {
        const start = resolveSqlJsonPathIndex(range.start, array.length);
        const end = resolveSqlJsonPathIndex(range.end ?? range.start, array.length);
        if (start > end) {
          if (program.mode === 'strict') throw new Error('JSON path array range start exceeds its end');
          continue;
        }
        for (let index = start; index <= end; index++) {
          const value = array[index];
          if (value === undefined) {
            if (program.mode === 'strict') throw new Error(`JSON array index ${index} is out of bounds`);
            continue;
          }
          results.push(value);
        }
      }
    }
    values = results;
  }
  return values;
}

type SqlJsonPathIndex = number | 'last';
type SqlJsonPathStep =
  | { readonly kind: 'member'; readonly name: string }
  | { readonly kind: 'memberWildcard' }
  | { readonly kind: 'descendant'; readonly name: string }
  | { readonly kind: 'index'; readonly ranges: readonly { readonly start: SqlJsonPathIndex; readonly end?: SqlJsonPathIndex }[] }
  | { readonly kind: 'arrayWildcard' }
  | { readonly kind: 'filter'; readonly predicate: string }
  | { readonly kind: 'method'; readonly name: string };

function parseSqlJsonPath(path: string, inheritedMode: 'lax' | 'strict'): {
  readonly mode: 'lax' | 'strict';
  readonly root: 'context' | 'current';
  readonly variable?: string;
  readonly steps: readonly SqlJsonPathStep[];
} {
  let position = 0;
  let mode = inheritedMode;
  const modeMatch = /^(lax|strict)\s+/i.exec(path);
  if (modeMatch !== null) {
    mode = modeMatch[1]!.toLowerCase() as 'lax' | 'strict';
    position = modeMatch[0].length;
  }
  while (/\s/.test(path[position] ?? '')) position++;
  if (path[position] !== '$' && path[position] !== '@') throw new Error(`Invalid SQL/JSON path ${path}`);
  const root = path[position] === '@' ? 'current' : 'context';
  position++;
  const variableMatch = root === 'context' ? /^[A-Za-z_][\w$]*/.exec(path.slice(position)) : null;
  const variable = variableMatch?.[0];
  if (variable !== undefined) position += variable.length;
  const steps: SqlJsonPathStep[] = [];
  while (position < path.length) {
    while (/\s/.test(path[position] ?? '')) position++;
    if (position >= path.length) break;
    if (path[position] === '?') {
      position++;
      while (/\s/.test(path[position] ?? '')) position++;
      if (path[position] !== '(') throw new Error(`Invalid SQL/JSON filter ${path}`);
      const filter = readBalancedSqlJsonPath(path, position);
      steps.push({ kind: 'filter', predicate: filter.value.trim() });
      position = filter.end;
      continue;
    }
    if (path[position] === '.') {
      position++;
      if (path[position] === '.') {
        position++;
        const member = readSqlJsonPathMember(path, position);
        steps.push({ kind: 'descendant', name: member.name });
        position = member.end;
      } else if (path[position] === '*') {
        position++;
        steps.push({ kind: 'memberWildcard' });
      } else {
        const member = readSqlJsonPathMember(path, position);
        position = member.end;
        while (/\s/.test(path[position] ?? '')) position++;
        if (path[position] === '(') {
          const method = readBalancedSqlJsonPath(path, position);
          if (method.value.trim().length !== 0) throw new Error(`JSON path method ${member.name} takes no arguments`);
          steps.push({ kind: 'method', name: member.name });
          position = method.end;
        } else {
          steps.push({ kind: 'member', name: member.name });
        }
      }
      continue;
    }
    if (path[position] === '[') {
      const bracket = readBalancedSqlJsonPath(path, position);
      const content = bracket.value.trim();
      if (content.startsWith('?')) {
        const filterText = content.slice(1).trim();
        if (!filterText.startsWith('(')) throw new Error(`Invalid SQL/JSON filter ${path}`);
        const filter = readBalancedSqlJsonPath(filterText, 0);
        if (filter.end !== filterText.length) throw new Error(`Invalid SQL/JSON filter ${path}`);
        steps.push({ kind: 'filter', predicate: filter.value.trim() });
        position = bracket.end;
        continue;
      }
      position++;
      while (/\s/.test(path[position] ?? '')) position++;
      if (path[position] === '*') {
        position++;
        while (/\s/.test(path[position] ?? '')) position++;
        if (path[position] !== ']') throw new Error(`Invalid SQL/JSON path ${path}`);
        position++;
        steps.push({ kind: 'arrayWildcard' });
        continue;
      }
      if (path[position] === '"') {
        const member = readPathString(path, position);
        position = member.end;
        while (/\s/.test(path[position] ?? '')) position++;
        if (path[position] !== ']') throw new Error(`Invalid SQL/JSON path ${path}`);
        position++;
        steps.push({ kind: 'member', name: member.value });
        continue;
      }
      const close = bracket.end - 1;
      const subscriptContent = path.slice(position, close).trim();
      const ranges = subscriptContent.split(',').map((part) => {
        const range = /^\s*(last|\d+)\s*(?:to\s*(last|\d+)\s*)?$/i.exec(part);
        if (range === null) throw new Error(`Invalid SQL/JSON array subscript ${part}`);
        const start = parseSqlJsonPathIndex(range[1]!);
        const end = range[2] === undefined ? undefined : parseSqlJsonPathIndex(range[2]);
        if (typeof start === 'number' && typeof end === 'number' && start > end) {
          throw new Error(`Invalid SQL/JSON array range ${part}`);
        }
        return {
          start,
          ...(end === undefined ? {} : { end }),
        };
      });
      position = close + 1;
      steps.push({ kind: 'index', ranges });
      continue;
    }
    throw new Error(`Unsupported SQL/JSON path accessor near ${path.slice(position)}`);
  }
  return { mode, root, ...(variable === undefined ? {} : { variable }), steps };
}

function extractSqlJsonPathMode(
  expression: string,
  inheritedMode: 'lax' | 'strict',
): { readonly mode: 'lax' | 'strict'; readonly expression: string } {
  const match = /^\s*(lax|strict)\s+/i.exec(expression);
  if (match === null) return { mode: inheritedMode, expression: expression.trim() };
  return {
    mode: match[1]!.toLowerCase() as 'lax' | 'strict',
    expression: expression.slice(match[0].length).trim(),
  };
}

function parseSqlJsonPathLiteral(source: string): JsonNode | undefined {
  const value = source.trim();
  if (value === 'true') return { kind: 'boolean', value: true };
  if (value === 'false') return { kind: 'boolean', value: false };
  if (value === 'null') return { kind: 'null' };
  if (/^(?:NaN|[+-]?Infinity)$/i.test(value)) {
    return { kind: 'number', text: numberToString(numberFromString(value)) };
  }
  if (/^[+-]?(?:(?:\d+(?:\.\d*)?)|(?:\.\d+))(?:[eE][+-]?\d+)?$/.test(value)) {
    return { kind: 'number', text: numberToString(numberFromString(value)) };
  }
  if (value.startsWith('"')) {
    const parsed = readPathString(value, 0);
    if (parsed.end === value.length) return { kind: 'string', value: parsed.value };
  }
  return undefined;
}

function stripSqlJsonPathParentheses(source: string): string {
  let value = source.trim();
  while (value.startsWith('(')) {
    const balanced = readBalancedSqlJsonPath(value, 0);
    if (balanced.end !== value.length) break;
    value = balanced.value.trim();
  }
  return value;
}

function splitSqlJsonPathArithmetic(source: string): {
  readonly left: string;
  readonly right: string;
  readonly operator: '+' | '-' | '*' | '/' | '%';
} | undefined {
  for (const operator of ['+', '-'] as const) {
    const index = findLastTopLevelSqlJsonPathOperator(source, [operator], true);
    if (index !== undefined) return { left: source.slice(0, index), right: source.slice(index + 1), operator };
  }
  for (const operator of ['*', '/', '%'] as const) {
    const index = findLastTopLevelSqlJsonPathOperator(source, [operator], false);
    if (index !== undefined) return { left: source.slice(0, index), right: source.slice(index + 1), operator };
  }
  return undefined;
}

function isSqlJsonMemberWildcard(source: string, position: number): boolean {
  if (source[position] !== '*' || source[position - 1] !== '.') return false;
  // Distinguish a trailing decimal point in 12.*3 from a member access in $.item12.*.
  let i = position - 2;
  while (i >= 0 && /\d/.test(source[i]!)) i--;
  return i === position - 2 || /[A-Za-z_$]/.test(source[i] ?? '');
}

function findLastTopLevelSqlJsonPathOperator(source: string, operators: readonly string[], skipUnary: boolean): number | undefined {
  let quote = false;
  let escaped = false;
  let depth = 0;
  let found: number | undefined;
  for (let position = 0; position < source.length; position++) {
    const character = source[position]!;
    if (quote) {
      if (escaped) escaped = false;
      else if (character === '\\') escaped = true;
      else if (character === '"') quote = false;
      continue;
    }
    if (character === '"') {
      quote = true;
      continue;
    }
    if (character === '(' || character === '[') {
      depth++;
      continue;
    }
    if (character === ')' || character === ']') {
      depth--;
      continue;
    }
    if (depth !== 0) continue;
    const operator = operators.find((candidate) => source.startsWith(candidate, position));
    if (operator === undefined) continue;
    if (operator === '*' && isSqlJsonMemberWildcard(source, position)) continue;
    if (skipUnary && (operator === '+' || operator === '-')) {
      const previous = source[position - 1] ?? '';
      const beforePrevious = source[position - 2] ?? '';
      if (/[eE]/.test(previous) && /[\d.]/.test(beforePrevious)) continue;
      let previousPosition = position - 1;
      while (previousPosition >= 0 && /\s/.test(source[previousPosition]!)) previousPosition--;
      if (previousPosition < 0) continue;
      if (/[()+\-*/%<>=!&|,]/.test(source[previousPosition]!) && !isSqlJsonMemberWildcard(source, previousPosition)) continue;
    }
    found = position;
    position += operator.length - 1;
  }
  return found;
}

function readBalancedSqlJsonPath(source: string, start: number): { readonly value: string; readonly end: number } {
  const openings: string[] = [];
  let quote = false;
  let escaped = false;
  for (let position = start; position < source.length; position++) {
    const character = source[position]!;
    if (quote) {
      if (escaped) escaped = false;
      else if (character === '\\') escaped = true;
      else if (character === '"') quote = false;
      continue;
    }
    if (character === '"') {
      quote = true;
      continue;
    }
    if (character === '(' || character === '[') {
      openings.push(character);
      continue;
    }
    if (character === ')' || character === ']') {
      const opening = openings.pop();
      if ((character === ')' && opening !== '(') || (character === ']' && opening !== '[')) {
        throw new Error(`Unbalanced SQL/JSON path delimiter in ${source}`);
      }
      if (openings.length === 0) return { value: source.slice(start + 1, position), end: position + 1 };
    }
  }
  throw new Error(`Unbalanced SQL/JSON path delimiter in ${source}`);
}

type SqlJsonPathTruth = true | false | 'unknown';

function evaluateSqlJsonPathMethod(
  values: readonly JsonNode[],
  method: string,
  mode: 'lax' | 'strict',
): readonly JsonNode[] {
  if (method === 'type') {
    return values.map((value) => ({ kind: 'string', value: jsonNodeType(value) }));
  }
  if (method === 'size') {
    return values.map((value) => {
      if (value.kind === 'array') return { kind: 'number', text: String(value.values.length) };
      if (mode === 'strict') throw new Error('JSON path size() requires an array');
      return { kind: 'number', text: '1' };
    });
  }
  const inputs = mode === 'lax' ? unwrapJsonArrays(values) : values;
  if (method === 'keyvalue') {
    const results: JsonNode[] = [];
    inputs.forEach((value, id) => {
      if (value.kind !== 'object') {
        if (mode === 'strict') throw new Error('JSON path keyvalue() requires an object');
        return;
      }
      for (const entry of value.entries) {
        results.push({
          kind: 'object',
          entries: [
            { key: 'name', value: { kind: 'string', value: entry.key } },
            { key: 'value', value: entry.value },
            { key: 'id', value: { kind: 'number', text: String(id) } },
          ],
        });
      }
    });
    return results;
  }
  if (!['double', 'ceiling', 'floor', 'abs'].includes(method)) {
    throw new Error(`Unsupported JSON path item method ${method}()`);
  }
  const results: JsonNode[] = [];
  for (const value of inputs) {
    try {
      if (method === 'double') {
        if (value.kind !== 'number' && value.kind !== 'string') throw new Error('double() requires a number or string');
        const text = value.kind === 'number' ? value.text : value.value;
        const trimmed = text.trim();
        if (!/^[+-]?(?:(?:\d+(?:\.\d*)?)|(?:\.\d+))(?:[eE][+-]?\d+)?$|^[+-]?(?:Infinity|NaN)$/i.test(trimmed)) {
          throw new Error('double() requires a numeric value');
        }
        const converted = Number(trimmed);
        const numberText = Number.isNaN(converted)
          ? 'NaN'
          : Number.isFinite(converted) && Number.isInteger(converted) && Math.abs(converted) < 1e21
            ? `${String(converted)}.0`
            : String(converted);
        results.push({ kind: 'number', text: numberText });
        continue;
      }
      if (value.kind !== 'number') throw new Error(`${method}() requires a numeric item`);
      const number = numberFromString(value.text);
      if (method === 'abs') {
        results.push({ kind: 'number', text: numberToString(numberAbs(number)) });
      } else {
        results.push({
          kind: 'number',
          text: integerJsonPathResult(number, method === 'ceiling' ? 'ceiling' : 'floor', /[.eE]/.test(value.text)),
        });
      }
    } catch (error) {
      if (mode === 'strict') throw error;
    }
  }
  return results;
}

function integerJsonPathResult(
  value: ReturnType<typeof numberFromString>,
  method: 'ceiling' | 'floor',
  decimalInput: boolean,
): string {
  if ('special' in value) return numberToString(value);
  if (value.scale <= 0) {
    return decimalInput ? `${numberCanonicalString(value)}.0` : numberToString(value);
  }
  const divisor = 10n ** BigInt(value.scale);
  let integer = value.unscaled / divisor;
  const remainder = value.unscaled % divisor;
  if (method === 'ceiling' && remainder > 0n) integer++;
  if (method === 'floor' && remainder < 0n) integer--;
  const result = numberFromParts(integer, 0);
  return decimalInput ? `${numberCanonicalString(result)}.0` : numberToString(result);
}

function jsonNodeType(value: JsonNode): string {
  switch (value.kind) {
    case 'null': return 'null';
    case 'number': return 'number';
    case 'string': return 'string';
    case 'boolean': return 'boolean';
    case 'array': return 'array';
    case 'object': return 'object';
  }
}

function evaluateSqlJsonPathPredicate(
  root: JsonNode,
  predicate: string,
  variables: ReadonlyMap<string, JsonNode>,
  currentItem: JsonNode,
  mode: 'lax' | 'strict',
): SqlJsonPathTruth {
  try {
    const source = predicate.trim();
    const unknownIndex = findLastTopLevelSqlJsonPathKeyword(source, 'is unknown');
    if (unknownIndex !== undefined && source.slice(unknownIndex).trim() === 'is unknown') {
      return evaluateSqlJsonPathPredicate(root, source.slice(0, unknownIndex), variables, currentItem, mode) === 'unknown';
    }
    const disjunction = findLastTopLevelSqlJsonPathOperator(source, ['||'], false);
    if (disjunction !== undefined) {
      return jsonPathOr(
        evaluateSqlJsonPathPredicate(root, source.slice(0, disjunction), variables, currentItem, mode),
        evaluateSqlJsonPathPredicate(root, source.slice(disjunction + 2), variables, currentItem, mode),
      );
    }
    const conjunction = findLastTopLevelSqlJsonPathOperator(source, ['&&'], false);
    if (conjunction !== undefined) {
      return jsonPathAnd(
        evaluateSqlJsonPathPredicate(root, source.slice(0, conjunction), variables, currentItem, mode),
        evaluateSqlJsonPathPredicate(root, source.slice(conjunction + 2), variables, currentItem, mode),
      );
    }
    const stripped = stripSqlJsonPathParentheses(source);
    if (stripped.startsWith('!')) {
      return jsonPathNot(evaluateSqlJsonPathPredicate(root, stripped.slice(1), variables, currentItem, mode));
    }
    const exists = /^exists\s*/.exec(stripped);
    if (exists !== null && stripped[exists[0].length] === '(') {
      const argument = readBalancedSqlJsonPath(stripped, exists[0].length);
      if (argument.end !== stripped.length) throw new Error(`Invalid JSON path exists predicate ${stripped}`);
      try {
        return evaluateSqlJsonPathExpression(root, argument.value, variables, currentItem, mode).length > 0;
      } catch {
        return 'unknown';
      }
    }
    const comparison = findLastTopLevelSqlJsonPathOperator(
      stripped,
      ['==', '<>', '!=', '<=', '>=', '<', '>'],
      false,
    );
    if (comparison !== undefined) {
      const operator = ['==', '<>', '!=', '<=', '>=', '<', '>']
        .find((candidate) => stripped.startsWith(candidate, comparison))!;
      const left = evaluateSqlJsonPathExpression(root, stripped.slice(0, comparison), variables, currentItem, mode);
      const right = evaluateSqlJsonPathExpression(root, stripped.slice(comparison + operator.length), variables, currentItem, mode);
      return compareJsonPathSequences(left, right, operator, mode);
    }
    const startsWithIndex = findLastTopLevelSqlJsonPathKeyword(stripped, 'starts with');
    if (startsWithIndex !== undefined) {
      const left = evaluateSqlJsonPathExpression(root, stripped.slice(0, startsWithIndex), variables, currentItem, mode);
      const right = evaluateSqlJsonPathExpression(root, stripped.slice(startsWithIndex + 'starts with'.length), variables, currentItem, mode);
      if (right.length !== 1 || right[0]!.kind !== 'string') return 'unknown';
      let hadError = false;
      let foundMatch = false;
      for (const value of left) {
        if (value.kind !== 'string') {
          hadError = true;
          if (mode === 'lax') return 'unknown';
          continue;
        }
        if (value.value.startsWith(right[0]!.value)) {
          foundMatch = true;
          if (mode === 'lax') return true;
        }
      }
      return hadError ? 'unknown' : foundMatch;
    }
    const values = evaluateSqlJsonPathExpression(root, stripped, variables, currentItem, mode);
    return values.length === 1 && values[0]!.kind === 'boolean' ? values[0]!.value : 'unknown';
  } catch {
    return 'unknown';
  }
}

function jsonPathAnd(left: SqlJsonPathTruth, right: SqlJsonPathTruth): SqlJsonPathTruth {
  if (left === false || right === false) return false;
  if (left === 'unknown' || right === 'unknown') return 'unknown';
  return true;
}

function jsonPathOr(left: SqlJsonPathTruth, right: SqlJsonPathTruth): SqlJsonPathTruth {
  if (left === true || right === true) return true;
  if (left === 'unknown' || right === 'unknown') return 'unknown';
  return false;
}

function jsonPathNot(value: SqlJsonPathTruth): SqlJsonPathTruth {
  return value === 'unknown' ? 'unknown' : !value;
}

function compareJsonPathSequences(
  left: readonly JsonNode[],
  right: readonly JsonNode[],
  operator: string,
  mode: 'lax' | 'strict',
): SqlJsonPathTruth {
  let hadError = false;
  let foundMatch = false;
  for (const leftValue of left) {
    for (const rightValue of right) {
      const result = compareJsonPathScalars(leftValue, rightValue, operator);
      if (result === true) {
        foundMatch = true;
        if (mode === 'lax') return true;
      }
      if (result === 'unknown') {
        hadError = true;
        if (mode === 'lax') return 'unknown';
      }
    }
  }
  return hadError ? 'unknown' : foundMatch;
}

function compareJsonPathScalars(left: JsonNode, right: JsonNode, operator: string): SqlJsonPathTruth {
  if (left.kind === 'null' || right.kind === 'null') {
    return operator === '==' && left.kind === 'null' && right.kind === 'null';
  }
  if (left.kind !== right.kind || left.kind === 'array' || left.kind === 'object') return 'unknown';
  let order: number;
  if (left.kind === 'number' && right.kind === 'number') {
    order = numberCompare(numberFromString(left.text), numberFromString(right.text));
  } else if (left.kind === 'string' && right.kind === 'string') {
    order = left.value < right.value ? -1 : left.value > right.value ? 1 : 0;
  } else if (left.kind === 'boolean' && right.kind === 'boolean') {
    if (operator !== '==' && operator !== '!=' && operator !== '<>') return 'unknown';
    order = left.value === right.value ? 0 : left.value ? 1 : -1;
  } else {
    return 'unknown';
  }
  switch (operator) {
    case '==': return order === 0;
    case '!=':
    case '<>': return order !== 0;
    case '<': return order < 0;
    case '>': return order > 0;
    case '<=': return order <= 0;
    case '>=': return order >= 0;
    default: return 'unknown';
  }
}

function findLastTopLevelSqlJsonPathKeyword(source: string, keyword: string): number | undefined {
  let quote = false;
  let escaped = false;
  let depth = 0;
  let found: number | undefined;
  for (let position = 0; position <= source.length - keyword.length; position++) {
    const character = source[position]!;
    if (quote) {
      if (escaped) escaped = false;
      else if (character === '\\') escaped = true;
      else if (character === '"') quote = false;
      continue;
    }
    if (character === '"') {
      quote = true;
      continue;
    }
    if (character === '(' || character === '[') {
      depth++;
      continue;
    }
    if (character === ')' || character === ']') {
      depth--;
      continue;
    }
    if (depth !== 0 || !source.startsWith(keyword, position)) continue;
    const previous = source[position - 1] ?? ' ';
    const next = source[position + keyword.length] ?? ' ';
    if (!/\s/.test(previous) || !/\s/.test(next)) continue;
    found = position;
  }
  return found;
}

function readSqlJsonPathMember(path: string, start: number): { readonly name: string; readonly end: number } {
  if (path[start] === '"') {
    const member = readPathString(path, start);
    return { name: member.value, end: member.end };
  }
  const member = /^[A-Za-z_][\w$]*/.exec(path.slice(start));
  if (member === null) throw new Error(`Invalid SQL/JSON member accessor ${path}`);
  return { name: member[0], end: start + member[0].length };
}

function parseSqlJsonPathIndex(value: string): SqlJsonPathIndex {
  if (value.toLowerCase() === 'last') return 'last';
  const index = Number(value);
  if (!Number.isSafeInteger(index)) throw new Error(`Invalid SQL/JSON array index ${value}`);
  return index;
}

function resolveSqlJsonPathIndex(value: SqlJsonPathIndex, length: number): number {
  return value === 'last' ? length - 1 : value;
}

function unwrapJsonArrays(values: readonly JsonNode[]): readonly JsonNode[] {
  const result: JsonNode[] = [];
  const append = (value: JsonNode): void => {
    if (value.kind === 'array') value.values.forEach(append);
    else result.push(value);
  };
  values.forEach(append);
  return result;
}

function collectDescendantMembers(value: JsonNode, name: string, output: JsonNode[]): void {
  if (value.kind === 'array') {
    value.values.forEach((child) => collectDescendantMembers(child, name, output));
  } else if (value.kind === 'object') {
    for (const entry of value.entries) {
      if (entry.key === name) output.push(entry.value);
      collectDescendantMembers(entry.value, name, output);
    }
  }
}

export function jsonNodeScalarText(value: JsonNode): string | null {
  switch (value.kind) {
    case 'null': return null;
    case 'boolean': return String(value.value);
    case 'number': return value.text;
    case 'string': return value.value;
    default: throw new Error('JSON value is not a scalar');
  }
}

export function jsonNodesEqual(left: JsonNode, right: JsonNode): boolean {
  return jsonNodeKey(left) === jsonNodeKey(right);
}

function jsonNodeKeyParts(value: JsonNode): unknown {
  switch (value.kind) {
    case 'null': return ['null'];
    case 'boolean': return ['boolean', value.value];
    case 'number': return ['number', canonicalNumber(value.text)];
    case 'string': return ['string', value.value];
    case 'array': return ['array', value.values.map(jsonNodeKeyParts)];
    case 'object': {
      const entries = value.entries.map(({ key, value: item }) => [key, jsonNodeKeyParts(item)] as const)
        .sort((left, right) => {
          const leftKey = JSON.stringify(left);
          const rightKey = JSON.stringify(right);
          return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0;
        });
      return ['object', entries];
    }
  }
}

function canonicalNumber(text: string): string {
  const match = /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(text);
  if (match === null) return text;
  const sign = match[1] === '-' ? '-' : '';
  const integer = match[2] ?? '0';
  const fraction = match[3] ?? '';
  const exponent = Number(match[4] ?? '0');
  let digits = (integer + fraction).replace(/^0+/, '');
  if (digits === '') return '0';
  let scale = fraction.length - exponent;
  while (scale > 0 && digits.endsWith('0')) {
    digits = digits.slice(0, -1);
    scale--;
  }
  return `${sign}${digits}e${-scale}`;
}

function nodeFromSqlValue(value: TrinoValue, type?: TrinoType): JsonNode {
  if (value === null) return { kind: 'null' };
  if (isJsonValue(value)) return value.value;
  if (isCharValue(value)) return { kind: 'string', value: trimCharPadding(value.value) };
  if (typeof value === 'boolean') return { kind: 'boolean', value };
  if (typeof value === 'string') return { kind: 'string', value };
  if (typeof value === 'bigint') return { kind: 'number', text: value.toString() };
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return { kind: 'string', value: String(value) };
    if (type === 'real' || type === 'double') {
      return { kind: 'number', text: formatFloatingPointKey(value, type === 'real') };
    }
    const text = JSON.stringify(value);
    if (text === undefined) throw new Error('Cannot cast a non-finite number to JSON');
    return { kind: 'number', text };
  }
  if (isDecimalValue(value)) return { kind: 'number', text: decimalToString(value) };
  if (isNumberValue(value)) {
    if ('special' in value) throw new Error(`Cannot cast ${value.special} to JSON`);
    return { kind: 'number', text: numberToString(value) };
  }
  if (isTemporalValue(value)) return { kind: 'string', value: formatTemporalValue(value) };
  if (isIntervalValue(value)) return { kind: 'string', value: intervalToString(value) };
  if (isArrayValue(value)) {
    const descriptor = parseComplexType(value.type);
    return {
      kind: 'array',
      values: value.values.map((item) => nodeFromSqlValue(item, descriptor?.kind === 'array' ? descriptor.elementType : undefined)),
    };
  }
  if (isRowValue(value)) {
    const descriptor = parseComplexType(value.type);
    return {
      kind: 'object',
      entries: value.values.map((item, index) => {
        const field = descriptor?.kind === 'row' ? descriptor.fields[index] : undefined;
        return { key: field?.name ?? '', value: nodeFromSqlValue(item, field?.type) };
      }),
    };
  }
  if (isMapValue(value)) {
    const descriptor = parseComplexType(value.type);
    const keyType = descriptor?.kind === 'map' ? descriptor.keyType : undefined;
    const valueType = descriptor?.kind === 'map' ? descriptor.valueType : undefined;
    const entries = value.entries.map(([key, item]) => {
      const text = typeof key === 'string' ? key
        : isCharValue(key) ? trimCharPadding(key.value)
          : typeof key === 'bigint' || typeof key === 'boolean' ? String(key)
            : typeof key === 'number' ? formatFloatingPointKey(key, keyType === 'real')
              : isDecimalValue(key) ? decimalToString(key) : undefined;
      if (text === undefined) throw new Error('Unsupported JSON object key type');
      return { key: text, value: nodeFromSqlValue(item, valueType) };
    });
    return {
      kind: 'object',
      entries: entries.sort((left, right) => left.key < right.key ? -1 : left.key > right.key ? 1 : 0),
    };
  }
  if (value instanceof Uint8Array) throw new Error('Cannot cast VARBINARY to JSON');
  throw new Error('Cannot cast value to JSON');
}

function formatNode(value: JsonNode): string {
  switch (value.kind) {
    case 'null': return 'null';
    case 'boolean': return value.value ? 'true' : 'false';
    case 'number': return value.text;
    case 'string': return JSON.stringify(value.value);
    case 'array': return `[${value.values.map(formatNode).join(',')}]`;
    case 'object': return `{${value.entries.map(({ key, value: item }) => `${JSON.stringify(key)}:${formatNode(item)}`).join(',')}}`;
  }
}

type JsonPathStep = { readonly kind: 'member'; readonly name: string }
  | { readonly kind: 'index'; readonly index: number };

function parseJsonPath(path: string): readonly JsonPathStep[] {
  let position = 0;
  while (/\s/.test(path[position] ?? '')) position++;
  if (path[position] !== '$') throw new Error(`Invalid JSON path ${path}`);
  position++;
  const steps: JsonPathStep[] = [];
  while (position < path.length) {
    while (/\s/.test(path[position] ?? '')) position++;
    if (position >= path.length) break;
    if (path[position] === '.') {
      position++;
      if (path[position] === '"') {
        const parsed = readPathString(path, position);
        steps.push({ kind: 'member', name: parsed.value });
        position = parsed.end;
        continue;
      }
      const start = position;
      while (position < path.length && !'.['.includes(path[position]!)) position++;
      const name = path.slice(start, position).trim();
      if (name.length === 0) throw new Error(`Invalid JSON path ${path}`);
      steps.push({ kind: 'member', name });
      continue;
    }
    if (path[position] === '[') {
      position++;
      while (/\s/.test(path[position] ?? '')) position++;
      if (path[position] === '"') {
        const parsed = readPathString(path, position);
        position = parsed.end;
        while (/\s/.test(path[position] ?? '')) position++;
        if (path[position] !== ']') throw new Error(`Invalid JSON path ${path}`);
        position++;
        steps.push({ kind: 'member', name: parsed.value });
        continue;
      }
      const close = path.indexOf(']', position);
      if (close < 0) throw new Error(`Invalid JSON path ${path}`);
      const part = path.slice(position, close).trim();
      if (/^-?\d+$/.test(part)) {
        const index = Number(part);
        if (!Number.isSafeInteger(index)) throw new Error(`Invalid JSON path ${path}`);
        steps.push({ kind: 'index', index });
      } else if (/^[A-Za-z_][\w$ -]*$/.test(part) && part.length > 0) {
        steps.push({ kind: 'member', name: part });
      } else {
        throw new Error(`Invalid JSON path ${path}`);
      }
      position = close + 1;
      continue;
    }
    throw new Error(`Invalid JSON path ${path}`);
  }
  return steps;
}

function readPathString(source: string, start: number): { readonly value: string; readonly end: number } {
  let position = start + 1;
  while (position < source.length) {
    if (source[position] === '\\') {
      position += 2;
      continue;
    }
    if (source[position] === '"') {
      const token = source.slice(start, position + 1);
      let value: unknown;
      try {
        value = JSON.parse(token) as unknown;
      } catch {
        throw new Error(`Invalid JSON path ${source}`);
      }
      if (typeof value !== 'string') throw new Error(`Invalid JSON path ${source}`);
      return { value, end: position + 1 };
    }
    position++;
  }
  throw new Error(`Invalid JSON path ${source}`);
}

class JsonParser {
  #position = 0;

  constructor(private readonly source: string) {}

  parse(): JsonNode {
    const value = this.parseValue(0);
    this.skipWhitespace();
    if (this.#position !== this.source.length) this.fail('Unexpected content after JSON value');
    return value;
  }

  private parseValue(depth: number): JsonNode {
    this.skipWhitespace();
    if (depth > 1024) this.fail('JSON value exceeds maximum nesting depth');
    const current = this.source[this.#position];
    if (current === '"') return { kind: 'string', value: this.parseString() };
    if (current === '[') return this.parseArray(depth + 1);
    if (current === '{') return this.parseObject(depth + 1);
    if (current === 't') return this.parseKeyword('true', { kind: 'boolean', value: true });
    if (current === 'f') return this.parseKeyword('false', { kind: 'boolean', value: false });
    if (current === 'n') return this.parseKeyword('null', { kind: 'null' });
    return this.parseNumber();
  }

  private parseArray(depth: number): JsonNode {
    this.#position++;
    this.skipWhitespace();
    const values: JsonNode[] = [];
    if (this.consume(']')) return { kind: 'array', values };
    while (true) {
      values.push(this.parseValue(depth));
      this.skipWhitespace();
      if (this.consume(']')) return { kind: 'array', values };
      if (!this.consume(',')) this.fail('Expected , or ] in JSON array');
    }
  }

  private parseObject(depth: number): JsonNode {
    this.#position++;
    this.skipWhitespace();
    const entries: { key: string; value: JsonNode }[] = [];
    if (this.consume('}')) return { kind: 'object', entries };
    while (true) {
      this.skipWhitespace();
      if (this.source[this.#position] !== '"') this.fail('Expected a string key in JSON object');
      const key = this.parseString();
      this.skipWhitespace();
      if (!this.consume(':')) this.fail('Expected : after JSON object key');
      entries.push({ key, value: this.parseValue(depth) });
      this.skipWhitespace();
      if (this.consume('}')) return { kind: 'object', entries };
      if (!this.consume(',')) this.fail('Expected , or } in JSON object');
    }
  }

  private parseString(): string {
    const start = this.#position;
    this.#position++;
    while (this.#position < this.source.length) {
      const character = this.source[this.#position]!;
      if (character === '\\') {
        this.#position += 2;
        continue;
      }
      if (character === '"') {
        this.#position++;
        let value: unknown;
        try {
          value = JSON.parse(this.source.slice(start, this.#position)) as unknown;
        } catch {
          this.fail('Invalid JSON string');
        }
        if (typeof value !== 'string') this.fail('Invalid JSON string');
        validateUnicode(value, () => this.fail('JSON strings must contain Unicode scalar values'));
        return value;
      }
      if (character.charCodeAt(0) < 0x20) this.fail('Unescaped control character in JSON string');
      this.#position++;
    }
    this.fail('Unterminated JSON string');
  }

  private parseNumber(): JsonNode {
    const start = this.#position;
    const match = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(this.source.slice(start));
    if (match === null) this.fail('Expected a JSON value');
    this.#position += match[0].length;
    const next = this.source[this.#position];
    if (next !== undefined && !/[\s,\]}]/.test(next)) this.fail('Invalid JSON number');
    let text = match[0];
    if (/[eE]/.test(text)) {
      const numericValue = Number(text);
      if (!Number.isFinite(numericValue)) this.fail('Exponent-form JSON number is out of range');
      const formatted = JSON.stringify(numericValue);
      if (formatted === undefined) this.fail('Exponent-form JSON number is out of range');
      text = formatted;
    }
    return { kind: 'number', text, ...(/[eE]/.test(match[0]) ? { floating: true as const,
      ...(Object.is(Number(match[0]), -0) ? { negativeZero: true as const } : {}) } : {}) };
  }

  private parseKeyword<T extends JsonNode>(keyword: string, value: T): T {
    if (this.source.slice(this.#position, this.#position + keyword.length) !== keyword) {
      this.fail('Invalid JSON value');
    }
    this.#position += keyword.length;
    const next = this.source[this.#position];
    if (next !== undefined && !/[\s,\]}]/.test(next)) this.fail('Invalid JSON value');
    return value;
  }

  private skipWhitespace(): void {
    while (/[\t\n\r ]/.test(this.source[this.#position] ?? '')) this.#position++;
  }

  private consume(character: string): boolean {
    if (this.source[this.#position] !== character) return false;
    this.#position++;
    return true;
  }

  private fail(message: string): never {
    throw new Error(`${message} at position ${this.#position}`);
  }
}

function validateUnicode(value: string, fail: () => never): void {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) fail();
      index++;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      fail();
    }
  }
}
