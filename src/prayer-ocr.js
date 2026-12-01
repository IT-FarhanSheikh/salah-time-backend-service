import { DetectDocumentTextCommand, TextractClient } from '@aws-sdk/client-textract';
import { createVisionAuth } from './vision-auth.js';

export class PrayerOcrError extends Error {
  constructor(code, { httpStatus, providerCode, reason } = {}) {
    super(code);
    this.name = 'PrayerOcrError';
    this.code = code;
    this.httpStatus = httpStatus;
    this.providerCode = providerCode;
    this.reason = reason;
  }
}

function visionError(httpStatus, error) {
  const reasons = ['API_KEY_INVALID', 'API_KEY_SERVICE_BLOCKED', 'API_KEY_IP_ADDRESS_BLOCKED', 'SERVICE_DISABLED', 'BILLING_DISABLED'];
  const reason = error?.details?.map(detail => detail.reason).find(value => reasons.includes(value));
  const providerCode = Number.isInteger(error?.code) ? error.code : undefined;
  const code = reason === 'BILLING_DISABLED' ? 'OCR_BILLING_DISABLED'
    : reason === 'SERVICE_DISABLED' ? 'OCR_API_DISABLED'
    : httpStatus === 429 || providerCode === 8 ? 'OCR_RATE_LIMITED'
    : [401, 403].includes(httpStatus) || providerCode === 7 || reason ? 'OCR_ACCESS_DENIED'
    : httpStatus === 200 && [3, 5].includes(providerCode) ? 'OCR_IMAGE_UNREADABLE' : 'OCR_UPSTREAM_ERROR';
  return new PrayerOcrError(code, { httpStatus, providerCode, reason });
}

const PRAYERS = ['fajr', 'dhuhr', 'asr', 'maghrib', 'isha'];
const PRAYER_NAMES = {
  fajr: ['fajr', 'fajar', 'fajir', 'فجر', 'الفجر', 'फज्र', 'फजर', 'फजिर'],
  dhuhr: ['dhuhr', 'zuhr', 'zuhar', 'zuhur', 'zohar', 'zohur', 'ظهر', 'الظهر', 'ظہر', 'जुहर', 'जुह्र', 'जोहर', 'जहर'],
  asr: ['asr', 'asar', 'عصر', 'العصر', 'अस्र', 'असर'],
  maghrib: ['maghrib', 'magrib', 'مغرب', 'المغرب', 'मगरिब', 'मग्रिब', 'मगरब'],
  isha: ['isha', 'ishaa', 'esha', 'عشاء', 'عشا', 'العشاء', 'इशा', 'ईशा', 'इशां'],
  jumma: ['jumma', 'jummah', 'juma', 'jumuah', 'jumah', 'جمعة', 'الجمعة', 'جمعہ', 'جمعه', 'जुमा', 'जुम्मा', 'जुमुआ'],
};

function normalizeText(text) {
  return text.normalize('NFKC')
    .replace(/[\u0610-\u061a\u064b-\u065f\u0670\u06d6-\u06ed\u093c]/g, '')
    .replace(/[\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, '')
    .replace(/[٠-٩۰-۹०-९]/g, digit => {
      const code = digit.codePointAt(0);
      return String(code - (code >= 0x0966 ? 0x0966 : code >= 0x06f0 ? 0x06f0 : 0x0660));
    })
    .replace(/ہ/g, 'ه').replace(/\u066b/g, '.')
    .replace(/(?<![\p{L}\p{M}])(?:صباحا|صباح|صبح|ص|पूर्वाह्न|सुबह)(?![\p{L}\p{M}])/gu, ' AM')
    .replace(/(?<![\p{L}\p{M}])(?:مساء|بعدالظهر|دوپهر|شام|رات|م|अपराह्न|दोपहर|शाम|रात)(?![\p{L}\p{M}])/gu, ' PM');
}

// Unicode letter boundaries work for Arabic/Urdu and Hindi as well as Latin.
const LABELS = Object.fromEntries(Object.entries(PRAYER_NAMES).map(([prayer, names]) => [
  prayer, new RegExp(`(?<![\\p{L}\\p{M}])(?:${names.map(normalizeText).join('|')})(?![\\p{L}\\p{M}])`, 'iu'),
]));
const TIME_PATTERN = /(?<![\d:.])(\d{1,2})\s*[:.]\s*(\d{2})(?:\s*([ap])\.?m\.?)?(?![\d:.])/gi;

function normalizedTime(match, prayer) {
  let hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour > 23 || minute > 59 || (match[3] && (hour < 1 || hour > 12))) return null;
  const periodInferred = !match[3] && hour >= 1 && hour <= 12;
  if (match[3]) hour = hour % 12 + (match[3].toLowerCase() === 'p' ? 12 : 0);
  else if (periodInferred) hour = hour % 12 + (prayer === 'fajr' ? 0 : 12);
  return { time: `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`, periodInferred };
}

const TYPE_NAMES = {
  azaan: ['azaan', 'azan', 'adhan', 'adhaan', 'اذان', 'أذان', 'الاذان', 'الأذان', 'अजान'],
  jamaat: ['jamaat', 'jamat', 'jamaah', 'iqamah', 'iqama', 'جماعت', 'جماعة', 'الجماعة', 'اقامة', 'إقامة', 'الاقامة', 'الإقامة', 'जमात', 'जमाअत', 'इकामत'],
};
const TYPE_LABELS = Object.fromEntries(Object.entries(TYPE_NAMES).map(([type, names]) => [
  type, new RegExp(`(?<![\\p{L}\\p{M}])(?:${names.map(normalizeText).join('|')})(?![\\p{L}\\p{M}])`, 'iu'),
]));
const boxOf = item => item.Geometry?.BoundingBox;
const centerX = box => box.Left + box.Width / 2;
const centerY = box => box.Top + box.Height / 2;

function lineParts(line) {
  let offset = 0;
  return (line.Words?.length ? line.Words : [line]).map(word => {
    const text = normalizeText(word.Text);
    const part = { text, start: offset, end: offset + text.length, box: boxOf(word), confidence: word.Confidence ?? 0 };
    offset += text.length + 1;
    return part;
  });
}

function nearestRow(line, rows) {
  const own = rows.find(row => row.lines.includes(line));
  if (own) return own;
  const box = boxOf(line);
  if (!box) return null;
  const neighbors = rows.flatMap(row => {
    if (!row.box || row.page !== (line.Page ?? 1)) return [];
    const distance = Math.abs(centerY(box) - centerY(row.box));
    const tolerance = Math.min(0.035, Math.max(0.012, Math.max(box.Height, row.box.Height) * 0.65));
    return distance <= tolerance ? [{ row, distance }] : [];
  }).sort((a, b) => a.distance - b.distance);
  if (neighbors.length > 1 && neighbors[1].distance - neighbors[0].distance <= 0.005) return null;
  return neighbors[0]?.row ?? null;
}

function columnType(box, page, headers) {
  if (!box) return null;
  const above = headers.filter(header => header.page === page && header.box &&
    header.box.Top + header.box.Height <= box.Top + 0.005);
  if (!above.length) return null;
  const latest = Math.max(...above.map(header => centerY(header.box)));
  const candidates = above.filter(header => latest - centerY(header.box) <= 0.025)
    .map(header => ({ ...header, distance: Math.abs(centerX(header.box) - centerX(box)) }))
    .filter(header => header.distance <= Math.min(0.18, Math.max(0.04, (header.box.Width + box.Width) / 2)))
    .sort((a, b) => a.distance - b.distance);
  const first = candidates[0];
  if (!first || candidates.some(header => header.type !== first.type && header.distance - first.distance <= 0.02)) return null;
  return first;
}

// Read each field independently. Neither column order nor time order establishes
// azaan/jamaat: classification requires an inline label or a column heading.
export function parsePrayerBlocks(blocks, { provider = 'google-vision' } = {}) {
  const indexed = new Map(blocks.map(block => [block.Id, block]));
  const lines = blocks.filter(block => block.BlockType === 'LINE' && typeof block.Text === 'string')
    .map(line => ({ ...line, Words: line.Words ?? (line.Relationships ?? [])
      .filter(link => link.Type === 'CHILD').flatMap(link => link.Ids.map(id => indexed.get(id)))
      .filter(word => word?.BlockType === 'WORD') }));
  const rows = [];
  const headers = [];
  for (const line of lines) {
    for (const part of lineParts(line)) {
      for (const [type, pattern] of Object.entries(TYPE_LABELS)) {
        if (pattern.test(part.text)) headers.push({ type, box: part.box, page: line.Page ?? 1, confidence: part.confidence });
      }
    }
    const names = Object.keys(LABELS).filter(name => LABELS[name].test(normalizeText(line.Text)));
    if (names.length !== 1) continue;
    const prayer = names[0];
    const label = lineParts(line).find(part => LABELS[prayer].test(part.text));
    const box = label?.box ?? boxOf(line);
    const duplicate = box && rows.find(row => row.prayer === prayer && row.page === (line.Page ?? 1) && row.box &&
      Math.abs(centerY(row.box) - centerY(box)) <= 0.012);
    if (duplicate) duplicate.lines.push(line);
    else rows.push({ prayer, box, page: line.Page ?? 1, confidence: label?.confidence ?? line.Confidence ?? 0, lines: [line] });
  }
  const candidates = new Map(Object.keys(LABELS).map(name => [name, []]));
  for (const line of lines) {
    const row = nearestRow(line, rows);
    if (!row) continue;
    const parts = lineParts(line);
    const text = parts.map(part => part.text).join(' ');
    const matches = [...text.matchAll(TIME_PATTERN)];
    const inline = Object.entries(TYPE_LABELS).flatMap(([type, pattern]) =>
      [...text.matchAll(new RegExp(pattern.source, 'giu'))].map(match => ({ type, start: match.index, end: match.index + match[0].length })));
    // Inline labels are prefixes: "Azan 05:00 Jamaat 05:15". A header row
    // containing both labels is handled using word geometry instead.
    const prefixLabels = matches.length && inline.some(label => label.end <= matches[0].index);
    for (const [index, match] of matches.entries()) {
      const value = normalizedTime(match, row.prayer);
      if (!value) continue;
      const words = parts.filter(part => part.start < match.index + match[0].length && part.end > match.index);
      const previousEnd = index ? matches[index - 1].index + matches[index - 1][0].length : 0;
      const labels = prefixLabels ? inline.filter(label => label.start >= previousEnd && label.end <= match.index) : [];
      let classification = labels.length === 1 ? { type: labels[0].type, confidence: Math.min(...parts
        .filter(part => part.start < labels[0].end && part.end > labels[0].start).map(part => part.confidence)) } : null;
      // Do not use a whole-line box to position two separate times.
      if (!classification && (line.Words.length || matches.length === 1)) {
        classification = columnType(words[0]?.box, row.page, headers);
      }
      candidates.get(row.prayer).push({ ...value, row, type: classification?.type ?? null, rawText: line.Text,
        confidence: Math.min(row.confidence, ...words.map(word => word.confidence), classification?.confidence ?? 100) });
    }
  }

  const warnings = [];
  const emptyPrayer = () => ({ azaan: null, jamaat: null, isAzaanEstimated: false });
  function fields(prayer, values) {
    const result = emptyPrayer();
    if (!values.length) warnings.push(`No readable ${prayer} time found.`);
    if (values.some(value => !value.type)) warnings.push(`${prayer}: azaan/jamaat labels are unclear; classify the detected times manually.`);
    for (const type of ['azaan', 'jamaat']) {
      const typed = values.filter(value => value.type === type);
      const unique = [...new Set(typed.map(value => value.time))];
      if (unique.length > 1) warnings.push(`Multiple ${prayer} ${type} times detected; choose the correct value manually.`);
      else if (unique.length === 1) {
        if (Math.min(...typed.map(value => value.confidence)) < 90) warnings.push(`${prayer} ${type} OCR confidence is below 90%; confirm it manually.`);
        else result[type] = unique[0];
      }
    }
    if (values.some(value => value.periodInferred)) warnings.push(`${prayer}: AM/PM was inferred from the prayer name; confirm the 24-hour time.`);
    return result;
  }
  const prayerTimes = Object.fromEntries(PRAYERS.map(prayer => [prayer, fields(prayer, candidates.get(prayer))]));
  const friday = candidates.get('jumma');
  const jummaRows = [...new Set(friday.map(value => value.row))].sort((a, b) => (a.box?.Top ?? 0) - (b.box?.Top ?? 0));
  const jummaTimes = jummaRows.map((row, index) => ({ sequence: index + 1, ...fields('jumma', friday.filter(value => value.row === row)) }));
  const complete = [...Object.values(prayerTimes), ...jummaTimes].every(value => value.azaan && value.jamaat);
  const detectedTimes = Object.fromEntries([...candidates].map(([prayer, values]) => [prayer, values.map(({ row, ...value }) => value)]));
  return {
    provider, status: complete ? 'completed' : [...candidates.values()].some(values => values.length) ? 'partial' : 'no_timings',
    requiresReview: true, detectedTimes, warnings,
    draft: { prayerTimes, jummaTimes, source: 'OCR' },
  };
}

function visionBlocks(annotation) {
  const lines = [];
  for (const [pageIndex, page] of (annotation?.pages ?? []).entries()) {
    if (!(page.width > 0 && page.height > 0)) throw new Error('Invalid Cloud Vision page dimensions');
    for (const block of page.blocks ?? []) {
      for (const paragraph of block.paragraphs ?? []) {
        let words = [];
        const flush = () => {
          if (!words.length) return;
          const vertices = words.flatMap(word => word.boundingBox?.vertices ?? []);
          const xs = vertices.map(vertex => vertex.x ?? 0);
          const ys = vertices.map(vertex => vertex.y ?? 0);
          const box = vertices.length ? {
            Left: Math.min(...xs) / page.width, Top: Math.min(...ys) / page.height,
            Width: (Math.max(...xs) - Math.min(...xs)) / page.width,
            Height: (Math.max(...ys) - Math.min(...ys)) / page.height,
          } : undefined;
          lines.push({
            BlockType: 'LINE', Page: pageIndex + 1,
            Text: words.map(word => (word.symbols ?? []).map(symbol => symbol.text ?? '').join('')).join(' '),
            Confidence: Math.min(...words.map(word => word.confidence ?? 0)) * 100,
            Geometry: box ? { BoundingBox: box } : undefined,
            Words: words.map(word => {
              const points = word.boundingBox?.vertices ?? [];
              const x = points.map(point => point.x ?? 0), y = points.map(point => point.y ?? 0);
              return {
                Text: (word.symbols ?? []).map(symbol => symbol.text ?? '').join(''),
                Confidence: (word.confidence ?? 0) * 100,
                Geometry: points.length ? { BoundingBox: {
                  Left: Math.min(...x) / page.width, Top: Math.min(...y) / page.height,
                  Width: (Math.max(...x) - Math.min(...x)) / page.width,
                  Height: (Math.max(...y) - Math.min(...y)) / page.height,
                } } : undefined,
              };
            }),
          });
          words = [];
        };
        for (const word of paragraph.words ?? []) {
          words.push(word);
          if ((word.symbols ?? []).some(symbol => ['LINE_BREAK', 'EOL_SURE_SPACE'].includes(symbol.property?.detectedBreak?.type))) flush();
        }
        flush();
      }
    }
  }
  return lines;
}

export function createPrayerOcr({
  region = process.env.AWS_REGION,
  bucket = process.env.S3_BUCKET,
  textract = new TextractClient({ region, maxAttempts: 2 }),
  provider = process.env.OCR_PROVIDER ?? 'google-vision',
  visionApiKey = process.env.GOOGLE_VISION_API_KEY,
  visionKeyFile = process.env.GOOGLE_APPLICATION_CREDENTIALS,
  visionAuth,
  fetchImpl = fetch,
} = {}) {
  const getVisionHeaders = visionAuth ?? createVisionAuth({ apiKey: visionApiKey, keyFile: visionKeyFile });
  return {
    async extract({ imageId, contentType }) {
      if (!['image/jpeg', 'image/png'].includes(contentType)) {
        return { status: 'unsupported_format', requiresReview: true, draft: null, warnings: ['Use JPEG or PNG for prayer-time extraction; the original image was uploaded.'] };
      }
      if (!region || !bucket) throw new PrayerOcrError('OCR_NOT_CONFIGURED');
      if (provider === 'google-vision') {
        let authHeaders;
        try { authHeaders = await getVisionHeaders(); }
        catch (error) { throw new PrayerOcrError(error.code === 'OCR_NOT_CONFIGURED' ? error.code : 'OCR_ACCESS_DENIED'); }
        let response;
        try {
          response = await fetchImpl('https://vision.googleapis.com/v1/images:annotate', {
          method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10000),
          headers: { 'Content-Type': 'application/json', ...authHeaders },
          body: JSON.stringify({ requests: [{
            image: { source: { imageUri: `https://${bucket}.s3.${region}.amazonaws.com/clock-images/${imageId}` } },
            features: [{ type: 'DOCUMENT_TEXT_DETECTION' }],
            imageContext: { languageHints: ['en', 'ur', 'ar', 'hi'] },
          }] }),
          });
        } catch (error) {
          throw new PrayerOcrError(['TimeoutError', 'AbortError'].includes(error?.name) ? 'OCR_TIMEOUT' : 'OCR_UPSTREAM_ERROR');
        }
        let body;
        try { body = await response.json(); }
        catch { throw new PrayerOcrError('OCR_UPSTREAM_ERROR', { httpStatus: response.status }); }
        if (!response.ok) throw visionError(response.status, body?.error);
        const result = body.responses?.[0];
        if (!result || result.error) throw visionError(response.status, result?.error);
        const blocks = visionBlocks(result.fullTextAnnotation);
        return parsePrayerBlocks(blocks, { provider: 'google-vision' });
      }
      if (provider !== 'textract') throw new PrayerOcrError('OCR_NOT_CONFIGURED');
      const result = await textract.send(new DetectDocumentTextCommand({
        Document: { S3Object: { Bucket: bucket, Name: `clock-images/${imageId}` } },
      }), { abortSignal: AbortSignal.timeout(10000) });
      if (!Array.isArray(result.Blocks)) throw new Error('Invalid OCR response');
      const parsed = parsePrayerBlocks(result.Blocks, { provider: 'aws-textract' });
      parsed.warnings.push('Textract does not list Urdu support; configure Google Cloud Vision for Urdu boards.');
      return parsed;
    },
  };
}
