import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createPrayerOcr, parsePrayerBlocks } from '../src/prayer-ocr.js';

const line = (Text, Top, Left = 0.3, Confidence = 99) => ({
  BlockType: 'LINE', Text, Confidence, Page: 1,
  Geometry: { BoundingBox: { Top, Left, Height: 0.03, Width: 0.2 } },
});
// Synthetic OCR output using the visible times in the supplied clock example.
const clock = [line('5:53:49', 0.1), line('10.10.2025', 0.2),
  ...[['FAJR', '5.25'], ['ZUHAR', '12.35'], ['ASR', '4.45'], ['MAGRIB', '6.19'], ['ISHA', '7.35'], ['JUMA', '1.10']]
    .flatMap(([name, time], index) => [line(name, 0.3 + index * 0.08), line(time, 0.3 + index * 0.08, 0.5)]),
  line('START 6.15 END 6.18', 0.86)];

test('joins prayer labels with digital clock times and flags AM/PM and classification assumptions', () => {
  const result = parsePrayerBlocks(clock);
  assert.equal(result.status, 'completed');
  assert.equal(result.requiresReview, true);
  assert.deepEqual(Object.values(result.draft.prayerTimes).map(prayer => prayer.jamaat), ['05:25', '12:35', '16:45', '18:19', '19:35']);
  assert.equal(result.draft.jummaTimes[0].jamaat, '13:10');
  assert.ok(Object.values(result.draft.prayerTimes).every(prayer => prayer.azaan === null && !prayer.isAzaanEstimated));
  assert.equal(result.detectedTimes.fajr[0].confidence, 99);
  assert.ok(result.warnings.some(warning => warning.includes('AM/PM')));
  assert.equal(result.draft.effectiveFrom, undefined);
});

test('preserves explicit AM/PM and 24-hour times and accepts azaan time type', () => {
  const result = parsePrayerBlocks([line('Fajr 05:15 AM', 0.2), line('ASR 16:45', 0.4), line('ISHA 8:10 PM', 0.6)], { timeType: 'azaan' });
  assert.equal(result.status, 'partial');
  assert.equal(result.draft.prayerTimes.fajr.azaan, '05:15');
  assert.equal(result.draft.prayerTimes.asr.azaan, '16:45');
  assert.equal(result.draft.prayerTimes.isha.azaan, '20:10');
  assert.ok(Object.values(result.detectedTimes).flat().every(value => !value.periodInferred));
});

test('does not populate low-confidence, conflicting, unlabelled, invalid or cross-page values', () => {
  const result = parsePrayerBlocks([
    line('FAJR 5:25', 0.1, 0.3, 70), line('ASR 4:45 5:00', 0.3),
    line('ISHA 25:99', 0.5), line('6:19', 0.7),
    line('DHUHR', 0.9), { ...line('12:35', 0.9), Page: 2 },
  ]);
  assert.equal(result.status, 'no_timings');
  assert.ok(Object.values(result.draft.prayerTimes).every(value => value.azaan === null && value.jamaat === null));
  assert.equal(result.detectedTimes.fajr[0].time, '05:25');
  assert.ok(result.warnings.some(value => value.includes('below 90%')));
  assert.ok(result.warnings.some(value => value.includes('Multiple asr')));
});

test('uses the trusted S3 key and bounds the Textract call', async () => {
  let calls = 0;
  const ocr = createPrayerOcr({ region: 'ap-southeast-2', bucket: 'clock-bucket', textract: {
    send: async (command, options) => {
      calls++;
      assert.equal(command.constructor.name, 'DetectDocumentTextCommand');
      assert.deepEqual(command.input, { Document: { S3Object: { Bucket: 'clock-bucket', Name: 'clock-images/image-id' } } });
      assert.ok(options.abortSignal instanceof AbortSignal);
      return { Blocks: clock };
    },
  } });
  const result = await ocr.extract({ imageId: 'image-id', contentType: 'image/jpeg' });
  assert.equal(result.status, 'completed');
  assert.equal(calls, 1);
  assert.equal((await ocr.extract({ imageId: 'image-id', contentType: 'image/heic' })).status, 'unsupported_format');
  assert.equal(calls, 1);
});

test('handles empty, invalid, denied and missing-configuration OCR responses', async () => {
  assert.equal(parsePrayerBlocks([]).status, 'no_timings');
  for (const send of [async () => ({}), async () => { throw Object.assign(new Error('private credentials'), { name: 'AccessDeniedException' }); }]) {
    const ocr = createPrayerOcr({ region: 'ap-southeast-2', bucket: 'clock-bucket', textract: { send } });
    await assert.rejects(ocr.extract({ imageId: 'id', contentType: 'image/png' }));
  }
  const ocr = createPrayerOcr({ region: '', bucket: '', textract: { send: () => assert.fail('Must not call AWS') } });
  await assert.rejects(ocr.extract({ imageId: 'id', contentType: 'image/png' }));
});
