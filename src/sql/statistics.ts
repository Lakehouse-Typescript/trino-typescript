import { TrinoSqlError } from './errors.js';
import { trinoExp, trinoLog } from './transcendentals.js';

// Coefficients and numerical methods follow Apache Commons Math 3.6.1.
const lanczos = [
  0.99999999999999709182, 57.156235665862923517, -59.597960355475491248,
  14.136097974741747174, -0.49191381609762019978, 0.33994649984811888699e-4,
  0.46523628927048575665e-4, -0.98374475304879564677e-4, 0.15808870322491248884e-3,
  -0.21026444172410488319e-3, 0.21743961811521264320e-3, -0.16431810653676389022e-3,
  0.84418223983852743293e-4, -0.26190838401581408670e-4, 0.36899182659531622704e-5,
];

const gammaCoefficients = [
  0.57721566490153286061, -0.65587807152025388108, -0.04200263503409523553,
  0.16653861138229148950, -0.04219773455554336748, -0.00962197152787697356,
  0.00721894324666309954, -0.00116516759185906511, -0.00021524167411495097,
  0.00012805028238811619, -0.00002013485478078824, -0.00000125049348214267,
  0.00000113302723198170, -0.00000020563384169776,
];
const gammaNegativeDenominator = [
  1, 0.20361041406680698730, 0.02662053484289492177, 0.00049394497938244688,
  -0.00000851419432440315, -0.00000643045481779353, 0.00000099264184067277,
  -0.00000006077618957228, 0.00000000019575583661,
];
const gammaPositiveNumerator = [
  0.61160951044814158179e-8, 0.68716741130671987362e-8, 0.68201616684961706579e-9,
  0.46868433229488480311e-10, 0.15728330277104462870e-11, -0.12494415722763662132e-12,
  0.43435299374085942552e-14,
];
const gammaPositiveDenominator = [
  1, 0.30569610783652210250, 0.05464213086042296536, 0.00495683009382588731, 0.00026923694661863612,
];
const betaDeltas = [
  0.83333333333333333333e-1, -0.27777777777777777778e-4, 0.79365079365079365079e-7,
  -0.59523809523809523239e-9, 0.84175084175083285329e-11, -0.19175269175185461233e-12,
  0.64102564051032547573e-14, -0.29550651412533823284e-15, 0.17964371635940223872e-16,
  -0.13922896466162779123e-17, 0.13380285501402091560e-18, -0.15424600986796609427e-19,
  0.19770199298095742728e-20, -0.23406566479399705686e-21, 0.17134801496639857541e-22,
];

const inverseErfCoefficients = [
  [-3.6444120640178196996e-21, -1.685059138182016589e-19, 1.2858480715256400167e-18,
    1.115787767802518096e-17, -1.333171662854620906e-16, 2.0972767875968561637e-17,
    6.6376381343583238325e-15, -4.0545662729752068639e-14, -8.1519341976054721522e-14,
    2.6335093153082322977e-12, -1.2975133253453532498e-11, -5.4154120542946279317e-11,
    1.051212273321532285e-09, -4.1126339803469836976e-09, -2.9070369957882005086e-08,
    4.2347877827932403518e-07, -1.3654692000834678645e-06, -1.3882523362786468719e-05,
    0.0001867342080340571352, -0.00074070253416626697512, -0.0060336708714301490533,
    0.24015818242558961693, 1.6536545626831027356],
  [2.2137376921775787049e-09, 9.0756561938885390979e-08, -2.7517406297064545428e-07,
    1.8239629214389227755e-08, 1.5027403968909827627e-06, -4.013867526981545969e-06,
    2.9234449089955446044e-06, 1.2475304481671778723e-05, -4.7318229009055733981e-05,
    6.8284851459573175448e-05, 2.4031110387097893999e-05, -0.0003550375203628474796,
    0.00095328937973738049703, -0.0016882755560235047313, 0.0024914420961078508066,
    -0.0037512085075692412107, 0.005370914553590063617, 1.0052589676941592334, 3.0838856104922207635],
  [-2.7109920616438573243e-11, -2.5556418169965252055e-10, 1.5076572693500548083e-09,
    -3.7894654401267369937e-09, 7.6157012080783393804e-09, -1.4960026627149240478e-08,
    2.9147953450901080826e-08, -6.7711997758452339498e-08, 2.2900482228026654717e-07,
    -9.9298272942317002539e-07, 4.5260625972231537039e-06, -1.9681778105531670567e-05,
    7.5995277030017761139e-05, -0.00021503011930044477347, -0.00013871931833623122026,
    1.0103004648645343977, 4.8499064014085844221],
] as const;

function invalid(message: string): never {
  throw new TrinoSqlError('INVALID_FUNCTION_ARGUMENT', message);
}

function polynomial(coefficients: readonly number[], x: number): number {
  let result = coefficients[coefficients.length - 1]!;
  for (let index = coefficients.length - 2; index >= 0; index--) result = coefficients[index]! + x * result;
  return result;
}

function inverseGammaMinusOne(x: number): number {
  const t = x <= 0.5 ? x : (x - 0.5) - 0.5;
  if (t < 0) {
    const a = 0.61160951044814158179e-8 + t * 0.62473083011646551621e-8;
    let c = gammaCoefficients[13]! + t * (a / polynomial(gammaNegativeDenominator, t));
    for (let index = 12; index >= 1; index--) c = gammaCoefficients[index]! + t * c;
    c = -0.42278433509846713939 + t * c;
    return x > 0.5 ? t * c / x : x * ((c + 0.5) + 0.5);
  }
  let c = gammaCoefficients[13]!
    + (polynomial(gammaPositiveNumerator, t) / polynomial(gammaPositiveDenominator, t)) * t;
  for (let index = 12; index >= 0; index--) c = gammaCoefficients[index]! + t * c;
  return x > 0.5 ? (t / x) * ((c - 0.5) - 0.5) : x * c;
}

function logGammaOnePlus(x: number): number {
  return -Math.log1p(inverseGammaMinusOne(x));
}

function logGamma(x: number): number {
  if (!(x > 0) || !Number.isFinite(x)) return Number.NaN;
  if (x < 0.5) return logGammaOnePlus(x) - trinoLog(x);
  if (x <= 2.5) return logGammaOnePlus((x - 0.5) - 0.5);
  if (x <= 8) {
    const n = Math.floor(x - 1.5);
    let product = 1;
    for (let index = 1; index <= n; index++) product *= x - index;
    return logGammaOnePlus(x - (n + 1)) + trinoLog(product);
  }
  let sum = 0;
  for (let index = lanczos.length - 1; index >= 1; index--) sum += lanczos[index]! / (x + index);
  sum += lanczos[0]!;
  const shifted = x + 607 / 128 + 0.5;
  return (x + 0.5) * trinoLog(shifted) - shifted + 0.9189385332046727 + trinoLog(sum / x);
}

function gamma(x: number): number {
  let product = 1;
  let t = x;
  if (x >= 1) {
    while (t > 2.5) {
      t--;
      product *= t;
    }
    return product / (1 + inverseGammaMinusOne(t - 1));
  }
  return 1 / (x * (1 + inverseGammaMinusOne(x)));
}

function continuedFraction(initial: number, term: (n: number) => readonly [number, number], epsilon: number): number {
  let h = initial === 0 ? 1e-50 : initial;
  let c = h;
  let d = 0;
  for (let n = 1; n <= 100_000; n++) {
    const [a, b] = term(n);
    d = a + b * d;
    if (Math.abs(d) <= 1e-50) d = 1e-50;
    c = a + b / c;
    if (Math.abs(c) <= 1e-50) c = 1e-50;
    d = 1 / d;
    const delta = c * d;
    h *= delta;
    if (!Number.isFinite(h)) break;
    if (Math.abs(delta - 1) < epsilon) return h;
  }
  throw new TrinoSqlError('GENERIC_INTERNAL_ERROR', 'Continued fraction did not converge');
}

function erf(x: number): number {
  if (Number.isNaN(x)) return Number.NaN;
  if (Math.abs(x) > 40) return x > 0 ? 1 : -1;
  const square = x * x;
  if (square === 0) return 0;
  const scale = trinoExp(-square + 0.5 * trinoLog(square) - logGamma(0.5));
  let result: number;
  if (square < 1.5) {
    let term = 2;
    let sum = term;
    for (let n = 1; n < 10_000; n++) {
      term *= square / (0.5 + n);
      sum += term;
      if (Math.abs(term / sum) <= 1e-15) break;
    }
    result = scale * sum;
  } else {
    const fraction = continuedFraction(0.5 + square, (n) => [2 * n + 0.5 + square, n * (0.5 - n)], 1e-15);
    result = 1 - scale / fraction;
  }
  return x < 0 ? -result : result;
}

function inverseErf(x: number): number {
  let w = -trinoLog((1 - x) * (1 + x));
  if (w === Infinity) return x * Infinity;
  let coefficients: readonly number[];
  if (w < 6.25) {
    w -= 3.125;
    coefficients = inverseErfCoefficients[0];
  } else if (w < 16) {
    w = Math.sqrt(w) - 3.25;
    coefficients = inverseErfCoefficients[1];
  } else {
    w = Math.sqrt(w) - 5;
    coefficients = inverseErfCoefficients[2];
  }
  let p = coefficients[0]!;
  for (const coefficient of coefficients.slice(1)) p = coefficient + p * w;
  return p * x;
}

function logGammaSum(a: number, b: number): number {
  const x = (a - 1) + (b - 1);
  if (x <= 0.5) return logGammaOnePlus(1 + x);
  if (x <= 1.5) return logGammaOnePlus(x) + Math.log1p(x);
  return logGammaOnePlus(x - 1) + trinoLog(x * (1 + x));
}

function deltaMinusDeltaSum(a: number, b: number): number {
  const h = a / b;
  const p = h / (1 + h);
  const q = 1 / (1 + h);
  const q2 = q * q;
  const sums = [1];
  for (let index = 1; index < betaDeltas.length; index++) sums.push(1 + (q + q2 * sums[index - 1]!));
  const t = (10 / b) ** 2;
  let w = betaDeltas[betaDeltas.length - 1]! * sums[sums.length - 1]!;
  for (let index = betaDeltas.length - 2; index >= 0; index--) w = t * w + betaDeltas[index]! * sums[index]!;
  return w * p / b;
}

function sumDeltaMinusDeltaSum(a: number, b: number): number {
  const t = (10 / a) ** 2;
  return polynomial(betaDeltas, t) / a + deltaMinusDeltaSum(a, b);
}

function logGammaMinusLogGammaSum(a: number, b: number): number {
  const d = a <= b ? b + (a - 0.5) : a + (b - 0.5);
  const w = a <= b ? deltaMinusDeltaSum(a, b) : deltaMinusDeltaSum(b, a);
  const u = d * Math.log1p(a / b);
  const v = a * (trinoLog(b) - 1);
  return u <= v ? (w - u) - v : (w - v) - u;
}

function logBeta(p: number, q: number): number {
  if (!Number.isFinite(p + q)) return Number.NaN;
  const a = Math.min(p, q);
  const b = Math.max(p, q);
  if (a >= 10) {
    const w = sumDeltaMinusDeltaSum(a, b);
    const h = a / b;
    const c = h / (1 + h);
    const u = -(a - 0.5) * trinoLog(c);
    const v = b * Math.log1p(h);
    const base = (-0.5 * trinoLog(b) + 0.9189385332046727) + w;
    return u <= v ? (base - u) - v : (base - v) - u;
  }
  if (a > 2) {
    if (b > 1000) {
      const n = Math.floor(a - 1);
      let product = 1;
      let reduced = a;
      for (let index = 0; index < n; index++) {
        reduced--;
        product *= reduced / (1 + reduced / b);
      }
      return (trinoLog(product) - n * trinoLog(b)) + (logGamma(reduced) + logGammaMinusLogGammaSum(reduced, b));
    }
    let product = 1;
    let reduced = a;
    while (reduced > 2) {
      reduced--;
      const h = reduced / b;
      product *= h / (1 + h);
    }
    if (b < 10) {
      let secondProduct = 1;
      let second = b;
      while (second > 2) {
        second--;
        secondProduct *= second / (reduced + second);
      }
      return trinoLog(product) + trinoLog(secondProduct)
        + (logGamma(reduced) + (logGamma(second) - logGammaSum(reduced, second)));
    }
    return trinoLog(product) + logGamma(reduced) + logGammaMinusLogGammaSum(reduced, b);
  }
  if (a >= 1) {
    if (b > 2) {
      if (b < 10) {
        let product = 1;
        let reduced = b;
        while (reduced > 2) {
          reduced--;
          product *= reduced / (a + reduced);
        }
        return trinoLog(product) + (logGamma(a) + (logGamma(reduced) - logGammaSum(a, reduced)));
      }
      return logGamma(a) + logGammaMinusLogGammaSum(a, b);
    }
    return logGamma(a) + logGamma(b) - logGammaSum(a, b);
  }
  if (b >= 10) return logGamma(a) + logGammaMinusLogGammaSum(a, b);
  return trinoLog(gamma(a) * gamma(b) / gamma(a + b));
}

function regularizedBeta(x: number, a: number, b: number): number {
  if (Number.isNaN(x) || Number.isNaN(a) || Number.isNaN(b) || x < 0 || x > 1 || a <= 0 || b <= 0) {
    return Number.NaN;
  }
  if (x > (a + 1) / (2 + b + a) && 1 - x <= (b + 1) / (2 + b + a)) {
    return 1 - regularizedBeta(1 - x, b, a);
  }
  const fraction = continuedFraction(1, (n) => {
    const m = n % 2 === 0 ? n / 2 : (n - 1) / 2;
    const numerator = n % 2 === 0
      ? m * (b - m) * x / ((a + 2 * m - 1) * (a + 2 * m))
      : -(a + m) * (a + b + m) * x / ((a + 2 * m) * (a + 2 * m + 1));
    return [1, numerator];
  }, 1e-14);
  return trinoExp(a * trinoLog(x) + b * Math.log1p(-x) - trinoLog(a) - logBeta(a, b)) / fraction;
}

function inverseBeta(a: number, b: number, probability: number): number {
  if (probability === 0 || probability === 1) return probability;
  const objective = (x: number) => (x <= 0 ? 0 : x >= 1 ? 1 : regularizedBeta(x, a, b)) - probability;
  const middle = 0.5;
  const middleValue = objective(middle);
  if (Math.abs(middleValue) <= 1e-15) return middle;
  const lowerValue = -probability;
  if (Math.abs(lowerValue) <= 1e-15) return 0;
  const upperValue = 1 - probability;
  if (Math.abs(upperValue) <= 1e-15) return 1;
  let left = middleValue * lowerValue < 0 ? 0 : middle;
  let right = middleValue * lowerValue < 0 ? middle : 1;
  let fl = left === 0 ? lowerValue : middleValue;
  let fr = right === 1 ? upperValue : middleValue;
  let other = left;
  let fo = fl;
  let d = right - left;
  let e = d;
  // Brent's method uses the same absolute accuracy as Trino's beta distribution.
  for (let iteration = 0; iteration < 1000; iteration++) {
    if (Math.abs(fo) < Math.abs(fr)) {
      left = right;
      right = other;
      other = left;
      fl = fr;
      fr = fo;
      fo = fl;
    }
    const tolerance = 2e-14 * Math.abs(right) + 1e-9;
    const midpoint = 0.5 * (other - right);
    if (Math.abs(midpoint) <= tolerance || fr === 0) return right;
    if (Math.abs(e) < tolerance || Math.abs(fl) <= Math.abs(fr)) {
      d = midpoint;
      e = d;
    } else {
      const s = fr / fl;
      let p: number;
      let q: number;
      if (left === other) {
        p = 2 * midpoint * s;
        q = 1 - s;
      } else {
        q = fl / fo;
        const r = fr / fo;
        p = s * (2 * midpoint * q * (q - r) - (right - left) * (r - 1));
        q = (q - 1) * (r - 1) * (s - 1);
      }
      if (p > 0) q = -q;
      else p = -p;
      const previous = e;
      e = d;
      if (p >= 1.5 * midpoint * q - Math.abs(tolerance * q) || p >= Math.abs(0.5 * previous * q)) {
        d = midpoint;
        e = d;
      } else d = p / q;
    }
    left = right;
    fl = fr;
    right += Math.abs(d) > tolerance ? d : midpoint > 0 ? tolerance : -tolerance;
    fr = objective(right);
    if (fr > 0 && fo > 0 || fr <= 0 && fo <= 0) {
      other = left;
      fo = fl;
      d = right - left;
      e = d;
    }
  }
  throw new TrinoSqlError('GENERIC_INTERNAL_ERROR', 'Beta inverse did not converge');
}

export function statisticalFunction(name: string, values: readonly number[]): number {
  const [a = 0, b = 0, c = 0] = values;
  switch (name) {
    case 'normal_cdf':
      if (!(b > 0)) invalid('standardDeviation must be > 0');
      return 0.5 * (1 + erf((c - a) / (b * Math.sqrt(2))));
    case 'inverse_normal_cdf':
      if (!(c > 0 && c < 1)) invalid('p must be 0 > p > 1');
      if (!(b > 0)) invalid('sd must be > 0');
      return a + b * Math.SQRT2 * inverseErf(2 * c - 1);
    case 'beta_cdf':
    case 'inverse_beta_cdf':
      if (!(c >= 0 && c <= 1)) invalid(name === 'beta_cdf' ? 'value must be 0 >= v >= 1' : 'p must be 0 >= p >= 1');
      if (!(a > 0 && b > 0)) invalid('a, b must be > 0');
      return name === 'beta_cdf' ? c === 0 || c === 1 ? c : regularizedBeta(c, a, b) : inverseBeta(a, b, c);
    case 't_cdf':
    case 't_pdf': {
      if (b < 1) invalid('degrees of freedom must be greater than or equal to 1');
      if (name === 't_cdf' && a === 0) return 0.5;
      if (!Number.isFinite(b)) return Number.NaN;
      if (name === 't_cdf') {
        const beta = regularizedBeta(b / (b + a * a), b / 2, 0.5);
        return a < 0 ? 0.5 * beta : 1 - 0.5 * beta;
      }
      const factor = logGamma((b + 1) / 2) - 0.5 * (trinoLog(Math.PI) + trinoLog(b)) - logGamma(b / 2);
      return trinoExp(factor - (b + 1) / 2 * Math.log(1 + a * a / b));
    }
    default: throw new TrinoSqlError('FUNCTION_NOT_FOUND', `Unknown statistical function ${name}`);
  }
}

export function wilsonInterval(successes: bigint, trials: bigint, z: number, upper: boolean): number {
  if (successes < 0n) invalid('number of successes must not be negative');
  if (trials <= 0n) invalid('number of trials must be positive');
  if (successes > trials) invalid('number of successes must not be larger than number of trials');
  if (!(z >= 0)) invalid('z-score must not be negative');
  const n = Number(trials);
  const p = Number(successes) / n;
  const square = z * z;
  return (p + square / (2 * n) + (upper ? 1 : -1) * z
    * Math.sqrt(p * (1 - p) / n + square / (4 * n * n))) / (1 + square / n);
}
