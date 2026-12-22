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

  constructor(private readonly name: string, private readonly resultType: TrinoType) {
    this.paired = isPairedStatistic(name);
    this.central = name === 'skewness' || name === 'kurtosis';
  }

  add(value: TrinoValue, second: TrinoValue = null): void {
    if (value === null || this.paired && second === null) return;
    this.count++;
    const count = Number(this.count);
    if (!this.paired) {
      const x = statisticNumber(value, false);
      const delta = x - this.meanX;
      if (this.central) {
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
      this.meanX += delta / count;
      this.m2X += delta * (x - this.meanX);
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
    } else if (!this.paired) {
      this.m2X = this.m2X + m2X + dx * dx * b * a / n;
      this.meanX = (b * x + a * this.meanX) / n;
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
        if (this.count < 2n) return null;
        result = this.m2X / (count - 1);
        break;
      case 'var_pop':
      case 'stddev_pop':
        if (this.count === 0n) return null;
        result = this.m2X / count;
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
    if (this.name.startsWith('stddev')) result = Math.sqrt(result);
    if (['corr', 'regr_slope', 'regr_intercept'].includes(this.name) && !Number.isFinite(result)) return null;
    return this.resultType === 'real' ? Math.fround(result) : result;
  }
}
