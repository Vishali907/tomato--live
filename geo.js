import { config } from '../config.js';

export function distanceKm(a, b) {
  const rad = (d) => (d * Math.PI) / 180;
  const h =
    Math.sin(rad(b.lat - a.lat) / 2) ** 2 +
    Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(rad(b.lng - a.lng) / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(h));
}

// Straight-line distance x 1.3 approximates city roads.
export const travelSeconds = (a, b) =>
  Math.round(((distanceKm(a, b) * 1.3) / config.riderSpeedKmh) * 3600);
