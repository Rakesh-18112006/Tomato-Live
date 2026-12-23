export interface LatLng {
  lat: number;
  lng: number;
}

const EARTH_RADIUS_KM = 6371;

const toRadians = (deg: number): number => (deg * Math.PI) / 180;

/**
 * Great-circle distance between two coordinates using the Haversine formula.
 */
export function haversineDistanceKm(a: LatLng, b: LatLng): number {
  const dLat = toRadians(b.lat - a.lat);
  const dLng = toRadians(b.lng - a.lng);
  const lat1 = toRadians(a.lat);
  const lat2 = toRadians(b.lat);

  const sinHalfLat = Math.sin(dLat / 2);
  const sinHalfLng = Math.sin(dLng / 2);
  const h =
    sinHalfLat * sinHalfLat +
    Math.cos(lat1) * Math.cos(lat2) * sinHalfLng * sinHalfLng;

  return 2 * EARTH_RADIUS_KM * Math.asin(Math.min(1, Math.sqrt(h)));
}

/**
 * Forward compass bearing (0..360 degrees) from point a to point b.
 */
export function bearingDegrees(a: LatLng, b: LatLng): number {
  const lat1 = toRadians(a.lat);
  const lat2 = toRadians(b.lat);
  const dLng = toRadians(b.lng - a.lng);

  const y = Math.sin(dLng) * Math.cos(lat2);
  const x =
    Math.cos(lat1) * Math.sin(lat2) -
    Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLng);

  const theta = Math.atan2(y, x);
  return ((theta * 180) / Math.PI + 360) % 360;
}

/**
 * Estimate delivery ETA in minutes from distance, average city speed, and surge factor.
 * Applies a realistic road-network detour multiplier (1.3x) over straight-line distance.
 */
export function estimateEtaMinutes(
  distanceKm: number,
  options: { speedKmh?: number; surgeMultiplier?: number; prepBufferMinutes?: number } = {},
): number {
  const speedKmh = options.speedKmh ?? 24;
  const surgeMultiplier = options.surgeMultiplier ?? 1;
  const prepBufferMinutes = options.prepBufferMinutes ?? 0;

  const roadDistanceKm = Math.max(0, distanceKm) * 1.3;
  // Slightly lower effective speed under heavy surge (traffic / load)
  const effectiveSpeed = Math.max(10, speedKmh / Math.pow(surgeMultiplier, 0.35));
  const travelMinutes = (roadDistanceKm / effectiveSpeed) * 60;

  return Math.max(1, Math.ceil(travelMinutes + prepBufferMinutes));
}

/**
 * Convert { lat, lng } to GeoJSON Point ([lng, lat] order required by MongoDB).
 */
export function toGeoPoint(coords: LatLng): { type: 'Point'; coordinates: [number, number] } {
  return {
    type: 'Point',
    coordinates: [coords.lng, coords.lat],
  };
}

/**
 * Convert GeoJSON Point ([lng, lat]) back to { lat, lng }.
 */
export function fromGeoPoint(point?: { coordinates?: [number, number] } | null): LatLng | null {
  if (!point?.coordinates || point.coordinates.length !== 2) return null;
  const [lng, lat] = point.coordinates;
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  return { lat, lng };
}
