import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildApp } from '../src/app.js';

test('public deployment requires a bearer token but keeps health accessible', async () => {
  let calls = 0;
  const repository = { findNearby: async () => { calls++; return [{ mosqueId: 'test' }]; } };
  const app = buildApp(repository, {}, {}, { apiToken: 'development-test-token' });
  try {
    assert.equal((await app.inject('/health')).statusCode, 200);
    assert.equal((await app.inject({ method: 'OPTIONS', url: '/v1/images' })).statusCode, 204);
    for (const token of [undefined, 'Bearer wrong-token', 'Bearer ' + 'x'.repeat(22)]) {
      const headers = token ? { authorization: token } : {};
      assert.equal((await app.inject({ url: '/v1/mosques/nearby?lat=17&lng=78', headers })).statusCode, 401);
    }
    assert.equal(calls, 0);
    const response = await app.inject({
      url: '/v1/mosques/nearby?lat=17&lng=78',
      headers: { authorization: 'Bearer development-test-token' },
    });
    assert.equal(response.statusCode, 200);
    assert.equal(calls, 1);
  } finally {
    await app.close();
  }
});
