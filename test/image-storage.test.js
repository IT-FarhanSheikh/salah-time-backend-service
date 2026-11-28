import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PutObjectCommand } from '@aws-sdk/client-s3';
import { createImageStore } from '../src/images.js';

test('stores an image and returns its permanent public URL', async () => {
  let put;
  const store = createImageStore({
    bucket: 'test-bucket',
    region: 'ap-south-1',
    s3: { send: async command => { put = command; } },
  });
  const image = await store.upload(Buffer.from([0xff, 0xd8]), 'image/jpeg');
  assert.ok(put instanceof PutObjectCommand);
  assert.equal(put.input.Bucket, 'test-bucket');
  assert.equal(put.input.Key, `clock-images/${image.imageId}`);
  assert.equal(put.input.ContentType, 'image/jpeg');
  assert.equal(put.input.ACL, undefined);
  assert.equal(image.url, `https://test-bucket.s3.ap-south-1.amazonaws.com/clock-images/${image.imageId}`);
  assert.equal(store.getUrl(image.imageId), image.url);
});
