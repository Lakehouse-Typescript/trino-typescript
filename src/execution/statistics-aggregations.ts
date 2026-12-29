import type { RowValue, TrinoType, TrinoValue } from '../types.js';
import { isDecimalValue, isNumberValue, isRowValue } from '../types.js';
import { decimalToString } from '../sql/decimal.js';
import { numberToDouble } from '../sql/number.js';
import { rowType } from '../sql/complex.js';
import { isPairedStatistic } from '../sql/aggregates.js';

const stateType = rowType([
  { type: 'bigint' }, { type: 'double' }, { type: 'double' },
  { type: 'double' }, { type: 'double' }, { type: 'double' }, { type: 'double' }, { type: 'double' },
]);

export function statisticNumber(value: TrinoValue, real: boolean): number {
  const number = typeof value === 'number' || typeof value === 'bigint' ? Number(value)
    : isDecimalValue(value) ? Number(decimalToString(value))
      : isNumberValue(value) ? numberToDouble(value) : NaN;
  return real ? Math.fround(number) : number;
}

function varianceScale(magnitude: number): number {
  if (!Number.isFinite(magnitude)) return 1;
  return magnitude === 0 ? 0 : 2 ** Math.min(1023, Math.floor(Math.log2(magnitude)));
}

// Keep the mean relative to the first sample. Power-of-two units keep the
// squared differences in range and preserve the spacing of nearby doubles.
class Variance {
  private origin = 0;
  private scale = 0;
  private mean = 0;
  private m2 = 0;

  private rescale(scale: number): void {
    if (scale <= this.scale) return;
    const ratio = this.scale / scale;
    this.mean *= ratio;
    this.m2 = this.m2 * ratio * ratio;
    this.scale = scale;
  }

  add(x: number, count: number): void {
    if (!Number.isFinite(x)) {
      this.m2 = NaN;
      return;
    }
    if (count === 1) this.origin = x;
    if (Math.abs(x) > 2 * this.scale) this.rescale(varianceScale(Math.abs(x)));
    const scale = this.scale || 1;
    const centered = x / scale - this.origin / scale;
    const delta = centered - this.mean;
    this.mean += delta / count;
    this.m2 += delta * (centered - this.mean);
  }

  serialize(count: bigint): RowValue {
    // Older coordinators use count, meanX and m2X. The remaining slots in
    // the same eight-field row carry the centered moments and format version.
    const mean = Number.isNaN(this.m2) ? NaN : (this.origin / (this.scale || 1) + this.mean) * this.scale;
    const m2 = this.m2 * this.scale * this.scale;
    return { kind: 'row', type: stateType, values: [
      count, mean, this.origin, m2, this.mean, this.m2, this.scale, 1,
    ] };
  }

  merge(a: number, b: number, origin: number, mean: number, m2: number, scale: number): void {
    if (a === 0) this.origin = origin;
    this.rescale(scale);
    const unit = this.scale || 1;
    const ratio = scale / unit;
    const delta = (origin / unit - this.origin / unit) + (mean * ratio - this.mean);
    this.mean += delta * (b / (a + b));
    this.m2 += m2 * ratio * ratio + delta * delta * (a * b / (a + b));
  }

  result(name: string, count: number): number {
    const population = name.endsWith('_pop');
    const variance = this.m2 / (population ? count : count - 1);
    if (!name.startsWith('stddev')) return variance * this.scale * this.scale;
    const deviation = Math.sqrt(variance) * this.scale;
    // A population deviation is bounded by the largest absolute input.
    // Rounding a normalized moment up by one bit can cross the finite limit.
    return population && Number.isFinite(variance) ? Math.min(deviation, Number.MAX_VALUE) : deviation;
  }
}

export class StatisticsAccumulator {
  private count = 0n;
  private meanX = 0;
  private meanY = 0;
  private m2X = 0;
  private m2Y = 0;
  private c2 = 0;
  private m3 = 0;
  private m4 = 0;
  private readonly paired: boolean;
  private readonly central: boolean;
  private readonly variance?: Variance;

  constructor(private readonly name: string, private readonly resultType: TrinoType) {
    this.paired = isPairedStatistic(name);
    this.central = name === 'skewness' || name === 'kurtosis';
    if (!this.paired && !this.central) this.variance = new Variance();
  }

  add(value: TrinoValue, second: TrinoValue = null): void {
    if (value === null || this.paired && second === null) return;
    this.count++;
    const count = Number(this.count);
    if (this.variance) {
      this.variance.add(statisticNumber(value, false), count);
      return;
    }
    if (this.central) {
      const x = statisticNumber(value, false);
      const delta = x - this.meanX;
      const deltaN = delta / count;
      const deltaN2 = deltaN * deltaN;
      const dm2 = delta * deltaN * (count - 1);
      const m2 = this.m2X;
      const m3 = this.m3;
      this.meanX += deltaN;
      this.m2X += dm2;
      this.m3 = m3 + dm2 * deltaN * (count - 2) - 3 * deltaN * m2;
      this.m4 += dm2 * deltaN2 * (count * count - 3 * count + 3) + 6 * deltaN2 * m2 - 4 * deltaN * m3;
      return;
    }
    const real = this.resultType === 'real';
    const y = statisticNumber(value, real);
    const x = statisticNumber(second, real);
    const oldX = this.meanX;
    const oldY = this.meanY;
    this.meanX = oldX + (x - oldX) / count;
    this.meanY = oldY + (y - oldY) / count;
    this.c2 += (x - oldX) * (y - this.meanY);
    this.m2X += (x - oldX) * (x - this.meanX);
    this.m2Y += (y - oldY) * (y - this.meanY);
  }

  serialize(): RowValue {
    if (this.variance) return this.variance.serialize(this.count);
    return {
      kind: 'row', type: stateType,
      values: [this.count, this.meanX, this.meanY, this.m2X, this.m2Y, this.c2, this.m3, this.m4],
    };
  }

  merge(state: TrinoValue): void {
    if (state === null) return;
    if (!isRowValue(state) || state.values.length !== 8) throw new Error('Invalid statistics state');
    const [count, x, y, m2X, m2Y, c2, m3, m4] = state.values;
    if (typeof count !== 'bigint' || count < 0n || typeof x !== 'number' || typeof y !== 'number'
      || typeof m2X !== 'number' || typeof m2Y !== 'number' || typeof c2 !== 'number'
      || typeof m3 !== 'number' || typeof m4 !== 'number') {
      throw new Error('Invalid statistics state');
    }
    if (count === 0n) return;
    if (this.variance) {
      if (m4 === 1 && m3 >= 0 && Number.isFinite(m3)) {
        this.variance.merge(Number(this.count), Number(count), y, m2Y, c2, m3);
      } else if (m4 === 0) {
        // Legacy workers send a rounded mean and an unscaled sum of squares.
        const scale = varianceScale(Math.max(Math.abs(x), Math.sqrt(m2X)));
        this.variance.merge(Number(this.count), Number(count), x, 0, m2X / (scale || 1) / (scale || 1), scale);
      } else throw new Error('Invalid statistics state');
      this.count += count;
      return;
    }
    if (this.count === 0n) {
      this.count = count;
      this.meanX = x;
      this.meanY = y;
      this.m2X = m2X;
      this.m2Y = m2Y;
      this.c2 = c2;
      this.m3 = m3;
      this.m4 = m4;
      return;
    }
    const a = Number(this.count);
    const b = Number(count);
    const n = Number(this.count + count);
    const dx = x - this.meanX;
    if (this.central) {
      const m2a = this.m2X;
      const m3a = this.m3;
      const dx2 = dx * dx;
      const dx3 = dx * dx2;
      const dx4 = dx2 * dx2;
      this.meanX = (a * this.meanX + b * x) / n;
      this.m2X = m2a + m2X + dx2 * a * b / n;
      this.m3 = m3a + m3 + dx3 * a * b * (a - b) / (n * n) + 3 * dx * (a * m2X - b * m2a) / n;
      this.m4 += m4 + dx4 * a * b * (a * a - a * b + b * b) / (n * n * n)
        + 6 * dx2 * (a * a * m2X + b * b * m2a) / (n * n) + 4 * dx * (a * m3 - b * m3a) / n;
    } else {
      const dy = y - this.meanY;
      this.m2X = this.m2X + m2X + a * b * dx ** 2 / n;
      this.m2Y = this.m2Y + m2Y + a * b * dy ** 2 / n;
      this.c2 = this.c2 + c2 + dx * dy * a * b / n;
      this.meanX += dx * b / n;
      this.meanY += dy * b / n;
    }
    this.count += count;
  }

  result(): TrinoValue {
    const count = Number(this.count);
    let result: number;
    switch (this.name) {
      case 'variance':
      case 'var_samp':
      case 'stddev':
      case 'stddev_samp':
      case 'var_pop':
      case 'stddev_pop':
        if (this.count < (this.name.endsWith('_pop') ? 1n : 2n)) return null;
        result = this.variance!.result(this.name, count);
        break;
      case 'skewness':
        if (this.count < 3n) return null;
        result = Math.sqrt(count) * this.m3 / Math.pow(this.m2X, 1.5);
        break;
      case 'kurtosis':
        if (this.count < 4n) return null;
        result = (count - 1) * count * (count + 1) / ((count - 2) * (count - 3))
          * this.m4 / (this.m2X * this.m2X) - 3 * (count - 1) * (count - 1) / ((count - 2) * (count - 3));
        break;
      case 'covar_samp':
        if (this.count < 2n) return null;
        result = this.c2 / (count - 1);
        break;
      case 'covar_pop':
        if (this.count === 0n) return null;
        result = this.c2 / count;
        break;
      case 'corr':
        result = this.c2 / Math.sqrt(this.m2X) / Math.sqrt(this.m2Y);
        break;
      case 'regr_slope':
        result = this.c2 / this.m2X;
        break;
      case 'regr_intercept':
        result = this.meanY - this.c2 / this.m2X * this.meanX;
        break;
      default:
        throw new Error(`Unknown statistics aggregate ${this.name}`);
    }
    if (['corr', 'regr_slope', 'regr_intercept'].includes(this.name) && !Number.isFinite(result)) return null;
    return this.resultType === 'real' ? Math.fround(result) : result;
  }
}
