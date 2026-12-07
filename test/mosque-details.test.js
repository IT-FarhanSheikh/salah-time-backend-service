import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { buildApp } from '../src/app.js';
import { createMosqueRepository } from '../src/db.js';
import { GooglePlacesConfigurationError } from '../src/google.js';

const schedule = JSON.parse(readFileSync(new URL('./fixtures/prayer-schedule.json', import.meta.url)));
const place = { mosqueId: null, placeId: 'place-1', name: 'Mosque', address: 'Street', latitude: 17.4, longitude: 78.4, source: 'google', photos: [], timingAvailable: false };
const local = { ...place, mosqueId: 'mosque-1', source: 'community', timingAvailable: true, prayerSchedule: schedule };
const url = '/v1/mosques/by-place-id/place-1';

test('looks up database details without Google and returns dynamic prayer arrays', async t => {
  const app = buildApp({ findByPlaceId: async id => { assert.equal(id, 'place-1'); return local; } }, { getByPlaceId: () => assert.fail('Must use database') });
  t.after(() => app.close());
  const response = await app.inject(url);
  assert.equal(response.statusCode, 200);
  assert.equal(response.headers['cache-control'], 'no-store');
  assert.equal(response.json().data.mosqueId, 'mosque-1');
  assert.equal(response.json().data.prayerSchedule.prayerTimes[0].namazName, 'fajr');
  assert.deepEqual(response.json().data.prayerTimes, response.json().data.prayerSchedule.prayerTimes);
  assert.deepEqual(response.json().data.jummaTimes, response.json().data.prayerSchedule.jummaTimes);
  assert.equal(response.json().data.timezone, schedule.timezone);
  assert.equal(response.json().data.distanceKm, undefined);
});

test('merges Google details with ID-only timing records, or returns a Google-only mosque', async t => {
  for (const saved of [null, { ...local, latitude: null, longitude: null }]) {
    const app = buildApp({ findByPlaceId: async () => saved }, { getByPlaceId: async id => { assert.equal(id, 'place-1'); return place; } });
    t.after(() => app.close());
    const response = await app.inject(url);
    assert.equal(response.statusCode, 200);
    const data = response.json().data;
    assert.equal(data.source, 'google');
    assert.equal(data.mosqueId, saved?.mosqueId ?? null);
    assert.equal(data.timingAvailable, Boolean(saved));
    assert.equal(data.prayerSchedule?.prayerTimes[0].namazName ?? null, saved ? 'fajr' : null);
  }
});

test('validates Place IDs and authentication before storage or Google calls', async t => {
  const app = buildApp({ findByPlaceId: () => assert.fail('Invalid request') }, {}, {}, { apiToken: 'test-token' });
  t.after(() => app.close());
  assert.equal((await app.inject(url)).statusCode, 401);
  assert.equal((await app.inject({ url: `/v1/mosques/by-place-id/${'a'.repeat(256)}`, headers: { authorization: 'Bearer test-token' } })).statusCode, 414);
  for (const path of ['/v1/mosques/by-place-id/bad%20id', `${url}?extra=true`]) {
    assert.equal((await app.inject({ url: path, headers: { authorization: 'Bearer test-token' } })).statusCode, 400);
  }
});

test('returns null for missing mosques and sanitized dependency failures; preserves saved timings on Google failure', async t => {
  for (const [saved, result, status] of [
    [null, null, 200],
    [null, new GooglePlacesConfigurationError('secret key'), 503],
    [null, new Error('private upstream data'), 502],
    [{ ...local, latitude: null, longitude: null }, new Error('private upstream data'), 200],
  ]) {
    const app = buildApp({ findByPlaceId: async () => saved }, { getByPlaceId: async () => { if (result instanceof Error) throw result; return result; } });
    t.after(() => app.close());
    const response = await app.inject(url);
    assert.equal(response.statusCode, status);
    assert.ok(!response.body.includes('private upstream data') && !response.body.includes('secret key'));
    if (!saved && result === null) assert.deepEqual(response.json(), { data: null });
    if (saved) {
      assert.equal(response.json().googleUnavailable, true);
      assert.equal(response.json().data.prayerSchedule.prayerTimes[0].namazName, 'fajr');
  assert.deepEqual(response.json().data.prayerTimes, response.json().data.prayerSchedule.prayerTimes);
  assert.deepEqual(response.json().data.jummaTimes, response.json().data.prayerSchedule.jummaTimes);
  assert.equal(response.json().data.timezone, schedule.timezone);
    }
  }
  const app = buildApp({ findByPlaceId: async () => { throw new Error('database secret'); } }, {});
  t.after(() => app.close());
  const response = await app.inject(url);
  assert.equal(response.statusCode, 503);
  assert.ok(!response.body.includes('database secret'));
});

test('repository uses a parameterized Place ID query and attaches active schedules to ID-only records', async () => {
  const pool = { execute: async (sql, params) => {
    if (sql.includes('FROM mosques')) {
      assert.deepEqual(params, ['place-1']);
      assert.ok(sql.includes('WHERE google_place_id = ? LIMIT 1'));
      return [[{ id: 'mosque-1', google_place_id: 'place-1', name: null, address: null, latitude: null, longitude: null }]];
    }
    assert.deepEqual(params, ['mosque-1']);
    return [[{ mosque_id: 'mosque-1', schedule: { ...schedule, effectiveFrom: '2000-01-01', effectiveUntil: null } }]];
  } };
  const result = await createMosqueRepository(pool).findByPlaceId('place-1');
  assert.equal(result.name, schedule.mosqueName);
  assert.equal(result.latitude, null);
  assert.equal(result.longitude, null);
  assert.equal(result.timingAvailable, true);
  assert.equal(await createMosqueRepository({ execute: async () => [[]] }).findByPlaceId('missing'), null);
});
