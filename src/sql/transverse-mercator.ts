export interface CoordinateProjection {
  forward(coordinate: number[]): number[];
  inverse(coordinate: number[]): number[];
}

export function transverseMercator(wkt: string): CoordinateProjection | undefined {
  if (!/\bMETHOD\["Transverse Mercator"/.test(wkt)) return undefined;
  const ellipsoid = /\bELLIPSOID\["[^"]+",\s*([\d.]+),\s*([\d.]+)/.exec(wkt);
  if (ellipsoid === null) return undefined;
  const parameters = new Map<string, number>();
  for (const match of wkt.matchAll(/\bPARAMETER\["([^"]+)",\s*([-+\d.eE]+),\s*(ANGLEUNIT|LENGTHUNIT|SCALEUNIT)\["[^"]+",\s*([-+\d.eE]+)/g)) {
    parameters.set(match[1]!, Number(match[2]) * Number(match[4]));
  }
  const unit = Number([...wkt.matchAll(/\bLENGTHUNIT\["[^"]+",\s*([-+\d.eE]+)/g)].at(-1)?.[1] ?? 1);
  const prime = /\bPRIMEM\["[^"]+",\s*([-+\d.eE]+),\s*ANGLEUNIT\["[^"]+",\s*([-+\d.eE]+)/.exec(wkt);
  const lon0 = (parameters.get('Longitude of natural origin') ?? 0) + (prime === null ? 0 : Number(prime[1]) * Number(prime[2]));
  const lat0 = parameters.get('Latitude of natural origin') ?? 0;
  const scale = parameters.get('Scale factor at natural origin') ?? 1;
  const x0 = parameters.get('False easting') ?? 0, y0 = parameters.get('False northing') ?? 0;
  const a = Number(ellipsoid[1]), rf = Number(ellipsoid[2]);
  const f = rf === 0 ? 0 : 1 / rf, e = Math.sqrt(f * (2 - f));
  const n = f / (2 - f), n2 = n * n, n3 = n2 * n, n4 = n2 * n2;
  const forward = [
    n / 2 - 2 / 3 * n2 + 5 / 16 * n3 + 41 / 180 * n4,
    13 / 48 * n2 - 3 / 5 * n3 + 557 / 1440 * n4,
    61 / 240 * n3 - 103 / 140 * n4,
    49561 / 161280 * n4,
  ];
  const inverse = [
    n / 2 - 2 / 3 * n2 + 37 / 96 * n3 - n4 / 360,
    n2 / 48 + n3 / 15 - 437 / 1440 * n4,
    17 / 480 * n3 - 37 / 840 * n4,
    4397 / 161280 * n4,
  ];
  const radius = a * scale * (1 + n2 / 4 + n4 / 64) / (1 + n);
  const conformal = (latitude: number): number => Math.asinh(Math.tan(latitude)) - e * Math.atanh(e * Math.sin(latitude));
  const beta0 = Math.atan(Math.sinh(conformal(lat0)));
  const origin = beta0 + forward.reduce((sum, c, i) => sum + c * Math.sin(2 * (i + 1) * beta0), 0);
  return {
    forward([longitude = NaN, latitude = NaN]) {
      const lambda = ((longitude * Math.PI / 180 - lon0 + Math.PI) % (2 * Math.PI) + 2 * Math.PI) % (2 * Math.PI) - Math.PI;
      if (Math.abs(lambda) > Math.PI / 2) return [NaN, NaN];
      const q = conformal(latitude * Math.PI / 180);
      const eta0 = Math.atanh(Math.sin(lambda) / Math.cosh(q));
      const xi0 = Math.asin(Math.tanh(q) * Math.cosh(eta0));
      let eta = eta0, xi = xi0;
      for (let i = 0; i < forward.length; i++) {
        const angle = 2 * (i + 1), coefficient = forward[i]!;
        eta += coefficient * Math.cos(angle * xi0) * Math.sinh(angle * eta0);
        xi += coefficient * Math.sin(angle * xi0) * Math.cosh(angle * eta0);
      }
      return [(x0 + radius * eta) / unit, (y0 + radius * (xi - origin)) / unit];
    },
    inverse([x = NaN, y = NaN]) {
      const eta = (x * unit - x0) / radius, xi = (y * unit - y0) / radius + origin;
      let eta0 = eta, xi0 = xi;
      for (let i = 0; i < inverse.length; i++) {
        const angle = 2 * (i + 1), coefficient = inverse[i]!;
        eta0 -= coefficient * Math.cos(angle * xi) * Math.sinh(angle * eta);
        xi0 -= coefficient * Math.sin(angle * xi) * Math.cosh(angle * eta);
      }
      const beta = Math.asin(Math.sin(xi0) / Math.cosh(eta0));
      const q = Math.asinh(Math.tan(beta));
      let qp = q;
      for (let i = 0; i < 12; i++) {
        const next = q + e * Math.atanh(e * Math.tanh(qp));
        if (Math.abs(next - qp) < 1e-14) { qp = next; break; }
        qp = next;
      }
      const longitude = lon0 + Math.asin(Math.tanh(eta0) / Math.cos(beta));
      return [longitude * 180 / Math.PI, Math.atan(Math.sinh(qp)) * 180 / Math.PI];
    },
  };
}
