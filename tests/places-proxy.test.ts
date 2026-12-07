// MA-1x: Google Places proxy (fetch mocked).
jest.mock('@app/middleware/auth', () => ({
  __esModule: true,
  default:
    () =>
    (req: any, _res: any, next: any) => {
      req.user = { userId: 'u1', role: 'user' };
      next();
    },
}));

import express from 'express';
import request from 'supertest';
import config from '@app/config';
import globalErrorHandler from '@app/middleware/globalErrorhandler';
import { placesRoutes } from '@app/modules/places/places.route';

const app = express();
app.use(express.json());
app.use('/places', placesRoutes);
app.use(globalErrorHandler);

const fetchMock = jest.fn();

beforeEach(() => {
  jest.clearAllMocks();
  (global as any).fetch = fetchMock;
  (config as any).google_places_api_key = 'test-key';
});

const ok = (body: unknown) => ({ ok: true, json: async () => body });

describe('places proxy', () => {
  it('503 PLACES_NOT_CONFIGURED without a key and never calls Google', async () => {
    (config as any).google_places_api_key = undefined;
    const res = await request(app).get('/places/autocomplete?q=osu').set('Accept', 'application/json');
    expect(res.status).toBe(503);
    expect(res.body.code).toBe('PLACES_NOT_CONFIGURED');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('maps autocomplete suggestions (max 5) and sends the bias and region', async () => {
    fetchMock.mockResolvedValue(
      ok({
        suggestions: Array.from({ length: 7 }, (_, i) => ({
          placePrediction: {
            placeId: `p${i}`,
            structuredFormat: {
              mainText: { text: `Main ${i}` },
              secondaryText: { text: 'Accra' },
            },
          },
        })),
      }),
    );
    const res = await request(app).get(
      '/places/autocomplete?q=osu&lat=5.6&lng=-0.18&sessionToken=abcdefgh-1234',
    );
    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(5);
    expect(res.body.data[0]).toEqual({
      placeId: 'p0',
      primaryText: 'Main 0',
      secondaryText: 'Accra',
    });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://places.googleapis.com/v1/places:autocomplete');
    const sent = JSON.parse(init.body);
    expect(sent.includedRegionCodes).toEqual(['gh']);
    expect(sent.locationBias.circle.radius).toBe(30000);
    expect(sent.sessionToken).toBe('abcdefgh-1234');
  });

  it('maps place details', async () => {
    fetchMock.mockResolvedValue(
      ok({
        id: 'abc',
        displayName: { text: 'Osu Mall' },
        formattedAddress: 'Osu, Accra',
        location: { latitude: 5.55, longitude: -0.18 },
      }),
    );
    const res = await request(app).get('/places/details/abc').set('Accept', 'application/json');
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({
      placeId: 'abc',
      name: 'Osu Mall',
      address: 'Osu, Accra',
      lat: 5.55,
      lng: -0.18,
    });
    expect(fetchMock.mock.calls[0][1].headers['X-Goog-FieldMask']).toBe(
      'id,displayName,formattedAddress,location',
    );
  });

  it('400 on a bad placeId or short query', async () => {
    const a = await request(app).get('/places/details/bad%20id!').set('Accept', 'application/json');
    expect(a.status).toBe(400);
    const b = await request(app).get('/places/autocomplete?q=a').set('Accept', 'application/json');
    expect(b.status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('502 PLACES_UNAVAILABLE on a Google error or network failure', async () => {
    fetchMock.mockResolvedValueOnce({ ok: false, json: async () => ({}) });
    const a = await request(app).get('/places/autocomplete?q=osu').set('Accept', 'application/json');
    expect(a.status).toBe(502);
    expect(a.body.code).toBe('PLACES_UNAVAILABLE');
    fetchMock.mockRejectedValueOnce(new Error('aborted'));
    const b = await request(app).get('/places/details/abc').set('Accept', 'application/json');
    expect(b.status).toBe(502);
    expect(b.body.code).toBe('PLACES_UNAVAILABLE');
  });
});
