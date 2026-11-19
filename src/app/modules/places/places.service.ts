// MA-1x: server-side proxy for Google Places (API New) so the key never ships in the app.
// Queries and coordinates are never logged.
import config from '../../config';
import AppError from '../../error/AppError';

const BASE = 'https://places.googleapis.com/v1';
const TIMEOUT_MS = 5000;
const BIAS_RADIUS_METRES = 30000;

export type PlaceSuggestion = {
  placeId: string;
  primaryText: string;
  secondaryText: string;
};
export type PlaceDetails = {
  placeId: string;
  name: string;
  address: string;
  lat: number;
  lng: number;
};

const unavailable = () =>
  new AppError(502, 'Place search is unavailable', '', 'PLACES_UNAVAILABLE');

const apiKey = (): string => {
  const key = config.google_places_api_key;
  if (!key) {
    throw new AppError(
      503,
      'Place search is not configured',
      '',
      'PLACES_NOT_CONFIGURED',
    );
  }
  return key;
};

const callGoogle = async (
  path: string,
  init: { method: 'GET' | 'POST'; body?: unknown; fieldMask?: string },
): Promise<any> => {
  const key = apiKey();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const headers: Record<string, string> = { 'X-Goog-Api-Key': key };
    if (init.body !== undefined) headers['Content-Type'] = 'application/json';
    if (init.fieldMask) headers['X-Goog-FieldMask'] = init.fieldMask;
    const res = await fetch(`${BASE}${path}`, {
      method: init.method,
      headers,
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
      signal: controller.signal,
    });
    if (!res.ok) throw unavailable();
    return await res.json();
  } catch (err) {
    if (err instanceof AppError) throw err;
    throw unavailable();
  } finally {
    clearTimeout(timer);
  }
};

const autocomplete = async (input: {
  q: string;
  lat?: number;
  lng?: number;
  sessionToken?: string;
}): Promise<PlaceSuggestion[]> => {
  const body: Record<string, unknown> = {
    input: input.q,
    includedRegionCodes: ['gh'],
  };
  if (input.sessionToken) body.sessionToken = input.sessionToken;
  if (input.lat !== undefined && input.lng !== undefined) {
    body.locationBias = {
      circle: {
        center: { latitude: input.lat, longitude: input.lng },
        radius: BIAS_RADIUS_METRES,
      },
    };
  }
  const json = await callGoogle('/places:autocomplete', {
    method: 'POST',
    body,
    fieldMask:
      'suggestions.placePrediction.placeId,suggestions.placePrediction.structuredFormat,suggestions.placePrediction.text',
  });
  const suggestions: any[] = Array.isArray(json?.suggestions)
    ? json.suggestions
    : [];
  return suggestions
    .map(s => s?.placePrediction)
    .filter(p => p && typeof p.placeId === 'string')
    .slice(0, 5)
    .map(p => ({
      placeId: p.placeId as string,
      primaryText: String(
        p.structuredFormat?.mainText?.text ?? p.text?.text ?? '',
      ),
      secondaryText: String(p.structuredFormat?.secondaryText?.text ?? ''),
    }));
};

const details = async (
  placeId: string,
  sessionToken?: string,
): Promise<PlaceDetails> => {
  const qs = sessionToken
    ? `?sessionToken=${encodeURIComponent(sessionToken)}`
    : '';
  const json = await callGoogle(`/places/${encodeURIComponent(placeId)}${qs}`, {
    method: 'GET',
    fieldMask: 'id,displayName,formattedAddress,location',
  });
  const lat = json?.location?.latitude;
  const lng = json?.location?.longitude;
  if (typeof lat !== 'number' || typeof lng !== 'number') throw unavailable();
  return {
    placeId: String(json.id ?? placeId),
    name: String(json.displayName?.text ?? ''),
    address: String(json.formattedAddress ?? ''),
    lat,
    lng,
  };
};

export const placesService = { autocomplete, details };
