import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { buildApp } from '../src/app.js';
import { createMosqueRepository } from '../src/db.js';
import { isScheduleActive, ScheduleError, formatSchedule } from '../src/prayer-schedules.js';

const sample = JSON.parse(readFileSync(new URL('./fixtures/prayer-schedule.json', import.meta.url)));
const payload = () => structuredClone(sample);
const put = (app, body, token = 'test-token') => app.inject({
  method: 'PUT', url: '/v1/mosques/prayer-times', headers: { authorization: `Bearer ${token}` }, payload: body,
});

test('saves the supplied payload and accepts a Google Place ID without a mosque ID', async t => {
  const saved = [];
  const app = buildApp({ savePrayerSchedule: async value => { saved.push(value); return value; } }, {}, {}, { apiToken: 'test-token' });
  t.after(() => app.close());
  const response = await put(app, payload());
  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.json().data, formatSchedule(sample));
  assert.equal(response.headers['cache-control'], 'no-store');
  const googleOnly = payload();
  delete googleOnly.mosqueId;
  assert.equal((await put(app, googleOnly)).statusCode, 200);
  googleOnly.mosqueId = null;
  assert.equal((await put(app, googleOnly)).statusCode, 200);
  assert.equal(saved.length, 3);
});

test('rejects unauthorized and invalid schedules before writing', async t => {
  const app = buildApp({ savePrayerSchedule: async () => assert.fail('Invalid input must not reach storage') }, {}, {}, { apiToken: 'test-token' });
  t.after(() => app.close());
  assert.equal((await put(app, payload(), 'wrong')).statusCode, 401);
  const mutations = [
    value => { delete value.mosqueId; delete value.placeId; },
    value => { value.mosqueId = null; value.placeId = null; },
    value => { value.prayerTimes.fajr.azaan = '25:00'; },
    value => { delete value.prayerTimes.isha; },
    value => { value.timezone = 'Mars/Olympus'; },
    value => { value.effectiveFrom = '2026-02-30'; },
    value => { value.effectiveUntil = '2026-11-30'; },
    value => { value.jummaTimes.push(value.jummaTimes[0]); },
    value => { value.prayerTimes.fajr.azaan = null; },
    value => { value.prayerTimes.isha.azaan = null; value.prayerTimes.isha.jamaat = null; },
    value => { value.imageUrl = 'javascript:alert(1)'; },
    value => { value.source = 'GOOGLE'; },
    value => { value.prayerTimes.fajr.unknown = true; },
  ];
  for (const mutate of mutations) {
    const body = payload();
    mutate(body);
    assert.equal((await put(app, body)).statusCode, 400, JSON.stringify(body));
  }
});

test('returns domain conflicts and hides database failures', async t => {
  for (const [error, status] of [[new ScheduleError('Identity mismatch', 409), 409], [new ScheduleError('Missing', 404), 404], [new Error('database password'), 503]]) {
    const app = buildApp({ savePrayerSchedule: async () => { throw error; } }, {}, {}, { apiToken: 'test-token' });
    t.after(() => app.close());
    const response = await put(app, payload());
    assert.equal(response.statusCode, status);
    assert.ok(!response.body.includes('password'));
  }
});

test('effective dates use the mosque timezone and include the final day', () => {
  const schedule = { ...sample, effectiveUntil: '2026-12-01' };
  assert.equal(isScheduleActive(schedule, new Date('2026-11-30T18:29:59Z')), false);
  assert.equal(isScheduleActive(schedule, new Date('2026-11-30T18:30:00Z')), true);
  assert.equal(isScheduleActive(schedule, new Date('2026-12-01T18:29:59Z')), true);
  assert.equal(isScheduleActive(schedule, new Date('2026-12-01T18:30:00Z')), false);
});

function transactionPool(matches = [], failure) {
  const calls = [];
  const connection = {
    beginTransaction: async () => calls.push('begin'),
    commit: async () => calls.push('commit'),
    rollback: async () => calls.push('rollback'),
    release: () => calls.push('release'),
    execute: async (sql, params) => {
      calls.push({ sql, params });
      if (sql.startsWith('SELECT id')) return [matches];
      if (failure && sql.includes('INSERT INTO mosque_prayer_schedules')) throw failure;
      return [{ affectedRows: 1 }];
    },
  };
  return { getConnection: async () => connection, calls };
}

test('creates an ID-only Google link and atomically upserts the complete schedule', async () => {
  const pool = transactionPool();
  const input = payload();
  delete input.mosqueId;
  const result = await createMosqueRepository(pool).savePrayerSchedule(input);
  assert.match(result.mosqueId, /^[0-9a-f-]{36}$/);
  assert.equal(result.placeId, sample.placeId);
  const insert = pool.calls.find(call => call.sql?.startsWith('INSERT INTO mosques'));
  assert.deepEqual(insert.params, [result.mosqueId, sample.placeId]);
  const schedule = pool.calls.find(call => call.sql?.includes('ON DUPLICATE KEY UPDATE'));
  assert.deepEqual(JSON.parse(schedule.params[3]).prayerTimes, sample.prayerTimes);
  assert.deepEqual(pool.calls.slice(-2), ['commit', 'release']);
});

test('updates an existing schedule without changing mosque identity', async () => {
  const pool = transactionPool([{ id: sample.mosqueId, google_place_id: sample.placeId }]);
  const result = await createMosqueRepository(pool).savePrayerSchedule(payload());
  assert.deepEqual(result, sample);
  assert.ok(!pool.calls.some(call => call.sql?.startsWith('INSERT INTO mosques')));
});

test('accepts overlapping date ranges without checking for conflicts', async () => {
  const pool = transactionPool([{ id: sample.mosqueId, google_place_id: sample.placeId }]);
  const repository = createMosqueRepository(pool);
  await repository.savePrayerSchedule({ ...payload(), effectiveFrom: '2026-11-01', effectiveUntil: null });
  const result = await repository.savePrayerSchedule(payload());
  assert.equal(result.effectiveFrom, sample.effectiveFrom);
  assert.equal(pool.calls.filter(call => call === 'commit').length, 2);
  assert.ok(!pool.calls.some(call => call.sql?.includes('SELECT effective_from')));
});

test('identity mismatches, missing mosques and failed writes roll back', async () => {
  for (const [pool, input, status] of [
    [transactionPool([{ id: 'other', google_place_id: sample.placeId }]), payload(), 409],
    [transactionPool(), { ...payload(), placeId: undefined }, 404],
    [transactionPool([], Object.assign(new Error('duplicate'), { code: 'ER_DUP_ENTRY' })), payload(), 409],
  ]) {
    await assert.rejects(createMosqueRepository(pool).savePrayerSchedule(input), error => error.statusCode === status);
    assert.deepEqual(pool.calls.slice(-2), ['rollback', 'release']);
    assert.ok(!pool.calls.includes('commit'));
  }
});

test('loads schedules in a batch for database mosques and Google Place ID links', async () => {
  let scheduleQueries = 0;
  const active = { ...sample, effectiveFrom: '2000-01-01' };
  const pool = { execute: async sql => {
    if (sql.includes('FROM mosque_prayer_schedules')) {
      scheduleQueries++;
      return [[{ mosque_id: sample.mosqueId, schedule: JSON.stringify(active) },
        { mosque_id: sample.mosqueId, schedule: { ...active, effectiveFrom: '1999-01-01', remarks: 'Older overlapping schedule' } },
        { mosque_id: 'expired', schedule: { ...sample, effectiveFrom: '2000-01-01', effectiveUntil: '2001-01-01' } }]];
    }
    return [[{ id: sample.mosqueId, google_place_id: sample.placeId, name: 'Mosque', latitude: 17.4, longitude: 78.4, distance_km: 0.5 },
      { id: 'expired', google_place_id: 'expired-place', name: 'Other Mosque', latitude: 17.4, longitude: 78.4, distance_km: 0.6 }]];
  } };
  const repository = createMosqueRepository(pool);
  const nearby = await repository.findNearby({ lat: 17.4, lng: 78.4, radiusKm: 3 });
  assert.deepEqual(nearby[0].prayerSchedule.prayerTimes, sample.prayerTimes);
  assert.equal(nearby[0].timingAvailable, true);
  assert.equal(nearby[0].prayerSchedule.effectiveFrom, '2000-01-01');
  assert.equal(nearby[0].prayerSchedule.remarks, null);
  assert.equal(nearby[1].prayerSchedule, null);
  assert.equal(nearby[1].timingAvailable, false);
  assert.equal(scheduleQueries, 1);
  const links = await repository.findByPlaceIds([sample.placeId, 'expired-place']);
  assert.deepEqual(links.get(sample.placeId).prayerSchedule.prayerTimes, sample.prayerTimes);
  assert.equal(scheduleQueries, 2);
});


test('accepts dynamic prayer arrays and rejects duplicate or unknown namaz types', async t => {
  let saved;
  const app = buildApp({ savePrayerSchedule: async value => { saved = value; return value; } }, {}, {}, { apiToken: 'test-token' });
  t.after(() => app.close());
  const body = formatSchedule(payload());
  body.prayerTimes.reverse();
  const response = await put(app, body);
  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.json().data, body);
  assert.deepEqual(saved.prayerTimes, sample.prayerTimes);
  assert.deepEqual(saved.jummaTimes, sample.jummaTimes);
  body.prayerTimes[0].namazName = body.prayerTimes[1].namazName;
  assert.equal((await put(app, body)).statusCode, 400);
  body.prayerTimes[0].namazName = 'unknown';
  assert.equal((await put(app, body)).statusCode, 400);
  body.prayerTimes.pop();
  assert.equal((await put(app, body)).statusCode, 400);
});
