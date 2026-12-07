import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createClaudeOcr } from '../src/claude-ocr.js';

const input = { buffer: Buffer.from('image-bytes'), contentType: 'image/jpeg' };
const reading = (namazName, time, timingType = 'unknown', extra = {}) => ({ namazName, time, timingType,
  periodInferred: true, sequence: 1, evidence: `${namazName} ${time}`, ...extra });
const response = (readings, extra = {}) => Response.json({ type: 'message', stop_reason: 'end_turn',
  content: [{ type: 'text', text: JSON.stringify({ readings, warnings: [] }) }],
  usage: { input_tokens: 100, output_tokens: 50, output_tokens_details: { thinking_tokens: 10 } }, ...extra,
});
const create = fetchImpl => createClaudeOcr({ apiKey: 'test-key', fetchImpl });

test('sends an inline image to Haiku using structured JSON output and bounded inference', async () => {
  const result = await create(async (url, options) => {
    assert.equal(url, 'https://api.anthropic.com/v1/messages');
    assert.equal(options.headers.Authorization, 'Bearer test-key');
    assert.equal(options.headers['anthropic-version'], '2026-10-21');
    assert.equal(options.redirect, 'error');
    assert.ok(options.signal instanceof AbortSignal);
    const body = JSON.parse(options.body);
    assert.equal(body.model, 'claude-haiku-5-5');
    assert.equal(body.max_tokens, 4096);
    assert.deepEqual(body.messages[0].content[0], { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: input.buffer.toString('base64') } });
    assert.equal(body.output_config.format.type, 'json_schema');
    assert.equal(body.output_config.format.schema.additionalProperties, false);
    assert.equal(body.output_config.effort, 'low');
    return response([reading('fajr', '05:25', 'azaan')]);
  }).extract(input);
  assert.equal(result.provider, 'claude');
  assert.equal(result.model, 'claude-haiku-5-5');
  assert.equal(result.requiresReview, true);
  assert.equal(result.draft.prayerTimes.fajr.azaan, '05:25');
  assert.equal(result.detectedTimes.fajr[0].confidence, null);
  assert.deepEqual(result.usage, { inputTokens: 100, outputTokens: 50, reasoningTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 150 });
});

test('normalizes inferred periods, removes duplicate unclassified readings and preserves unknowns', async () => {
  const result = await create(async () => response([
    reading('asr', '04:15', 'azaan'), reading('asr', '16:15', 'azaan'),
    reading('asr', '04:30', 'jamaat'), reading('asr', '16:30'), reading('isha', '07:35'),
    reading('jumma', '01:45', 'jamaat'),
  ])).extract(input);
  assert.deepEqual(result.draft.prayerTimes.asr, { azaan: '16:15', jamaat: '16:30', isAzaanEstimated: false });
  assert.equal(result.detectedTimes.asr.length, 2);
  assert.equal(result.draft.prayerTimes.isha.jamaat, null);
  assert.equal(result.detectedTimes.isha[0].type, null);
  assert.equal(result.draft.jummaTimes[0].jamaat, '13:45');
  assert.ok(result.warnings.some(value => value.includes('AM/PM')));
});

test('rejects invalid, refused and truncated responses without exposing model output', async () => {
  for (const value of [
    () => response([reading('other', '05:00')]),
    () => response([reading('fajr', '25:00')]),
    () => response([reading('fajr', '05:00', 'invented')]),
    () => response([reading('jumma', '13:30', 'jamaat', { sequence: 0 })]),
    () => response([], { stop_reason: 'max_tokens' }),
    () => response([], { stop_reason: 'refusal' }),
    () => response([], { content: [{ type: 'text', text: 'not JSON private content' }] }),
    () => new Response('not JSON'),
  ]) {
    await assert.rejects(create(async () => value()).extract(input), error => error.code === 'OCR_INVALID_RESPONSE' && !error.message.includes('private'));
  }
});

test('maps upstream failures and timeouts to safe error codes', async () => {
  for (const [status, code] of [[401, 'OCR_ACCESS_DENIED'], [403, 'OCR_ACCESS_DENIED'], [404, 'OCR_MODEL_UNAVAILABLE'], [413, 'OCR_IMAGE_TOO_LARGE'], [429, 'OCR_RATE_LIMITED'], [529, 'OCR_UPSTREAM_ERROR']]) {
    await assert.rejects(create(async () => new Response('private API key', { status })).extract(input), error => error.code === code && !error.message.includes('private'));
  }
  await assert.rejects(create(async () => { throw Object.assign(new Error('private'), { name: 'TimeoutError' }); }).extract(input), { code: 'OCR_TIMEOUT' });
});

test('validates configuration, formats and encoded image size before contacting Anthropic', async () => {
  const fetchImpl = () => assert.fail('Must not call Anthropic');
  await assert.rejects(createClaudeOcr({ apiKey: '', fetchImpl }).extract(input), { code: 'OCR_NOT_CONFIGURED' });
  await assert.rejects(createClaudeOcr({ apiKey: 'key', model: 'unexpected-model', fetchImpl }).extract(input), { code: 'OCR_NOT_CONFIGURED' });
  assert.equal((await createClaudeOcr({ fetchImpl }).extract({ ...input, contentType: 'image/heic' })).status, 'unsupported_format');
  await assert.rejects(create(fetchImpl).extract({ ...input, buffer: Buffer.alloc(8 * 1024 * 1024) }), { code: 'OCR_IMAGE_TOO_LARGE' });
});

test('reports no timings for an empty result without inventing fields', async () => {
  const result = await create(async () => response([])).extract(input);
  assert.equal(result.status, 'no_timings');
  assert.ok(Object.values(result.draft.prayerTimes).every(value => value.azaan === null && value.jamaat === null));
});
