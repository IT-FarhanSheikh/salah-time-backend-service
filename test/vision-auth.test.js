import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createVisionAuth } from '../src/vision-auth.js';

test('uses service-account headers in preference to an API key', async () => {
  let calls = 0;
  const headers = await createVisionAuth({ keyFile: '/private/credential.json', apiKey: 'unused-api-key',
    googleAuth: { getRequestHeaders: async url => {
      calls++;
      assert.equal(url, 'https://vision.googleapis.com/v1/images:annotate');
      return new Headers({ authorization: 'Bearer test-access-token' });
    } },
  })();
  assert.equal(headers.authorization, 'Bearer test-access-token');
  assert.equal(headers['X-Goog-Api-Key'], undefined);
  assert.equal(calls, 1);
});

test('supports API-key authentication when no credential file is configured', async () => {
  assert.deepEqual(await createVisionAuth({ keyFile: '', apiKey: ' test-api-key ' })(), { 'X-Goog-Api-Key': 'test-api-key' });
  await assert.rejects(createVisionAuth({ keyFile: '', apiKey: '' })(), { code: 'OCR_NOT_CONFIGURED' });
});

test('does not fall back to an API key or expose credential failures', async () => {
  for (const code of ['ENOENT', 'EACCES', 'invalid_grant']) {
    const auth = createVisionAuth({ keyFile: '/private/credential.json', apiKey: 'unused-api-key',
      googleAuth: { getRequestHeaders: async () => { throw Object.assign(new Error('private key and token'), { code }); } },
    });
    await assert.rejects(auth(), error => {
      assert.equal(error.code, code === 'invalid_grant' ? 'OCR_ACCESS_DENIED' : 'OCR_NOT_CONFIGURED');
      assert.ok(!error.message.includes('private'));
      return true;
    });
  }
});

test('supports a scoped service-account token for a separate Google endpoint', async () => {
  const endpoint = 'https://aiplatform.googleapis.com/v1/projects/test-project';
  const headers = await createVisionAuth({ keyFile: '/private/credential.json', apiKey: '',
    scopes: ['https://www.googleapis.com/auth/cloud-platform'], endpoint,
    googleAuth: { getRequestHeaders: async url => { assert.equal(url, endpoint); return new Headers({ authorization: 'Bearer test' }); } },
  })();
  assert.equal(headers.authorization, 'Bearer test');
});
