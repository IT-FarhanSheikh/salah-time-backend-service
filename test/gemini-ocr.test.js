import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createGeminiOcr } from '../src/gemini-ocr.js';

const reading = (namazName, time, timingType = 'unknown', extra = {}) => ({ namazName, time, timingType,
  periodInferred: true, sequence: 1, evidence: `${namazName} ${time}`, ...extra });
const providerResponse = (readings, extra = {}) => Response.json({
  candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify({ readings, warnings: [] }) }] } }],
  usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 50, thoughtsTokenCount: 10, totalTokenCount: 160 }, ...extra,
});
const create = fetchImpl => createGeminiOcr({ projectId: 'test-project', keyFile: '', authHeaders: async () => ({ authorization: 'Bearer test-token' }), fetchImpl });
const input = { buffer: Buffer.from('image-bytes'), contentType: 'image/jpeg' };

test('sends inline image bytes with bounded requests and structured schema, exposing only safe usage metadata', async () => {
  const result = await create(async (url, options) => {
    assert.equal(url, 'https://aiplatform.googleapis.com/v1/projects/test-project/locations/global/publishers/google/models/gemini-3.8-flash:generateContent');
    assert.equal(options.headers.authorization, 'Bearer test-token');
    assert.equal(options.redirect, 'error');
    assert.ok(options.signal instanceof AbortSignal);
    const request = JSON.parse(options.body);
    assert.deepEqual(request.contents[0].parts[1], { inlineData: { mimeType: 'image/jpeg', data: input.buffer.toString('base64') } });
    assert.equal(request.generationConfig.responseMimeType, 'application/json');
    assert.deepEqual(request.generationConfig.thinkingConfig, { thinkingLevel: 'LOW' });
    return providerResponse([reading('fajr', '05:25', 'azaan')]);
  }).extract(input);
  assert.equal(result.provider, 'gemini');
  assert.equal(result.requiresReview, true);
  assert.equal(result.draft.prayerTimes.fajr.azaan, '05:25');
  assert.deepEqual(result.usage, { inputTokens: 100, outputTokens: 50, reasoningTokens: 10, totalTokens: 160 });
  assert.equal(result.detectedTimes.fajr[0].confidence, null);
});

test('corrects inferred periods and reconciles duplicates without assigning unknown timing types', async () => {
  const result = await create(async () => providerResponse([
    reading('asr', '04:15', 'azaan'), reading('asr', '16:15', 'azaan'),
    reading('asr', '04:30', 'jamaat'), reading('asr', '16:30'),
    reading('jumma', '01:45', 'jamaat'), reading('jumma', '13:45'),
    reading('isha', '07:35'),
  ])).extract(input);
  assert.deepEqual(result.draft.prayerTimes.asr, { azaan: '16:15', jamaat: '16:30', isAzaanEstimated: false });
  assert.equal(result.detectedTimes.asr.length, 2);
  assert.equal(result.detectedTimes.jumma.length, 1);
  assert.equal(result.draft.jummaTimes[0].jamaat, '13:45');
  assert.equal(result.draft.prayerTimes.isha.jamaat, null);
  assert.equal(result.detectedTimes.isha[0].time, '19:35');
  assert.equal(result.detectedTimes.isha[0].type, null);
  assert.equal(result.status, 'partial');
  assert.ok(result.warnings.some(value => value.includes('AM/PM')));
});

test('keeps conflicting values out of fields and preserves multiple Jumma congregations', async () => {
  const result = await create(async () => providerResponse([
    reading('fajr', '05:00', 'azaan'), reading('fajr', '05:10', 'azaan'), reading('fajr', '05:30', 'jamaat'),
    reading('jumma', '13:00', 'azaan'), reading('jumma', '13:30', 'jamaat'),
    reading('jumma', '14:00', 'azaan', { sequence: 2 }), reading('jumma', '14:30', 'jamaat', { sequence: 2 }),
  ])).extract(input);
  assert.equal(result.draft.prayerTimes.fajr.azaan, null);
  assert.equal(result.draft.prayerTimes.fajr.jamaat, '05:30');
  assert.deepEqual(result.draft.jummaTimes.map(item => [item.sequence, item.azaan, item.jamaat]), [[1, '13:00', '13:30'], [2, '14:00', '14:30']]);
});

test('reports complete and empty results without fabricating missing values', async () => {
  const all = ['fajr', 'dhuhr', 'asr', 'maghrib', 'isha'].flatMap(name => [reading(name, '05:00', 'azaan'), reading(name, '05:15', 'jamaat')]);
  assert.equal((await create(async () => providerResponse(all)).extract(input)).status, 'completed');
  const empty = await create(async () => providerResponse([])).extract(input);
  assert.equal(empty.status, 'no_timings');
  assert.ok(Object.values(empty.draft.prayerTimes).every(value => value.azaan === null && value.jamaat === null));
});

test('preserves explicit AM/PM rather than converting an explicitly morning time', async () => {
  const result = await create(async () => providerResponse([reading('jumma', '01:45', 'jamaat', { periodInferred: false })])).extract(input);
  assert.equal(result.draft.jummaTimes[0].jamaat, '01:45');
});

test('rejects malformed, truncated, blocked or invalid model output', async () => {
  const invalidResponses = [
    () => providerResponse([reading('fajr', '25:00')]),
    () => providerResponse([reading('other', '05:00')]),
    () => providerResponse([reading('jumma', '13:00', 'azaan', { sequence: null })]),
    () => providerResponse([reading('fajr', '05:00', 'invented')]),
    () => providerResponse([reading('fajr', '05:00', 'azaan', { periodInferred: 'true' })]),
    () => providerResponse([], { candidates: [{ finishReason: 'MAX_TOKENS', content: { parts: [{ text: '{' }] } }] }),
    () => providerResponse([], { candidates: [] }),
    () => new Response('not json'),
  ];
  for (const response of invalidResponses) await assert.rejects(create(async () => response()).extract(input), { code: 'OCR_INVALID_RESPONSE' });
});

test('maps provider errors and timeouts without exposing upstream bodies', async () => {
  for (const [status, code] of [[403, 'OCR_ACCESS_DENIED'], [404, 'OCR_MODEL_UNAVAILABLE'], [429, 'OCR_RATE_LIMITED'], [500, 'OCR_UPSTREAM_ERROR']]) {
    await assert.rejects(create(async () => new Response('private upstream credentials', { status })).extract(input), error => error.code === code && !error.message.includes('private'));
  }
  await assert.rejects(create(async () => { throw Object.assign(new Error('secret'), { name: 'TimeoutError' }); }).extract(input), { code: 'OCR_TIMEOUT' });
});

test('checks configuration and formats before any inference request', async () => {
  const neverFetch = () => assert.fail('Must not call Gemini');
  const missing = createGeminiOcr({ projectId: '', keyFile: '', fetchImpl: neverFetch });
  await assert.rejects(missing.extract(input), { code: 'OCR_NOT_CONFIGURED' });
  const denied = createGeminiOcr({ projectId: 'test-project', authHeaders: async () => { throw new Error('private key'); }, fetchImpl: neverFetch });
  await assert.rejects(denied.extract(input), { code: 'OCR_ACCESS_DENIED' });
  const unsupported = await missing.extract({ ...input, contentType: 'image/heic' });
  assert.equal(unsupported.status, 'unsupported_format');
});
