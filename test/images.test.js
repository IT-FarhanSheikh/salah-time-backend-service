import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildApp } from '../src/app.js';

const imageId = '94f4bba0-748a-4cd5-8f17-4cb096eac16d';
const storage = {
  upload: async () => ({ imageId, url: 'https://s3.example/public' }),
  getUrl: async () => 'https://s3.example/public',
};
const repository = { findNearby: async () => [], findByPlaceIds: async () => new Map() };
const google = { findNearby: async () => [] };

function multipartImage(bytes) {
  const boundary = 'salah-time-test';
  return {
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
    payload: Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="image"; filename="clock.jpg"\r\nContent-Type: image/jpeg\r\n\r\n`),
      bytes,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]),
  };
}

test('uploads an image and returns a public URL and image ID', async () => {
  let receivedType;
  const app = buildApp(repository, google, {
    ...storage,
    upload: async (_buffer, contentType) => {
      receivedType = contentType;
      return storage.upload();
    },
  });
  const response = await app.inject({ method: 'POST', url: '/v1/images', ...multipartImage(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])) });
  assert.equal(response.statusCode, 201);
  assert.equal(response.json().imageId, imageId);
  assert.equal(response.json().expiresInSeconds, undefined);
  assert.equal(response.json().url, 'https://s3.example/public');
  assert.equal(receivedType, 'image/jpeg');
  await app.close();
});

test('rejects files that are not images', async () => {
  const app = buildApp(repository, google, storage);
  const response = await app.inject({ method: 'POST', url: '/v1/images', ...multipartImage(Buffer.from('not an image')) });
  assert.equal(response.statusCode, 415);
  await app.close();
});

test('rejects images above the size limit', async () => {
  const app = buildApp(repository, google, storage);
  const response = await app.inject({ method: 'POST', url: '/v1/images', ...multipartImage(Buffer.alloc(8 * 1024 * 1024 + 1, 1)) });
  assert.equal(response.statusCode, 413);
  await app.close();
});

test('returns a public viewing URL for an image ID', async () => {
  const app = buildApp(repository, google, storage);
  const response = await app.inject(`/v1/images/${imageId}/url`);
  assert.equal(response.statusCode, 200);
  assert.equal(response.json().url, 'https://s3.example/public');
  await app.close();
});
