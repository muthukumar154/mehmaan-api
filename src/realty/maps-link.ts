/**
 * Map points from Google Maps links the business pastes. No geocoding
 * service: the link itself carries the point, or redirects to one that does.
 */

export interface LatLng {
  lat: number;
  lng: number;
}

const NUMBER = String.raw`-?\d{1,3}(?:\.\d+)?`;
/** Most precise first: the dropped pin, then the query, then the view. */
const PATTERNS: RegExp[] = [
  new RegExp(String.raw`!3d(${NUMBER})!4d(${NUMBER})`),
  new RegExp(
    String.raw`[?&](?:q|query|ll|destination|center)=(?:loc:)?(${NUMBER})(?:,|%2C)\s*(${NUMBER})`,
    'i',
  ),
  new RegExp(String.raw`/place/(${NUMBER}),\s*(${NUMBER})`),
  new RegExp(String.raw`@(${NUMBER}),(${NUMBER})`),
  new RegExp(String.raw`^\s*(${NUMBER})\s*,\s*(${NUMBER})\s*$`),
];

/** The point in a Maps link (or "12.97, 77.59"), or null. */
export function pointFromLink(text: string): LatLng | null {
  for (const pattern of PATTERNS) {
    const match = pattern.exec(text);
    if (!match) continue;
    const point = { lat: Number(match[1]), lng: Number(match[2]) };
    if (valid(point)) return point;
  }
  return null;
}

function valid({ lat, lng }: LatLng): boolean {
  return (
    Number.isFinite(lat) &&
    Number.isFinite(lng) &&
    Math.abs(lat) <= 90 &&
    Math.abs(lng) <= 180 &&
    !(lat === 0 && lng === 0)
  );
}

/** Only Google's own Maps hosts are ever fetched. */
const SHORT_HOSTS = new Set(['maps.app.goo.gl', 'goo.gl']);
const MAPS_HOSTS = /^(?:www\.|maps\.)?google\.(?:com|co\.in)$/;

export function isShortLink(text: string): boolean {
  const url = parseUrl(text);
  return Boolean(url && url.protocol === 'https:' && SHORT_HOSTS.has(url.hostname));
}

function parseUrl(text: string): URL | null {
  try {
    return new URL(text.trim());
  } catch {
    return null;
  }
}

/**
 * The point for a link, following a short link's redirects (at most 3, Google
 * hosts only). Null when the link has no point.
 */
export async function resolvePoint(
  text: string,
  fetcher: typeof fetch = fetch,
): Promise<LatLng | null> {
  const direct = pointFromLink(text);
  if (direct || !isShortLink(text)) return direct;
  let next = text.trim();
  for (let hop = 0; hop < 3; hop++) {
    const response = await fetcher(next, {
      method: 'GET',
      redirect: 'manual',
      signal: AbortSignal.timeout(5_000),
    });
    const location = response.headers.get('location');
    if (!location) return null;
    const url = parseUrl(new URL(location, next).toString());
    if (!url || url.protocol !== 'https:') return null;
    const point = pointFromLink(url.toString());
    if (point) return point;
    if (!SHORT_HOSTS.has(url.hostname) && !MAPS_HOSTS.test(url.hostname)) return null;
    next = url.toString();
  }
  return null;
}

const EARTH_KM = 6371;

/** Straight-line distance in km. */
export function distanceKm(a: LatLng, b: LatLng): number {
  const rad = (degrees: number) => (degrees * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat);
  const dLng = rad(b.lng - a.lng);
  const h =
    Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_KM * Math.asin(Math.sqrt(h));
}
