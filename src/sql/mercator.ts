import type { CoordinateProjection } from './transverse-mercator.js';

export function mercator(wkt: string): CoordinateProjection | undefined {
  const method = /\bMETHOD\["([^"]+)"/.exec(wkt)?.[1];
  if (method === undefined || !['Popular Visualisation Pseudo Mercator', 'Mercator (variant A)', 'Mercator (variant B)'].includes(method)) {
    return undefined;
  }
  const ellipsoid = /\bELLIPSOID\["[^"]+",\s*([\d.]+),\s*([\d.]+)/.exec(wkt);
  if (ellipsoid === null) return undefined;
  const parameters = new Map<string, number>();
  for (const match of wkt.matchAll(/\bPARAMETER\["([^"]+)",\s*([-+\d.eE]+),\s*(?:ANGLEUNIT|LENGTHUNIT|SCALEUNIT)\["[^"]+",\s*([-+\d.eE]+)/g)) {
    parameters.set(match[1]!, Number(match[2]) * Number(match[3]));
  }
  const unit = Number([...wkt.matchAll(/\bLENGTHUNIT\["[^"]+",\s*([-+\d.eE]+)/g)].at(-1)?.[1] ?? 1);
  const prime = /\bPRIMEM\["[^"]+",\s*([-+\d.eE]+),\s*ANGLEUNIT\["[^"]+",\s*([-+\d.eE]+)/.exec(wkt);
  const lon0 = (parameters.get('Longitude of natural origin') ?? 0) + (prime === null ? 0 : Number(prime[1]) * Number(prime[2]));
  const lat0 = parameters.get('Latitude of natural origin') ?? 0;
  const lat1 = parameters.get('Latitude of 1st standard parallel') ?? 0;
  const rf = Number(ellipsoid[2]), flattening = rf === 0 ? 0 : 1 / rf;
  const eccentricity = method === 'Popular Visualisation Pseudo Mercator' ? 0 : Math.sqrt(flattening * (2 - flattening));
  const sin1 = Math.sin(lat1);
  const scale = (parameters.get('Scale factor at natural origin') ?? 1)
    * Math.cos(lat1) / Math.sqrt(1 - eccentricity ** 2 * sin1 * sin1);
  const radius = Number(ellipsoid[1]) * scale;
  const x0 = parameters.get('False easting') ?? 0, y0 = parameters.get('False northing') ?? 0;
  const ordinate = (latitude: number): number => {
    if (latitude === 0) return latitude;
    if (Math.abs(latitude) >= Math.PI / 2) {
      return Math.abs(latitude) <= Math.PI / 2 + 1e-12 ? Math.sign(latitude) * Infinity : NaN;
    }
    const term = eccentricity * Math.sin(latitude);
    return -Math.log(Math.tan(Math.PI / 4 - latitude / 2) * Math.pow((1 + term) / (1 - term), eccentricity / 2));
  };
  const origin = ordinate(lat0);
  const wrap = (angle: number): number => Math.abs(angle) <= Math.PI
    ? angle : ((angle + Math.PI) % (2 * Math.PI) + 2 * Math.PI) % (2 * Math.PI) - Math.PI;
  return {
    forward([longitude = NaN, latitude = NaN]) {
      const delta = longitude * Math.PI / 180 - lon0;
      const y = radius * (ordinate(latitude * Math.PI / 180) - origin);
      return [(x0 + radius * (lon0 === 0 ? delta : wrap(delta))) / unit, (y0 === 0 ? y : y0 + y) / unit];
    },
    inverse([x = NaN, y = NaN]) {
      const longitude = lon0 + (x * unit - x0) / radius;
      const target = (y * unit - y0) / radius + origin;
      let latitude = Math.atan(Math.sinh(target));
      for (let index = 0; index < 12 && eccentricity !== 0; index++) {
        const next = Math.atan(Math.sinh(target + eccentricity * Math.atanh(eccentricity * Math.sin(latitude))));
        if (Math.abs(next - latitude) < 1e-15) { latitude = next; break; }
        latitude = next;
      }
      const reverse = lat0 === 0 && (lat1 === 0 || lat1 > 0);
      return [(lon0 === 0 ? longitude : wrap(longitude)) * 180 / Math.PI,
        target === 0 && reverse ? -0 : latitude * 180 / Math.PI];
    },
  };
}
