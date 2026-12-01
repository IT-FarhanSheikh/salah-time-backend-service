import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createPrayerOcr as createActualPrayerOcr, parsePrayerBlocks } from '../src/prayer-ocr.js';

const createPrayerOcr = options => createActualPrayerOcr({ visionKeyFile: '', ...options });

const line = (Text, Top, Left = 0.3, Confidence = 99) => ({
  BlockType: 'LINE', Text, Confidence, Page: 1,
  Geometry: { BoundingBox: { Top, Left, Height: 0.03, Width: 0.2 } },
});
// Synthetic OCR output using the visible times in the supplied clock example.
const clock = [line('JAMAAT', 0.25, 0.5), line('5:53:49', 0.1), line('10.10.2025', 0.2),
  ...[['FAJR', '5.25'], ['ZUHAR', '12.35'], ['ASR', '4.45'], ['MAGRIB', '6.19'], ['ISHA', '7.35'], ['JUMA', '1.10']]
    .flatMap(([name, time], index) => [line(name, 0.3 + index * 0.08), line(time, 0.3 + index * 0.08, 0.5)]),
  line('START 6.15 END 6.18', 0.86)];

test('joins prayer labels with digital clock times and flags AM/PM and classification assumptions', () => {
  const result = parsePrayerBlocks(clock);
  assert.equal(result.status, 'partial');
  assert.equal(result.requiresReview, true);
  assert.deepEqual(Object.values(result.draft.prayerTimes).map(prayer => prayer.jamaat), ['05:25', '12:35', '16:45', '18:19', '19:35']);
  assert.equal(result.draft.jummaTimes[0].jamaat, '13:10');
  assert.ok(Object.values(result.draft.prayerTimes).every(prayer => prayer.azaan === null && !prayer.isAzaanEstimated));
  assert.equal(result.detectedTimes.fajr[0].confidence, 99);
  assert.ok(result.warnings.some(warning => warning.includes('AM/PM')));
  assert.equal(result.draft.effectiveFrom, undefined);
});

test('preserves explicit AM/PM and 24-hour times and accepts azaan time type', () => {
  const result = parsePrayerBlocks([line('Fajr Azaan 05:15 AM', 0.2), line('ASR Azaan 16:45', 0.4), line('ISHA Azaan 8:10 PM', 0.6)], {});
  assert.equal(result.status, 'partial');
  assert.equal(result.draft.prayerTimes.fajr.azaan, '05:15');
  assert.equal(result.draft.prayerTimes.asr.azaan, '16:45');
  assert.equal(result.draft.prayerTimes.isha.azaan, '20:10');
  assert.ok(Object.values(result.detectedTimes).flat().every(value => !value.periodInferred));
});

test('does not populate low-confidence, conflicting, unlabelled, invalid or cross-page values', () => {
  const result = parsePrayerBlocks([
    line('FAJR Azaan 5:25', 0.1, 0.3, 70), line('ASR Azaan 4:45 Azaan 5:00', 0.3),
    line('ISHA 25:99', 0.5), line('6:19', 0.7),
    line('DHUHR', 0.9), { ...line('12:35', 0.9), Page: 2 },
  ]);
  assert.equal(result.status, 'partial');
  assert.ok(Object.values(result.draft.prayerTimes).every(value => value.azaan === null && value.jamaat === null));
  assert.equal(result.detectedTimes.fajr[0].time, '05:25');
  assert.ok(result.warnings.some(value => value.includes('below 90%')));
  assert.ok(result.warnings.some(value => value.includes('Multiple asr')));
});

test('uses the trusted S3 key and bounds the Textract call', async () => {
  let calls = 0;
  const ocr = createPrayerOcr({ region: 'ap-southeast-2', bucket: 'clock-bucket', provider: 'textract', textract: {
    send: async (command, options) => {
      calls++;
      assert.equal(command.constructor.name, 'DetectDocumentTextCommand');
      assert.deepEqual(command.input, { Document: { S3Object: { Bucket: 'clock-bucket', Name: 'clock-images/image-id' } } });
      assert.ok(options.abortSignal instanceof AbortSignal);
      return { Blocks: clock };
    },
  } });
  const result = await ocr.extract({ imageId: 'image-id', contentType: 'image/jpeg' });
  assert.equal(result.status, 'partial');
  assert.equal(calls, 1);
  assert.equal((await ocr.extract({ imageId: 'image-id', contentType: 'image/heic' })).status, 'unsupported_format');
  assert.equal(calls, 1);
});

test('handles empty, invalid, denied and missing-configuration OCR responses', async () => {
  assert.equal(parsePrayerBlocks([]).status, 'no_timings');
  for (const send of [async () => ({}), async () => { throw Object.assign(new Error('private credentials'), { name: 'AccessDeniedException' }); }]) {
    const ocr = createPrayerOcr({ region: 'ap-southeast-2', bucket: 'clock-bucket', provider: 'textract', textract: { send } });
    await assert.rejects(ocr.extract({ imageId: 'id', contentType: 'image/png' }));
  }
  const ocr = createPrayerOcr({ region: '', bucket: '', provider: 'textract', textract: { send: () => assert.fail('Must not call AWS') } });
  await assert.rejects(ocr.extract({ imageId: 'id', contentType: 'image/png' }));
});

test('normalizes English, Arabic, Urdu and Hindi prayer names and digit scripts', () => {
  const boards = [
    [['Fajr', '5:25'], ['Dhuhr', '12:35'], ['Asr', '4:45'], ['Maghrib', '6:19'], ['Isha', '7:35'], ['Jummah', '1:10']],
    [['الْفَجْر', '٥:٢٥'], ['الظُّهْر', '١٢:٣٥'], ['العَصْر', '٤:٤٥'], ['المَغْرِب', '٦:١٩'], ['العِشَاء', '٧:٣٥'], ['الجُمُعَة', '١:١٠']],
    [['فجر', '۵:۲۵'], ['ظہر', '۱۲:۳۵'], ['عصر', '۴:۴۵'], ['مغرب', '۶:۱۹'], ['عشاء', '۷:۳۵'], ['جمعہ', '۱:۱۰']],
    [['फ़ज्र', '५:२५'], ['ज़ुहर', '१२:३५'], ['अस्र', '४:४५'], ['मग़रिब', '६:१९'], ['इशा', '७:३५'], ['जुम्मा', '१:१०']],
  ];
  for (const board of boards) {
    const result = parsePrayerBlocks([line('JAMAAT', 0.03, 0.4), ...board.flatMap(([label, time], index) => [
      line(label, 0.1 + index * 0.1, 0.7), line(time, 0.1 + index * 0.1, 0.4),
    ])]);
    assert.equal(result.status, 'partial', board[0][0]);
    assert.deepEqual(Object.values(result.draft.prayerTimes).map(value => value.jamaat), ['05:25', '12:35', '16:45', '18:19', '19:35']);
    assert.equal(result.draft.jummaTimes[0].jamaat, '13:10');
    assert.equal(result.requiresReview, true);
  }
});

test('handles mixed scripts, local AM/PM markers, RTL controls and Unicode word boundaries', () => {
  const result = parsePrayerBlocks([
    line('فجر Fajr جماعت ۰۵:۲۵ صبح', 0.1),
    line('الظهر إقامة ١٢:٣٥ م', 0.3),
    line('अस्र जमात ०४:४५ अपराह्न', 0.5),
    line('ISHA Jamaat \u200f۷:۳۵\u200e PM', 0.7),
    line('notfajrword 05:55', 0.9),
  ]);
  assert.equal(result.draft.prayerTimes.fajr.jamaat, '05:25');
  assert.equal(result.draft.prayerTimes.dhuhr.jamaat, '12:35');
  assert.equal(result.draft.prayerTimes.asr.jamaat, '16:45');
  assert.equal(result.draft.prayerTimes.isha.jamaat, '19:35');
  assert.equal(result.detectedTimes.fajr.length, 1);
  assert.equal(result.detectedTimes.fajr[0].rawText, 'فجر Fajr جماعت ۰۵:۲۵ صبح');
  assert.ok(Object.values(result.detectedTimes).flat().every(value => !value.periodInferred));
});

const visionWord = (text, left, top, endLine = true, confidence = 0.99) => ({
  confidence,
  boundingBox: { vertices: [{ x: left, y: top }, { x: left + 100, y: top }, { x: left + 100, y: top + 30 }, { x: left, y: top + 30 }] },
  symbols: [...text].map((text, index, chars) => ({ text, ...(endLine && index === chars.length - 1 ? { property: { detectedBreak: { type: 'LINE_BREAK' } } } : {}) })),
});
const visionResponse = words => ({ responses: [{ fullTextAnnotation: { pages: [{ width: 1000, height: 1000,
  blocks: [{ paragraphs: [{ words }] }],
}] } }] });

test('Cloud Vision requests all four languages with a trusted image URL and keeps the key out of the URL', async () => {
  const ocr = createPrayerOcr({ region: 'ap-southeast-2', bucket: 'clock-bucket',
    provider: undefined, visionApiKey: 'test-vision-key',
    textract: { send: () => assert.fail('Must not call Textract') },
    fetchImpl: async (url, options) => {
      assert.equal(url, 'https://vision.googleapis.com/v1/images:annotate');
      assert.equal(options.headers['X-Goog-Api-Key'], 'test-vision-key');
      assert.equal(options.redirect, 'error');
      assert.ok(options.signal instanceof AbortSignal);
      const [request] = JSON.parse(options.body).requests;
      assert.deepEqual(request.imageContext.languageHints, ['en', 'ur', 'ar', 'hi']);
      assert.deepEqual(request.features, [{ type: 'DOCUMENT_TEXT_DETECTION' }]);
      assert.equal(request.image.source.imageUri, 'https://clock-bucket.s3.ap-southeast-2.amazonaws.com/clock-images/id');
      return Response.json(visionResponse([visionWord('جماعت', 400, 30), visionWord('فجر', 700, 100), visionWord('۵:۲۵', 400, 100)]));
    },
  });
  const result = await ocr.extract({ imageId: 'id', contentType: 'image/jpeg' });
  assert.equal(result.provider, 'google-vision');
  assert.equal(result.status, 'partial');
  assert.equal(result.draft.prayerTimes.fajr.jamaat, '05:25');
  assert.equal(result.detectedTimes.fajr[0].confidence, 99);
});

test('Vision combines inline words and leaves low-confidence values for review', async () => {
  const ocr = createPrayerOcr({ region: 'ap-southeast-2', bucket: 'clock-bucket',
    provider: 'google-vision', visionApiKey: 'key',
    fetchImpl: async () => Response.json(visionResponse([
      visionWord('JAMAAT', 400, 30), visionWord('फ़ज्र', 200, 100, false), visionWord('५:२५', 400, 100),
      visionWord('عصر', 700, 400), visionWord('۴:۴۵', 400, 400, true, 0.7),
    ])),
  });
  const result = await ocr.extract({ imageId: 'id', contentType: 'image/png' });
  assert.equal(result.draft.prayerTimes.fajr.jamaat, '05:25');
  assert.equal(result.draft.prayerTimes.asr.jamaat, null);
  assert.equal(result.detectedTimes.asr[0].confidence, 70);
});

test('Vision handles no text and rejects upstream failures or missing credentials without fallback calls', async () => {
  const options = { region: 'ap-southeast-2', bucket: 'clock-bucket', provider: 'google-vision', visionApiKey: 'key',
    textract: { send: () => assert.fail('No automatic second-provider request') } };
  const empty = createPrayerOcr({ ...options, fetchImpl: async () => Response.json({ responses: [{}] }) });
  assert.equal((await empty.extract({ imageId: 'id', contentType: 'image/jpeg' })).status, 'no_timings');
  for (const fetchImpl of [
    async () => new Response('', { status: 403 }),
    async () => Response.json({ responses: [{ error: { code: 7 } }] }),
    async () => Response.json({}),
    async () => { throw new Error('network'); },
  ]) {
    await assert.rejects(createPrayerOcr({ ...options, fetchImpl }).extract({ imageId: 'id', contentType: 'image/jpeg' }));
  }
  const unconfigured = createPrayerOcr({ ...options, visionApiKey: '', fetchImpl: () => assert.fail('Missing key') });
  await assert.rejects(unconfigured.extract({ imageId: 'id', contentType: 'image/jpeg' }));
});

const dailyPairs = [['05:00', '05:15'], ['12:30', '13:00'], ['16:00', '16:15'], ['18:05', '18:10'], ['19:30', '19:45']];
function dualBoard(names, headings, reversed = false) {
  const azaanX = reversed ? 0.7 : 0.35;
  const jamaatX = reversed ? 0.35 : 0.7;
  return [line(headings[0], 0.1, azaanX), line(headings[1], 0.1, jamaatX),
    ...names.flatMap((name, index) => [line(name, 0.25 + index * 0.1, 0.05),
      line(dailyPairs[index][0], 0.25 + index * 0.1, azaanX),
      line(dailyPairs[index][1], 0.25 + index * 0.1, jamaatX)])];
}

test('extracts both azaan and jamaat with multilingual headings and reversed RTL columns', () => {
  for (const [names, headings, reversed] of [
    [['FAJR', 'DHUHR', 'ASR', 'MAGHRIB', 'ISHA'], ['AZAAN', 'JAMAAT'], false],
    [['الفجر', 'الظهر', 'العصر', 'المغرب', 'العشاء'], ['أذان', 'إقامة'], true],
    [['فجر', 'ظہر', 'عصر', 'مغرب', 'عشاء'], ['اذان', 'جماعت'], true],
    [['फ़ज्र', 'ज़ुहर', 'अस्र', 'मग़रिब', 'इशा'], ['अज़ान', 'जमाअत'], false],
  ]) {
    const result = parsePrayerBlocks(dualBoard(names, headings, reversed));
    assert.equal(result.status, 'completed', names[0]);
    assert.deepEqual(Object.values(result.draft.prayerTimes).map(value => [value.azaan, value.jamaat]), dailyPairs);
    assert.ok(result.detectedTimes.fajr.some(value => value.type === 'azaan'));
    assert.ok(result.detectedTimes.fajr.some(value => value.type === 'jamaat'));
    assert.equal(result.timeType, undefined);
  }
});

test('extracts explicit inline labels without choosing one timeType', () => {
  const result = parsePrayerBlocks([line('Fajr Azaan 05:00 Jamaat 05:15', 0.3),
    line('ASR اذان ٤:٠٠ جماعت ٤:١٥', 0.5)]);
  assert.deepEqual(result.draft.prayerTimes.fajr, { azaan: '05:00', jamaat: '05:15', isAzaanEstimated: false });
  assert.deepEqual(result.draft.prayerTimes.asr, { azaan: '16:00', jamaat: '16:15', isAzaanEstimated: false });
});

test('keeps unlabelled times unclassified and never fabricates the other field', () => {
  const result = parsePrayerBlocks([line('Fajr 05:00 05:15', 0.3), line('ASR 16:15', 0.5)], { timeType: 'jamaat' });
  assert.deepEqual(result.draft.prayerTimes.fajr, { azaan: null, jamaat: null, isAzaanEstimated: false });
  assert.equal(result.draft.prayerTimes.asr.jamaat, null);
  assert.equal(result.detectedTimes.fajr.length, 2);
  assert.ok(result.detectedTimes.fajr.every(value => value.type === null));
  assert.ok(result.warnings.some(value => value.includes('labels are unclear')));
});

test('separates both fields for multiple Jumma congregations', () => {
  const result = parsePrayerBlocks([
    ...dualBoard(['FAJR', 'DHUHR', 'ASR', 'MAGHRIB', 'ISHA'], ['AZAAN', 'JAMAAT']),
    line('Jumma 1', 0.8, 0.05), line('12:45', 0.8, 0.35), line('13:15', 0.8, 0.7),
    line('Jumma 2', 0.9, 0.05), line('13:45', 0.9, 0.35), line('14:00', 0.9, 0.7),
  ]);
  assert.deepEqual(result.draft.jummaTimes, [
    { sequence: 1, azaan: '12:45', jamaat: '13:15', isAzaanEstimated: false },
    { sequence: 2, azaan: '13:45', jamaat: '14:00', isAzaanEstimated: false },
  ]);
});

test('rejects a conflicting field while preserving the other recognized time', () => {
  const result = parsePrayerBlocks([line('Fajr Azaan 05:00 Azaan 05:05 Jamaat 05:15', 0.3)]);
  assert.equal(result.draft.prayerTimes.fajr.azaan, null);
  assert.equal(result.draft.prayerTimes.fajr.jamaat, '05:15');
  assert.ok(result.warnings.some(value => value.includes('Multiple fajr azaan')));
});

test('Vision word geometry separates merged row/heading lines and field confidence', async () => {
  const ocr = createPrayerOcr({ region: 'ap-southeast-2', bucket: 'bucket', provider: 'google-vision', visionApiKey: 'key',
    fetchImpl: async () => Response.json(visionResponse([
      visionWord('AZAAN', 350, 30, false), visionWord('JAMAAT', 700, 30),
      visionWord('FAJR', 50, 200, false), visionWord('05:00', 350, 200, false), visionWord('05:15', 700, 200, true, 0.7),
    ])),
  });
  const result = await ocr.extract({ imageId: 'id', contentType: 'image/jpeg' });
  assert.equal(result.draft.prayerTimes.fajr.azaan, '05:00');
  assert.equal(result.draft.prayerTimes.fajr.jamaat, null);
  assert.equal(result.detectedTimes.fajr.find(value => value.type === 'azaan').confidence, 99);
  assert.ok(result.warnings.some(value => value.includes('jamaat OCR confidence')));
});

test('reports safe Cloud Vision error codes and log metadata without exposing the key', async () => {
  for (const [status, body, expected, reason] of [
    [403, { error: { code: 403, message: 'secret-key', details: [{ reason: 'SERVICE_DISABLED' }] } }, 'OCR_API_DISABLED', 'SERVICE_DISABLED'],
    [400, { error: { code: 400, details: [{ reason: 'API_KEY_INVALID' }] } }, 'OCR_ACCESS_DENIED', 'API_KEY_INVALID'],
    [403, { error: { code: 403, details: [{ reason: 'BILLING_DISABLED' }] } }, 'OCR_BILLING_DISABLED', 'BILLING_DISABLED'],
    [429, { error: { code: 429 } }, 'OCR_RATE_LIMITED', undefined],
    [200, { responses: [{ error: { code: 3, message: 'Could not fetch image' } }] }, 'OCR_IMAGE_UNREADABLE', undefined],
    [503, { error: { code: 503 } }, 'OCR_UPSTREAM_ERROR', undefined],
  ]) {
    const client = createPrayerOcr({ region: 'ap-southeast-2', bucket: 'bucket', visionApiKey: 'secret-key', provider: 'google-vision',
      fetchImpl: async () => Response.json(body, { status }) });
    await assert.rejects(client.extract({ imageId: 'id', contentType: 'image/png' }), error => {
      assert.equal(error.code, expected);
      assert.equal(error.httpStatus, status);
      assert.equal(error.reason, reason);
      assert.ok(!error.message.includes('secret-key'));
      return true;
    });
  }
});

test('distinguishes missing Vision configuration from timeout', async () => {
  const missing = createPrayerOcr({ region: 'ap-southeast-2', bucket: 'bucket', provider: 'google-vision', visionApiKey: '' });
  await assert.rejects(missing.extract({ imageId: 'id', contentType: 'image/png' }), { code: 'OCR_NOT_CONFIGURED' });
  const timedOut = createPrayerOcr({ region: 'ap-southeast-2', bucket: 'bucket', provider: 'google-vision', visionApiKey: 'key',
    fetchImpl: async () => { throw Object.assign(new Error('key'), { name: 'TimeoutError' }); } });
  await assert.rejects(timedOut.extract({ imageId: 'id', contentType: 'image/png' }), { code: 'OCR_TIMEOUT' });
});

test('Cloud Vision uses service-account authentication headers without sending an API key', async () => {
  const client = createPrayerOcr({ region: 'ap-southeast-2', bucket: 'bucket', provider: 'google-vision',
    visionApiKey: 'unused-key', visionAuth: async () => ({ authorization: 'Bearer test-token' }),
    fetchImpl: async (_url, options) => {
      assert.equal(options.headers.authorization, 'Bearer test-token');
      assert.equal(options.headers['X-Goog-Api-Key'], undefined);
      return Response.json({ responses: [{}] });
    },
  });
  assert.equal((await client.extract({ imageId: 'id', contentType: 'image/jpeg' })).status, 'no_timings');
});
