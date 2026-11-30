import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildApp } from '../src/app.js';
import { GooglePlacesConfigurationError, GooglePhotoUnavailableError, GooglePlacesError } from '../src/google.js';

const name = 'places/mosque-1/photos/photo-1';
const url = 'https://lh3.googleusercontent.com/photo';
const path = `/v1/places/photo?name=${encodeURIComponent(name)}`;

test('returns a non-cacheable image URL through the authenticated photo endpoint', async () => {
  let received;
  const app = buildApp({}, { getPhotoUrl: async query => { received = query; return { url }; } }, {}, { apiToken: 'test-token' });
  try {
    assert.equal((await app.inject(path)).statusCode, 401);
    const response = await app.inject({ url: path + '&maxWidthPx=640', headers: { authorization: 'Bearer test-token' } });
    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.json(), { url });
    assert.equal(received.maxWidthPx, 640);
    assert.equal(response.headers['cache-control'], 'no-store');
  } finally { await app.close(); }
});

test('rejects malformed photo references and invalid sizes before calling Google', async () => {
  const app = buildApp({}, { getPhotoUrl: () => { throw new Error('Must not call Google'); } });
  try {
    for (const query of ['', '?name=https://evil.example/photo', '?name=places/a/photos/../other', `?name=${name}&maxWidthPx=0`, `?name=${name}&maxWidthPx=4801`, `?name=${name}&maxHeightPx=1.5`]) {
      assert.equal((await app.inject('/v1/places/photo' + query)).statusCode, 400);
    }
  } finally { await app.close(); }
});

test('returns useful errors without exposing the upstream message', async () => {
  for (const [error, code] of [[new GooglePlacesConfigurationError('private configuration'), 503], [new GooglePhotoUnavailableError('expired'), 404], [new GooglePlacesError('private upstream detail'), 502]]) {
    const app = buildApp({}, { getPhotoUrl: async () => { throw error; } });
    try {
      const response = await app.inject(path);
      assert.equal(response.statusCode, code);
      assert.equal(response.headers['cache-control'], 'no-store');
      assert.ok(!response.body.includes(error.message));
    } finally { await app.close(); }
  }
});
