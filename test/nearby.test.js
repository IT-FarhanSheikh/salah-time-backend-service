import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildApp } from '../src/app.js';
import { formatSchedule } from '../src/prayer-schedules.js';

const local = {
  mosqueId: 'local-1', placeId: 'google-1', name: 'Community Mosque', address: null,
  latitude: 17.4, longitude: 78.4, distanceKm: 0.5, timingAvailable: true, source: 'community',
  prayerSchedule: {
    timezone: 'Asia/Kolkata', jummaTimes: [{ sequence: 1, azaan: '13:00', jamaat: '13:30', isAzaanEstimated: false }],
    prayerTimes: { fajr: { azaan: '05:00', jamaat: '05:15', isAzaanEstimated: true } },
  },
};
const googleMosque = {
  mosqueId: null, placeId: 'google-2', name: 'New Mosque', address: null,
  latitude: 17.41, longitude: 78.41, distanceKm: 0.8, timingAvailable: false, source: 'google',
};

test('uses MySQL results without calling Google', async () => {
  let calls = 0;
  const app = buildApp({ findNearby: async () => [local], findByPlaceIds: async () => new Map() }, { findNearby: async () => { calls++; return []; } });
  const response = await app.inject('/v1/mosques/nearby?lat=17.4&lng=78.4');
  assert.equal(response.statusCode, 200);
  assert.equal(response.json().discoverySource, 'database');
  assert.equal(calls, 0);
  assert.deepEqual(response.json().data[0].prayerSchedule, formatSchedule(local.prayerSchedule));
  assert.deepEqual(response.json().data[0].prayerTimes, formatSchedule(local.prayerSchedule).prayerTimes);
  assert.deepEqual(response.json().data[0].jummaTimes, formatSchedule(local.prayerSchedule).jummaTimes);
  assert.equal(response.json().data[0].timezone, 'Asia/Kolkata');
  await app.close();
});

test('falls back to Google when MySQL has no results', async () => {
  const app = buildApp({ findNearby: async () => [], findByPlaceIds: async () => new Map() }, { findNearby: async () => [googleMosque] });
  const response = await app.inject('/v1/mosques/nearby?lat=17.4&lng=78.4');
  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.json().data.map(item => item.placeId), ['google-2']);
  assert.equal(response.json().data[0].prayerSchedule, null);
  assert.deepEqual(response.json().data[0].prayerTimes, []);
  assert.deepEqual(response.json().data[0].jummaTimes, []);
  assert.equal(response.json().data[0].timezone, null);
  assert.equal(response.json().data[0].timingAvailable, false);
  await app.close();
});

test('discovery merges by Place ID and prefers community timing data', async () => {
  const app = buildApp(
    { findNearby: async () => [local], findByPlaceIds: async () => new Map() },
    { findNearby: async () => [{ ...googleMosque, placeId: 'google-1', photos: [{ name: 'places/google-1/photos/image', authorAttributions: [] }] }, googleMosque] },
  );
  const response = await app.inject('/v1/mosques/nearby?lat=17.4&lng=78.4&discover=true');
  assert.equal(response.statusCode, 200);
  assert.equal(response.json().data.length, 2);
  assert.equal(response.json().data[0].timingAvailable, true);
  assert.deepEqual(response.json().data[0].prayerTimes, formatSchedule(local.prayerSchedule).prayerTimes);
  assert.deepEqual(response.json().data[1].prayerTimes, []);
  assert.equal(response.json().data[0].photos[0].name, 'places/google-1/photos/image');
  assert.equal(response.headers['cache-control'], 'no-store');
  await app.close();
});

test('rejects invalid coordinates before searching', async () => {
  const app = buildApp(
    { findNearby: async () => { throw new Error('called'); }, findByPlaceIds: async () => new Map() },
    { findNearby: async () => { throw new Error('called'); } },
  );
  const response = await app.inject('/v1/mosques/nearby?lat=91&lng=78.4');
  assert.equal(response.statusCode, 400);
  await app.close();
});

test('attaches contributed timings to a Google-only listing', async () => {
  const app = buildApp(
    { findNearby: async () => [], findByPlaceIds: async () => new Map([['google-2', { mosqueId: 'saved-2', timingAvailable: true, prayerSchedule: local.prayerSchedule }]]) },
    { findNearby: async () => [googleMosque] },
  );
  const response = await app.inject('/v1/mosques/nearby?lat=17.4&lng=78.4');
  assert.equal(response.statusCode, 200);
  assert.equal(response.json().data[0].mosqueId, 'saved-2');
  assert.deepEqual(response.json().data[0].prayerSchedule, formatSchedule(local.prayerSchedule));
  assert.deepEqual(response.json().data[0].prayerTimes, formatSchedule(local.prayerSchedule).prayerTimes);
  assert.deepEqual(response.json().data[0].jummaTimes, formatSchedule(local.prayerSchedule).jummaTimes);
  assert.equal(response.json().data[0].timezone, 'Asia/Kolkata');
  assert.equal(response.json().data[0].timingAvailable, true);
  await app.close();
});


test('Google failure fallback returns stored timings as dynamic arrays', async t => {
  const app = buildApp({ findNearby: async () => [local] }, { findNearby: async () => { throw new Error('unavailable'); } });
  t.after(() => app.close());
  const response = await app.inject('/v1/mosques/nearby?lat=17.4&lng=78.4&discover=true');
  assert.equal(response.statusCode, 200);
  assert.equal(response.json().googleUnavailable, true);
  assert.deepEqual(response.json().data[0].prayerTimes, formatSchedule(local.prayerSchedule).prayerTimes);
  assert.deepEqual(response.json().data[0].jummaTimes, formatSchedule(local.prayerSchedule).jummaTimes);
  assert.deepEqual(response.json().data[0].prayerSchedule.prayerTimes, [
    { namazName: 'fajr', azaan: '05:00', jamaat: '05:15', isAzaanEstimated: true },
  ]);
});
