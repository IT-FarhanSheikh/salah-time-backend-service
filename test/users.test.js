import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { buildApp } from '../src/app.js';
import { createUserRepository, UserError } from '../src/users.js';
import { createMosqueRepository } from '../src/db.js';

const userId = '6df80fc1-a2dd-4393-98fa-b8c77c61f180';
const deviceId = 'android-1234567890';
const profile = { userId, deviceId, username: 'Farhan', phoneNumber: '+919876543210', createdAt: '2026-12-07T10:00:00.000Z' };
const schedule = JSON.parse(readFileSync(new URL('./fixtures/prayer-schedule.json', import.meta.url)));
const auth = { authorization: 'Bearer test-token' };
const create = (repository, t) => {
  const app = buildApp({}, {}, {}, { apiToken: 'test-token', userRepository: repository });
  t.after(() => app.close());
  return app;
};
const post = (app, payload) => app.inject({ method: 'POST', url: '/v1/users', headers: auth, payload });

test('creates a user from a trimmed username and normalized international phone number', async t => {
  let received;
  const app = create({ createUser: async input => { received = input; return profile; } }, t);
  const response = await post(app, { deviceId, username: '  Farhan  ', phoneNumber: '+91 (98765) 43210' });
  assert.equal(response.statusCode, 201);
  assert.equal(response.headers.location, `/v1/users/${deviceId}`);
  assert.equal(response.headers['cache-control'], 'no-store');
  assert.deepEqual(response.json(), { data: profile });
  assert.deepEqual(received, { deviceId, username: 'Farhan', phoneNumber: '+919876543210' });
});

test('rejects malformed profiles and unauthorized requests before database access', async t => {
  const app = create({ createUser: () => assert.fail('Must reject invalid input') }, t);
  for (const payload of [
    {}, { username: '', phoneNumber: profile.phoneNumber }, { username: '  ', phoneNumber: profile.phoneNumber },
    { username: 'Bad\nName', phoneNumber: profile.phoneNumber }, { username: 'a'.repeat(101), phoneNumber: profile.phoneNumber },
    { username: 'User', phoneNumber: '9876543210' }, { username: 'User', phoneNumber: 9876543210 },
    { username: 'User', phoneNumber: '+0123456789' }, { username: 'User', phoneNumber: '+123' },
    { username: 'User', phoneNumber: '+1234567890123456' }, { username: 'User', phoneNumber: '+919876543210', extra: true },
  ]) assert.equal((await post(app, { deviceId, ...payload })).statusCode, 400);
  assert.equal((await app.inject({ method: 'POST', url: '/v1/users', payload: profile })).statusCode, 401);
  for (const path of [`/v1/users/${deviceId}`, `/v1/users/${userId}/history`]) assert.equal((await app.inject(path)).statusCode, 401);
});

test('returns a profile or HTTP 200/null and validates device IDs', async t => {
  const app = create({ findUserByDeviceId: async id => id === deviceId ? profile : null }, t);
  assert.deepEqual((await app.inject({ url: `/v1/users/${deviceId}`, headers: auth })).json(), { data: profile });
  const missing = await app.inject({ url: '/v1/users/00000000-0000-0000-0000-000000000000', headers: auth });
  assert.equal(missing.statusCode, 200);
  assert.deepEqual(missing.json(), { data: null });
  assert.equal((await app.inject({ url: '/v1/users/invalid%20device', headers: auth })).statusCode, 400);
});

test('returns paginated history and rejects invalid limits/cursors before storage', async t => {
  const page = { data: [{ historyId: '11', updatedAt: profile.createdAt, mosque: { name: 'Example Mosque' } }], nextCursor: '11' };
  let calls = 0;
  const app = create({ findUserHistory: async (id, query) => {
    calls++; assert.equal(id, userId); assert.deepEqual({ ...query }, { limit: 10, cursor: '12' }); return page;
  } }, t);
  const response = await app.inject({ url: `/v1/users/${userId}/history?limit=10&cursor=12`, headers: auth });
  assert.equal(response.statusCode, 200);
  assert.equal(response.headers['cache-control'], 'no-store');
  assert.deepEqual(response.json(), page);
  for (const query of ['limit=0', 'limit=101', 'cursor=-1', 'cursor=1%20OR%201=1', 'extra=true']) {
    assert.equal((await app.inject({ url: `/v1/users/${userId}/history?${query}`, headers: auth })).statusCode, 400);
  }
  assert.equal(calls, 1);
});

test('reports duplicate phones and sanitizes repository failures', async t => {
  for (const [error, status] of [[new UserError('Device ID or phone number is already registered', 409), 409], [new Error('SQL phone secret'), 503]]) {
    const failure = async () => { throw error; };
    const app = create({ createUser: failure, findUserByDeviceId: failure, findUserHistory: failure }, t);
    const response = await post(app, { deviceId, username: profile.username, phoneNumber: profile.phoneNumber });
    assert.equal(response.statusCode, status);
    assert.ok(!response.body.includes('secret'));
  }
});

test('repository generates UUIDs and stores profiles with parameterized queries', async () => {
  let values;
  const repo = createUserRepository({ execute: async (sql, params) => {
    assert.equal(sql, 'INSERT INTO users (id, username, phone_number, device_id, created_at) VALUES (?, ?, ?, ?, ?)');
    values = params;
    return [{ affectedRows: 1 }];
  } });
  const result = await repo.createUser({ deviceId, username: profile.username, phoneNumber: profile.phoneNumber });
  assert.match(result.userId, /^[a-f0-9-]{36}$/);
  assert.equal(values[0], result.userId);
  assert.equal(values[1], profile.username);
  assert.equal(values[2], profile.phoneNumber);
  assert.equal(values[3], deviceId);
  assert.equal(values[4].toISOString(), result.createdAt);
  const duplicate = createUserRepository({ execute: async () => { throw Object.assign(new Error('private'), { code: 'ER_DUP_ENTRY' }); } });
  await assert.rejects(duplicate.createUser(profile), error => error.statusCode === 409 && !error.message.includes('private'));
});

test('repository returns missing profiles as null and maps stored dates and phone numbers', async () => {
  const repo = createUserRepository({ execute: async (_sql, params) => {
    assert.ok(_sql.includes('WHERE device_id = ?'));
    assert.deepEqual(params, [deviceId]);
    return [[{ id: userId, username: profile.username, phone_number: profile.phoneNumber, device_id: deviceId, created_at: new Date(profile.createdAt) }]];
  } });
  assert.deepEqual(await repo.findUserByDeviceId(deviceId), profile);
  assert.equal(await createUserRepository({ execute: async () => [[]] }).findUserByDeviceId(deviceId), null);
});

test('history uses indexed keyset pagination, preserves big IDs and returns snapshot prayer arrays', async () => {
  const details = { mosque: { mosqueId: schedule.mosqueId, placeId: schedule.placeId, name: schedule.mosqueName }, prayerSchedule: schedule };
  const ids = ['9007199254740995', '9007199254740994', '9007199254740993'];
  const repo = createUserRepository({ execute: async (sql, params) => {
    assert.ok(sql.includes('WHERE user_id = ? AND id < ?'));
    assert.ok(sql.includes('ORDER BY id DESC LIMIT 3'));
    assert.deepEqual(params, [userId, '9007199254740996']);
    return [ids.map((id, index) => ({ id, details: index ? details : JSON.stringify(details), created_at: new Date(profile.createdAt) }))];
  } });
  const page = await repo.findUserHistory(userId, { limit: 2, cursor: '9007199254740996' });
  assert.deepEqual(page.data.map(item => item.historyId), ids.slice(0, 2));
  assert.equal(page.nextCursor, ids[1]);
  assert.equal(page.data[0].mosque.name, schedule.mosqueName);
  assert.equal(page.data[0].prayerSchedule.prayerTimes[0].namazName, 'fajr');
  assert.equal(page.data[0].updatedAt, profile.createdAt);
  assert.deepEqual(await createUserRepository({ execute: async () => [[]] }).findUserHistory(userId), { data: [], nextCursor: null });
});

function timingPool({ missingUser = false, failHistory = false } = {}) {
  const calls = [], snapshots = [];
  const connection = {
    beginTransaction: async () => calls.push('begin'), commit: async () => calls.push('commit'),
    rollback: async () => calls.push('rollback'), release: () => calls.push('release'),
    execute: async (sql, params) => {
      calls.push({ sql, params });
      if (sql.includes('FROM users')) return [missingUser ? [] : [{ id: userId }]];
      if (sql.includes('FROM mosques')) return [[{ id: schedule.mosqueId, google_place_id: schedule.placeId, address: 'Community address', latitude: '17.4', longitude: '78.4' }]];
      if (sql.includes('INSERT INTO user_timing_history')) {
        if (failHistory) throw new Error('History unavailable');
        snapshots.push(JSON.parse(params[2]));
        assert.equal(params[0], userId);
      }
      return [{ affectedRows: 1 }];
    },
  };
  return { getConnection: async () => connection, calls, snapshots };
}

test('timing saves append immutable history snapshots in the same transaction without publishing user identity', async () => {
  const pool = timingPool();
  const repository = createMosqueRepository(pool);
  const input = { ...structuredClone(schedule), userId };
  const first = await repository.savePrayerSchedule(input);
  input.prayerTimes.fajr.jamaat = '05:20';
  await repository.savePrayerSchedule(input);
  assert.equal(pool.snapshots.length, 2);
  assert.equal(pool.snapshots[0].prayerSchedule.prayerTimes.fajr.jamaat, '05:15');
  assert.equal(pool.snapshots[1].prayerSchedule.prayerTimes.fajr.jamaat, '05:20');
  assert.equal(pool.snapshots[0].mosque.name, schedule.mosqueName);
  assert.equal(pool.snapshots[0].mosque.address, 'Community address');
  assert.equal(pool.snapshots[0].mosque.latitude, 17.4);
  assert.equal(first.userId, undefined);
  assert.equal(pool.snapshots[0].prayerSchedule.userId, undefined);
  assert.equal(pool.calls.filter(call => call === 'commit').length, 2);
  for (const call of pool.calls.filter(call => call.sql?.includes('mosque_prayer_schedules'))) assert.ok(!JSON.parse(call.params[3]).userId);
});

test('missing users and history insertion failures roll back the timing save', async () => {
  for (const options of [{ missingUser: true }, { failHistory: true }]) {
    const pool = timingPool(options);
    await assert.rejects(createMosqueRepository(pool).savePrayerSchedule({ ...schedule, userId }));
    assert.deepEqual(pool.calls.slice(-2), ['rollback', 'release']);
    assert.ok(!pool.calls.includes('commit'));
    if (options.missingUser) assert.ok(!pool.calls.some(call => call.sql?.includes('INSERT INTO')));
  }
});

test('timing API accepts attribution and rejects malformed user IDs', async t => {
  let received;
  const app = buildApp({ savePrayerSchedule: async input => { received = input; const { userId, ...saved } = input; return saved; } }, {}, {}, { apiToken: 'test-token' });
  t.after(() => app.close());
  const save = body => app.inject({ method: 'PUT', url: '/v1/mosques/prayer-times', headers: auth, payload: body });
  const response = await save({ ...schedule, userId });
  assert.equal(response.statusCode, 200);
  assert.equal(received.userId, userId);
  assert.equal(response.json().data.userId, undefined);
  assert.equal((await save({ ...schedule, userId: 'invalid' })).statusCode, 400);
});

test('requires a bounded device ID when creating profiles', async t => {
  const app = create({ createUser: () => assert.fail('Must reject invalid device') }, t);
  for (const invalid of [undefined, '', 'has spaces', 'a'.repeat(129), 'bad/path']) {
    assert.equal((await post(app, { username: profile.username, phoneNumber: profile.phoneNumber, deviceId: invalid })).statusCode, 400);
  }
});
