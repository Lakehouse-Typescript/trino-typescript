import { isNumberValue, type TrinoValue } from '../types.js';
import { containsVariantNaN, trinoValueKey } from '../sql/complex.js';

export function hashJoinKey(values: readonly TrinoValue[]): string | undefined {
  if (values.some((value) => value === null)) return undefined;
  if (values.some((value) => isNumberValue(value) && 'special' in value && value.special === 'NaN')) return undefined;
  if (values.some(containsVariantNaN)) return undefined;
  return JSON.stringify(values.map(trinoValueKey));
}

export function joinPartitionForKey(key: string, partitionCount: number): number {
  let hash = 2_166_136_261;
  for (let index = 0; index < key.length; index++) {
    hash ^= key.charCodeAt(index);
    hash = Math.imul(hash, 16_777_619);
  }
  return (hash >>> 0) % partitionCount;
}
