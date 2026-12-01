import { DetectDocumentTextCommand, TextractClient } from '@aws-sdk/client-textract';

const PRAYERS = ['fajr', 'dhuhr', 'asr', 'maghrib', 'isha'];
const LABELS = {
  fajr: /\b(?:fajr|fajar|fajir)\b/i,
  dhuhr: /\b(?:dhuhr|zuhr|zuhar|zuhur|zohar|zohur)\b/i,
  asr: /\b(?:asr|asar)\b/i,
  maghrib: /\b(?:maghrib|magrib)\b/i,
  isha: /\b(?:isha|ishaa|esha)\b/i,
  jumma: /\b(?:jumma|jummah|juma|jumuah|jumah)\b/i,
};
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
export function parsePrayerBlocks(blocks, { timeType = 'jamaat' } = {}) {
  const lines = blocks.filter(block => block.BlockType === 'LINE' && typeof block.Text === 'string');
  const rows = lines.flatMap(line => {
    const names = Object.keys(LABELS).filter(name => LABELS[name].test(line.Text));
    return names.length === 1 ? [{ prayer: names[0], line }] : [];
  });
  const candidates = new Map(Object.keys(LABELS).map(name => [name, []]));
  for (const line of lines) {
    const box = line.Geometry?.BoundingBox;
    const matches = [...line.Text.matchAll(TIME_PATTERN)];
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
        ...value, rawText: match[0],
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
    provider: 'aws-textract', status: recognized === 5 ? 'completed' : (recognized || jummaTimes.length) ? 'partial' : 'no_timings',
    requiresReview: true, timeType, detectedTimes, warnings,
    draft: { prayerTimes, jummaTimes, source: 'OCR' },
  };
}

export function createPrayerOcr({
  region = process.env.AWS_REGION,
  bucket = process.env.S3_BUCKET,
  textract = new TextractClient({ region, maxAttempts: 2 }),
} = {}) {
  return {
    async extract({ imageId, contentType, timeType = 'jamaat' }) {
      if (!['image/jpeg', 'image/png'].includes(contentType)) {
        return { status: 'unsupported_format', requiresReview: true, draft: null, warnings: ['Use JPEG or PNG for prayer-time extraction; the original image was uploaded.'] };
      }
      if (!region || !bucket) throw new Error('OCR storage configuration is missing');
      const result = await textract.send(new DetectDocumentTextCommand({
        Document: { S3Object: { Bucket: bucket, Name: `clock-images/${imageId}` } },
      }), { abortSignal: AbortSignal.timeout(10000) });
      if (!Array.isArray(result.Blocks)) throw new Error('Invalid OCR response');
      return parsePrayerBlocks(result.Blocks, { timeType });
    },
  };
}
