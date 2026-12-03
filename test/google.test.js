import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createGooglePlaces, GooglePlacesError, GooglePlacesConfigurationError, GooglePhotoUnavailableError } from '../src/google.js';

const photo = {
  name: 'places/mosque-1/photos/photo-1', widthPx: 1200, heightPx: 800,
  authorAttributions: [{ displayName: 'Photographer', uri: 'https://maps.google.com/maps/contrib/123' }],
};

test('requests nearby photo metadata and preserves author attribution without fetching images', async () => {
  let calls = 0;
  const client = createGooglePlaces('server-key', { fetchImpl: async (url, options) => {
    calls++;
    assert.equal(url, 'https://places.googleapis.com/v1/places:searchNearby');
    assert.ok(options.headers['X-Goog-FieldMask'].includes('places.photos'));
    assert.equal(options.headers['X-Goog-Api-Key'], 'server-key');
    assert.deepEqual(JSON.parse(options.body).includedTypes, ['mosque']);
    return Response.json({ places: [
      { id: 'mosque-1', displayName: { text: 'Mosque' }, location: { latitude: 17.4, longitude: 78.4 }, photos: [photo] },
      { id: 'mosque-2', displayName: { text: 'No photo' }, location: { latitude: 17.4, longitude: 78.4 } },
    ] });
  } });
  const result = await client.findNearby({ lat: 17.4, lng: 78.4, radiusKm: 3 });
  assert.deepEqual(result[0].photos, [photo]);
  assert.deepEqual(result[1].photos, []);
  assert.equal(calls, 1);
});

test('resolves a photo on demand with the key in a header and dimensions in the query', async () => {
  const client = createGooglePlaces('server-key', { fetchImpl: async (address, options) => {
    const url = new URL(address);
    assert.equal(url.origin, 'https://places.googleapis.com');
    assert.equal(url.pathname, '/v1/places/mosque-1/photos/photo-1/media');
    assert.equal(url.searchParams.get('skipHttpRedirect'), 'true');
    assert.equal(url.searchParams.get('maxWidthPx'), null);
    assert.equal(url.searchParams.get('maxHeightPx'), '600');
    assert.equal(url.searchParams.has('key'), false);
    assert.equal(options.headers['X-Goog-Api-Key'], 'server-key');
    assert.equal(options.redirect, 'error');
    return Response.json({ photoUri: 'https://lh3.googleusercontent.com/photo' });
  } });
  assert.deepEqual(await client.getPhotoUrl({ name: photo.name, maxHeightPx: 600 }), { url: 'https://lh3.googleusercontent.com/photo' });
});

test('defaults photo width to 800 and rejects invalid upstream image URLs', async () => {
  const client = createGooglePlaces('server-key', { fetchImpl: async address => {
    assert.equal(new URL(address).searchParams.get('maxWidthPx'), '800');
    return Response.json({ photoUri: 'http://insecure.example/photo' });
  } });
  await assert.rejects(client.getPhotoUrl({ name: photo.name }), GooglePlacesError);
});

test('maps expired references, upstream failures, and missing configuration', async () => {
  for (const status of [400, 404, 429, 500]) {
    const client = createGooglePlaces('server-key', { fetchImpl: async () => new Response('', { status }) });
    await assert.rejects(client.getPhotoUrl({ name: photo.name }), status === 400 || status === 404 ? GooglePhotoUnavailableError : GooglePlacesError);
  }
  const unconfigured = createGooglePlaces('', { fetchImpl: () => { throw new Error('Must not call Google'); } });
  await assert.rejects(unconfigured.getPhotoUrl({ name: photo.name }), GooglePlacesConfigurationError);
  const unavailable = createGooglePlaces('server-key', { fetchImpl: async () => { throw new Error('Network failed'); } });
  await assert.rejects(unavailable.getPhotoUrl({ name: photo.name }), GooglePlacesError);
});

test('requests Place Details with a minimal field mask and preserves photo attributions', async () => {
  const client = createGooglePlaces('server-key', { fetchImpl: async (url, options) => {
    assert.equal(url, 'https://places.googleapis.com/v1/places/mosque-1');
    assert.equal(options.method, 'GET');
    assert.equal(options.headers['X-Goog-FieldMask'], 'id,displayName,formattedAddress,location,photos,types');
    assert.equal(options.headers['X-Goog-Api-Key'], 'server-key');
    assert.equal(options.redirect, 'error');
    return Response.json({ id: 'mosque-1', displayName: { text: 'Mosque' }, location: { latitude: 17.4, longitude: 78.4 }, types: ['mosque', 'place_of_worship'], photos: [photo] });
  } });
  const result = await client.getByPlaceId('mosque-1');
  assert.deepEqual(result.photos, [photo]);
  assert.equal(result.name, 'Mosque');
  assert.equal(result.distanceKm, undefined);
});

test('Place Details handles missing places, non-mosques and invalid responses', async () => {
  const missing = createGooglePlaces('server-key', { fetchImpl: async () => new Response('', { status: 404 }) });
  assert.equal(await missing.getByPlaceId('mosque-1'), null);
  const other = createGooglePlaces('server-key', { fetchImpl: async () => Response.json({ id: 'mosque-1', types: ['restaurant'] }) });
  assert.equal(await other.getByPlaceId('mosque-1'), null);
  for (const body of [{}, { id: 'other', types: ['mosque'] }, { id: 'mosque-1', types: ['mosque'] }]) {
    const client = createGooglePlaces('server-key', { fetchImpl: async () => Response.json(body) });
    await assert.rejects(client.getByPlaceId('mosque-1'), GooglePlacesError);
  }
});
