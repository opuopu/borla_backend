// E2E-56: the stored station address may carry a map link in the text, e.g.
// "Spintex area, Accra (Google Maps: maps.app.goo.gl/XdKh6pvj66gjeBc2A)".
// API responses give a clean `address` and a separate `mapsUrl`; the stored
// text is not rewritten.

const MAPS_LINK =
  /(?:https?:\/\/)?(?:maps\.app\.goo\.gl|goo\.gl\/maps|maps\.google\.[a-z.]+|(?:www\.)?google\.[a-z.]+\/maps)[^\s)]*/i;
// The whole bracket around the link: "(Google Maps: <link>)".
const MAPS_BRACKET = /\s*\([^()]*\)/g;

type Point = { coordinates?: unknown } | null | undefined;

const coordinatesUrl = (location: unknown) => {
  const c = (location as Point)?.coordinates;
  if (!Array.isArray(c) || c.length !== 2) return null;
  const [lng, lat] = c as number[];
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  return `https://www.google.com/maps/search/?api=1&query=${lat},${lng}`;
};

/** Pure: the address without the map link, and the link as a full URL (or null). */
export const splitStationAddress = (raw?: string | null) => {
  const text = (raw ?? '').trim();
  const link = text.match(MAPS_LINK)?.[0] ?? null;
  if (!link) return { address: text, mapsUrl: null as string | null };
  const address = text
    .replace(MAPS_BRACKET, part => (MAPS_LINK.test(part) ? '' : part))
    .replace(MAPS_LINK, '')
    .replace(/\s*(?:Google\s+Maps|Maps?)\s*:?\s*$/i, '')
    .replace(/\s{2,}/g, ' ')
    .replace(/[\s,;:-]+$/, '')
    .trim();
  return { address, mapsUrl: /^https?:\/\//i.test(link) ? link : `https://${link}` };
};

/**
 * A station row as the API returns it: clean `address` and `mapsUrl` (the
 * stored link, else a link built from the coordinates, else null).
 */
export const stationView = <T extends { address?: string | null; location?: unknown }>(station: T) => {
  const { address, mapsUrl } = splitStationAddress(station.address);
  return { ...station, address, mapsUrl: mapsUrl ?? coordinatesUrl(station.location) };
};

/** A nested `station` (may be null) with the same clean fields. */
export const stationViewOrNull = <T extends { address?: string | null; location?: unknown }>(
  station: T | null | undefined,
) => (station ? stationView(station) : null);

/**
 * For an update: an edited address that has no link keeps the link stored
 * before, so saving the clean address from a form does not drop it.
 */
export const keepStoredMapsLink = (newAddress: string, storedAddress?: string | null) => {
  if (splitStationAddress(newAddress).mapsUrl) return newAddress;
  const stored = (storedAddress ?? '').match(MAPS_LINK)?.[0];
  return stored ? `${newAddress.trim()} (Google Maps: ${stored})` : newAddress;
};
