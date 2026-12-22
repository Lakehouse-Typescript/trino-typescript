import { isArrayValue, isGeometryValue, type GeometryValue, type TrinoValue } from '../types.js';
import { arrayType } from '../sql/complex.js';
import { collectGeometries, combineSpatialAggregate, mergeGeometrySrid } from '../sql/geometry-functions.js';

export type SpatialAggregateMode = 'hull' | 'union' | 'collect';

export class SpatialAccumulator {
  private value: GeometryValue | null = null;
  private readonly geometries: GeometryValue[] = [];
  private srid = 0;

  constructor(private readonly mode: SpatialAggregateMode) {}

  add(value: TrinoValue | null): void {
    if (value === null) return;
    if (!isGeometryValue(value)) throw new Error('Invalid geometry aggregate input');
    if (this.mode === 'collect') {
      this.srid = mergeGeometrySrid(this.srid, value.srid);
      this.geometries.push(value);
    } else {
      this.value = combineSpatialAggregate(this.mode, this.value, value);
    }
  }

  serialize(): TrinoValue {
    if (this.mode !== 'collect') return this.value;
    return this.geometries.length === 0 ? null : {
      kind: 'array', type: arrayType('geometry'), values: this.geometries,
    };
  }

  merge(state: TrinoValue): void {
    if (state === null) return;
    if (this.mode !== 'collect') {
      if (!isGeometryValue(state)) throw new Error('Invalid geometry aggregate state');
      this.value = this.value === null ? state : combineSpatialAggregate(this.mode, this.value, state);
      return;
    }
    if (!isArrayValue(state)) throw new Error('Invalid geometry collection aggregate state');
    for (const value of state.values) this.add(value);
  }

  result(): GeometryValue | null {
    if (this.mode !== 'collect') return this.value;
    return this.geometries.length === 0 ? null : collectGeometries(this.geometries);
  }
}
