import type { TrinoValue } from '../types.js';
import { normalizeName } from './connector.js';
import type {
  ConnectorTableFunction,
  TableFunctionArgumentValue,
} from './connector.js';

const sequenceFunction: ConnectorTableFunction = {
  parameters: [
    { name: 'start', kind: 'scalar', type: 'bigint', required: false, defaultValue: 0n },
    { name: 'stop', kind: 'scalar', type: 'bigint' },
    { name: 'step', kind: 'scalar', type: 'bigint', required: false, defaultValue: 1n },
  ],
  analyze: () => ({
    columns: [{ name: 'sequential_number', type: 'bigint', nullable: false }],
  }),
  execute: async function* (arguments_, _analysis, _session, signal) {
    const start = bigintArgument(arguments_.start, 0n);
    const stop = bigintArgument(arguments_.stop);
    const step = bigintArgument(arguments_.step, 1n);
    if (step === 0n) throw new Error('sequence step must not be zero');
    for (let value = start; step > 0n ? value <= stop : value >= stop; value += step) {
      if (signal.aborted) return;
      yield { sequential_number: value };
    }
  },
};

const excludeColumnsFunction: ConnectorTableFunction = {
  parameters: [
    { name: 'input', kind: 'table' },
    { name: 'columns', kind: 'descriptor' },
  ],
  analyze: (arguments_) => {
    const input = arguments_.input;
    const descriptor = arguments_.columns;
    if (input?.kind !== 'table') throw new Error('exclude_columns input must be a table');
    if (descriptor?.kind !== 'descriptor') throw new Error('exclude_columns columns must be a descriptor');
    const excluded = descriptor.fields === null
      ? new Set(input.columns.map((column) => normalizeName(column.name)))
      : new Set(descriptor.fields.map((field) => normalizeName(field.name)));
    for (const name of excluded) {
      if (!input.columns.some((column) => normalizeName(column.name) === name)) {
        throw new Error(`exclude_columns descriptor column ${name} is not present in the input table`);
      }
    }
    const columns = input.columns.filter((column) => !excluded.has(normalizeName(column.name)));
    return { columns, handle: { excluded: [...excluded] } };
  },
  execute: async function* (arguments_, analysis, _session, signal) {
    const input = arguments_.input;
    if (input?.kind !== 'table') throw new Error('exclude_columns input must be a table');
    const excluded = new Set((analysis.handle as { readonly excluded: readonly string[] } | undefined)?.excluded ?? []);
    for (const row of input.rows) {
      if (signal.aborted) return;
      const output: Record<string, TrinoValue> = {};
      for (const column of analysis.columns) {
        if (!excluded.has(normalizeName(column.name))) output[column.name] = row[column.name] ?? null;
      }
      yield output;
    }
  },
};

export function getBuiltinTableFunction(name: string): ConnectorTableFunction | undefined {
  switch (normalizeName(name)) {
    case 'sequence': return sequenceFunction;
    case 'exclude_columns': return excludeColumnsFunction;
    default: return undefined;
  }
}

function bigintArgument(argument: TableFunctionArgumentValue | undefined, fallback?: bigint): bigint {
  if (argument === undefined) {
    if (fallback !== undefined) return fallback;
    throw new Error('sequence requires a stop argument');
  }
  if (argument.kind !== 'scalar') throw new Error('sequence arguments must be scalar');
  const value = argument.value;
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number' && Number.isSafeInteger(value)) return BigInt(value);
  throw new Error('sequence arguments must be BIGINT values');
}
