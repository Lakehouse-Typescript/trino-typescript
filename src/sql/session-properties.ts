/*
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */
import type { QueryStatement } from './ast.js';
import { normalizeName } from '../connectors/connector.js';
import type { QueryEvaluationContext, SessionContext, TrinoValue } from '../types.js';
import {
  isCharValue,
  isDecimalValue,
  isIntervalValue,
  isNumberValue,
  isTemporalValue,
} from '../types.js';
import { evaluate } from './evaluator.js';
import { trimCharPadding } from './characters.js';
import { decimalToString } from './decimal.js';
import { intervalToString } from './interval.js';
import { numberCanonicalString } from './number.js';
import { formatTemporalValue } from './temporal.js';
import { SqlParseError } from './lexer.js';
import { TrinoSqlError } from './errors.js';

export type JoinDistributionType = 'AUTOMATIC' | 'BROADCAST' | 'PARTITIONED';
export type JoinReorderingStrategy = 'AUTOMATIC' | 'ELIMINATE_CROSS_JOINS' | 'NONE';

const dataSizeMultipliers: Readonly<Record<string, number>> = {
  B: 1,
  KB: 1024,
  KIB: 1024,
  MB: 1024 ** 2,
  MIB: 1024 ** 2,
  GB: 1024 ** 3,
  GIB: 1024 ** 3,
  TB: 1024 ** 4,
  TIB: 1024 ** 4,
  PB: 1024 ** 5,
  PIB: 1024 ** 5,
};

export function parseJoinDistributionType(value: string): JoinDistributionType {
  const normalized = value.trim().toUpperCase();
  if (normalized === 'AUTOMATIC' || normalized === 'BROADCAST' || normalized === 'PARTITIONED') {
    return normalized;
  }
  throw new SqlParseError(`Invalid value '${value}' for session property 'join_distribution_type'`, 0);
}

export function parseJoinReorderingStrategy(value: string): JoinReorderingStrategy {
  const normalized = value.trim().toUpperCase();
  if (normalized === 'AUTOMATIC' || normalized === 'ELIMINATE_CROSS_JOINS' || normalized === 'NONE') {
    return normalized;
  }
  throw new SqlParseError(`Invalid value '${value}' for session property 'join_reordering_strategy'`, 0);
}

export function parseMaxReorderedJoins(value: string): number {
  const normalized = value.trim();
  const maximum = Number(normalized);
  if (!/^\d+$/.test(normalized) || !Number.isSafeInteger(maximum) || maximum < 2 || maximum > 62) {
    throw new SqlParseError(`Invalid value '${value}' for session property 'max_reordered_joins'`, 0);
  }
  return maximum;
}

export function parsePartitionCount(value: string, property: string): number {
  const normalized = value.trim();
  const count = Number(normalized);
  const maximum = property === 'fault_tolerant_execution_max_partition_count' ? 1000 : 2147483647;
  if (!/^[+-]?\d+$/.test(normalized) || !Number.isSafeInteger(count) || count < -2147483648 || count > 2147483647) {
    throw new TrinoSqlError('INVALID_SESSION_PROPERTY', "Invalid value '" + value + "' for session property " + property);
  }
  if (count < 1) throw new TrinoSqlError('INVALID_SESSION_PROPERTY', property + ' must be equal or greater than 1');
  if (count > maximum) throw new TrinoSqlError('INVALID_SESSION_PROPERTY', property + ' must be equal or less than ' + maximum);
  return count;
}

export function spatialPartitionCount(properties: Readonly<Record<string, string>>): number {
  const entries = Object.entries(properties);
  const get = (name: string): string | undefined => entries.find(([key]) => normalizeName(key) === name)?.[1];
  const hash = get('max_hash_partition_count');
  const faultTolerant = get('fault_tolerant_execution_max_partition_count');
  const hashCount = hash === undefined ? 100 : parsePartitionCount(hash, 'max_hash_partition_count');
  const faultTolerantCount = faultTolerant === undefined ? 50 : parsePartitionCount(faultTolerant, 'fault_tolerant_execution_max_partition_count');
  return get('retry_policy')?.toUpperCase() === 'TASK' ? faultTolerantCount : hashCount;
}

export function parseDataSizeBytes(value: string): number {
  const match = /^(\d+(?:\.\d+)?)\s*([A-Z]+)$/i.exec(value.trim());
  const multiplier = match?.[2] === undefined ? undefined : dataSizeMultipliers[match[2].toUpperCase()];
  const amount = match?.[1] === undefined ? Number.NaN : Number(match[1]);
  const bytes = amount * (multiplier ?? 0);
  if (multiplier === undefined || !Number.isFinite(bytes) || !Number.isSafeInteger(bytes)) {
    throw new SqlParseError(
      `Invalid value '${value}' for session property 'join_max_broadcast_table_size'`,
      0,
    );
  }
  return bytes;
}

export function applyQuerySessionProperties(
  statement: QueryStatement,
  session: SessionContext,
  evaluationContext: QueryEvaluationContext,
): SessionContext {
  const overrides = statement.sessionProperties;
  if (overrides === undefined || overrides.length === 0) return session;

  const properties = Object.assign(Object.create(null) as Record<string, string>, session.properties);
  const seen = new Set<string>();
  for (const override of overrides) {
    const normalizedName = normalizeName(override.name);
    if (seen.has(normalizedName)) {
      throw new SqlParseError('Session property ' + override.name + ' is specified more than once', 0);
    }
    seen.add(normalizedName);

    let value: TrinoValue;
    try {
      value = evaluate(override.value, {}, evaluationContext);
    } catch (error) {
      throw new SqlParseError(error instanceof Error ? error.message : String(error), 0);
    }
    const serialized = sessionPropertyValue(value);
    if (normalizedName === 'max_hash_partition_count' || normalizedName === 'fault_tolerant_execution_max_partition_count') {
      parsePartitionCount(serialized, normalizedName);
    }
    const existingName = Object.keys(properties)
      .find((name) => normalizeName(name) === normalizedName);
    if (existingName !== undefined) delete properties[existingName];
    properties[override.name] = serialized;
  }
  return { ...session, properties };
}

export function sessionPropertyValue(value: TrinoValue): string {
  if (value === null) throw new SqlParseError('Session property values cannot be NULL', 0);
  if (typeof value === 'string' || typeof value === 'boolean'
    || typeof value === 'number' || typeof value === 'bigint') {
    return String(value);
  }
  if (value instanceof Uint8Array) return Buffer.from(value).toString('base64');
  if (isDecimalValue(value)) return decimalToString(value);
  if (isNumberValue(value)) return numberCanonicalString(value);
  if (isTemporalValue(value)) return formatTemporalValue(value);
  if (isIntervalValue(value)) return intervalToString(value);
  if (isCharValue(value)) return trimCharPadding(value.value);
  throw new SqlParseError('Session property values must be scalar', 0);
}
