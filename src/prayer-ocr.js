import { DetectDocumentTextCommand, TextractClient } from '@aws-sdk/client-textract';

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

// Geometry joins split OCR lines by row. Only explicit prayer labels anchor times;
// dates, the main clock, and other unlabelled numbers are never used as timings.
export function parsePrayerBlocks(blocks, { timeType = 'jamaat', provider = 'google-vision' } = {}) {
  const lines = blocks.filter(block => block.BlockType === 'LINE' && typeof block.Text === 'string');
  const rows = lines.flatMap(line => {
    const names = Object.keys(LABELS).filter(name => LABELS[name].test(normalizeText(line.Text)));
    return names.length === 1 ? [{ prayer: names[0], line }] : [];
  });
  const candidates = new Map(Object.keys(LABELS).map(name => [name, []]));
  for (const line of lines) {
    const box = line.Geometry?.BoundingBox;
    const matches = [...normalizeText(line.Text).matchAll(TIME_PATTERN)];
    if (!matches.length) continue;
    const ownRow = rows.find(row => row.line === line);
    let row = ownRow;
    if (!row && box) {
      const neighbors = rows.flatMap(candidate => {
        const label = candidate.line.Geometry?.BoundingBox;
        if (!label || (candidate.line.Page ?? 1) !== (line.Page ?? 1)) return [];
        const distance = Math.abs(box.Top + box.Height / 2 - label.Top - label.Height / 2);
        const tolerance = Math.min(0.035, Math.max(0.012, Math.max(box.Height, label.Height) * 0.65));
        return distance <= tolerance ? [{ ...candidate, distance }] : [];
      }).sort((a, b) => a.distance - b.distance);
      // Equally close rows are ambiguous; leave them for manual entry.
      if (neighbors.length === 1 || (neighbors[1]?.distance - neighbors[0]?.distance > 0.005)) row = neighbors[0];
    }
    if (!row) continue;
    for (const match of matches) {
      const value = normalizedTime(match, row.prayer);
      if (value) candidates.get(row.prayer).push({
        ...value, rawText: line.Text,
        confidence: Math.min(line.Confidence ?? 0, row.line.Confidence ?? 0),
      });
    }
  }

  const warnings = [`Single-column times are assigned to ${timeType}; confirm the time type before saving.`];
  const prayerTimes = Object.fromEntries(PRAYERS.map(prayer => [prayer, { azaan: null, jamaat: null, isAzaanEstimated: false }]));
  const jummaTimes = [];
  const detectedTimes = {};
  let recognized = 0;
  for (const [prayer, values] of candidates) {
    detectedTimes[prayer] = values;
    const unique = [...new Set(values.map(value => value.time))];
    if (unique.length !== 1) {
      warnings.push(unique.length ? `Multiple ${prayer} times detected; choose the correct values manually.` : `No readable ${prayer} time found.`);
      continue;
    }
    const confidence = Math.min(...values.map(value => value.confidence));
    if (confidence < 90) {
      warnings.push(`${prayer} OCR confidence is below 90%; enter or confirm its detected time manually.`);
      continue;
    }
    if (values.some(value => value.periodInferred)) warnings.push(`${prayer}: AM/PM was inferred from the prayer name; confirm the 24-hour time.`);
    const value = { azaan: null, jamaat: null, isAzaanEstimated: false, [timeType]: unique[0] };
    if (prayer === 'jumma') jummaTimes.push({ sequence: 1, ...value });
    else { prayerTimes[prayer] = value; recognized++; }
  }
  return {
    provider, status: recognized === 5 ? 'completed' : (recognized || jummaTimes.length) ? 'partial' : 'no_timings',
    requiresReview: true, timeType, detectedTimes, warnings,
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
  fetchImpl = fetch,
} = {}) {
  return {
    async extract({ imageId, contentType, timeType = 'jamaat' }) {
      if (!['image/jpeg', 'image/png'].includes(contentType)) {
        return { status: 'unsupported_format', requiresReview: true, draft: null, warnings: ['Use JPEG or PNG for prayer-time extraction; the original image was uploaded.'] };
      }
      if (!region || !bucket) throw new Error('OCR storage configuration is missing');
      if (provider === 'google-vision') {
        if (!visionApiKey) throw new Error('GOOGLE_VISION_API_KEY is not configured');
        const response = await fetchImpl('https://vision.googleapis.com/v1/images:annotate', {
          method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10000),
          headers: { 'Content-Type': 'application/json', 'X-Goog-Api-Key': visionApiKey },
          body: JSON.stringify({ requests: [{
            image: { source: { imageUri: `https://${bucket}.s3.${region}.amazonaws.com/clock-images/${imageId}` } },
            features: [{ type: 'DOCUMENT_TEXT_DETECTION' }],
            imageContext: { languageHints: ['en', 'ur', 'ar', 'hi'] },
          }] }),
        });
        if (!response.ok) throw new Error('Cloud Vision request failed');
        const body = await response.json();
        const result = body.responses?.[0];
        if (!result || result.error) throw new Error('Cloud Vision extraction failed');
        const blocks = visionBlocks(result.fullTextAnnotation);
        return parsePrayerBlocks(blocks, { timeType, provider: 'google-vision' });
      }
      if (provider !== 'textract') throw new Error('Unsupported OCR_PROVIDER');
      const result = await textract.send(new DetectDocumentTextCommand({
        Document: { S3Object: { Bucket: bucket, Name: `clock-images/${imageId}` } },
      }), { abortSignal: AbortSignal.timeout(10000) });
      if (!Array.isArray(result.Blocks)) throw new Error('Invalid OCR response');
      const parsed = parsePrayerBlocks(result.Blocks, { timeType });
      parsed.warnings.push('Textract does not list Urdu support; configure Google Cloud Vision for Urdu boards.');
      return parsed;
    },
  };
}
