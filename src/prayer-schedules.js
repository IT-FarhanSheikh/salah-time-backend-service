export class ScheduleError extends Error {
  constructor(message, statusCode) {
    super(message);
    this.statusCode = statusCode;
  }
}

const time = { type: ['string', 'null'], pattern: '^([01][0-9]|2[0-3]):[0-5][0-9]$' };
const prayer = {
  type: 'object', additionalProperties: false,
  required: ['azaan', 'jamaat', 'isAzaanEstimated'],
  properties: { azaan: time, jamaat: time, isAzaanEstimated: { type: 'boolean' } },
};
const prayers = ['fajr', 'dhuhr', 'asr', 'maghrib', 'isha'];
const date = { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' };
export const scheduleSchema = {
  type: 'object', additionalProperties: false,
  required: ['mosqueName', 'timezone', 'prayerTimes', 'jummaTimes', 'effectiveFrom', 'effectiveUntil', 'source', 'imageUrl', 'remarks'],
  anyOf: [
    { required: ['mosqueId'], properties: { mosqueId: { not: { type: 'null' } } } },
    { required: ['placeId'], properties: { placeId: { not: { type: 'null' } } } },
  ],
  properties: {
    userId: { type: 'string', format: 'uuid' },
    mosqueId: { type: ['string', 'null'], minLength: 1, maxLength: 36, pattern: '^[A-Za-z0-9_-]+$' },
    placeId: { type: ['string', 'null'], minLength: 1, maxLength: 255, pattern: '^[A-Za-z0-9_-]+$' },
    mosqueName: { type: 'string', minLength: 1, maxLength: 255, pattern: '\\S' },
    timezone: { type: 'string', minLength: 1, maxLength: 100 },
    prayerTimes: { anyOf: [
      { type: 'object', additionalProperties: false, required: prayers,
        properties: Object.fromEntries(prayers.map(name => [name, prayer])) },
      { type: 'array', minItems: prayers.length, maxItems: prayers.length, items: {
        ...prayer, required: [...prayer.required, 'namazName'],
        properties: { ...prayer.properties, namazName: { type: 'string', enum: prayers } },
      } },
    ] },
    jummaTimes: { type: 'array', maxItems: 10, items: {
      ...prayer, required: [...prayer.required, 'sequence'],
      properties: { ...prayer.properties, namazName: { type: 'string', const: 'jumma' }, sequence: { type: 'integer', minimum: 1, maximum: 10 } },
    } },
    effectiveFrom: date,
    effectiveUntil: { ...date, type: ['string', 'null'] },
    source: { type: 'string', enum: ['OCR', 'MANUAL', 'USER'] },
    imageUrl: { type: ['string', 'null'], maxLength: 2048 },
    remarks: { type: ['string', 'null'], maxLength: 2000 },
  },
};

// Keep the stored JSON compatible with existing schedules; expose arrays at the API boundary.
export function formatSchedule(schedule) {
  if (!schedule) return null;
  return {
    ...schedule,
    prayerTimes: Array.isArray(schedule.prayerTimes) ? schedule.prayerTimes
      : Object.entries(schedule.prayerTimes).map(([namazName, times]) => ({ namazName, ...times })),
    jummaTimes: schedule.jummaTimes.map(times => ({ ...times, namazName: 'jumma' })),
  };
}

export function normalizeSchedule(schedule) {
  const entries = schedule.prayerTimes;
  if (Array.isArray(entries) && new Set(entries.map(item => item.namazName)).size !== prayers.length) {
    throw new ScheduleError('Each daily namazName must appear exactly once', 400);
  }
  return {
    ...schedule,
    prayerTimes: Array.isArray(entries)
      ? Object.fromEntries(entries.map(({ namazName, ...times }) => [namazName, times])) : entries,
    jummaTimes: schedule.jummaTimes.map(({ namazName, ...times }) => times),
  };
}

export function validateSchedule(value) {
  try { new Intl.DateTimeFormat('en', { timeZone: value.timezone }); }
  catch { throw new ScheduleError('Use a valid IANA timezone', 400); }
  for (const date of [value.effectiveFrom, value.effectiveUntil].filter(Boolean)) {
    const parsed = new Date(`${date}T00:00:00Z`);
    if (date < '1000-01-01' || !Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) {
      throw new ScheduleError('Use valid calendar dates from year 1000', 400);
    }
  }
  if (value.effectiveUntil && value.effectiveUntil < value.effectiveFrom) {
    throw new ScheduleError('effectiveUntil must be on or after effectiveFrom', 400);
  }
  const sequences = value.jummaTimes.map(item => item.sequence);
  if (new Set(sequences).size !== sequences.length) throw new ScheduleError('Jumma sequences must be unique', 400);
  for (const item of [...Object.values(value.prayerTimes), ...value.jummaTimes]) {
    if (!item.azaan && !item.jamaat) throw new ScheduleError('Each prayer must have an azaan or jamaat time', 400);
    if (item.isAzaanEstimated && !item.azaan) throw new ScheduleError('An estimated azaan must include its time', 400);
  }
  if (value.imageUrl !== null) {
    let url;
    try { url = new URL(value.imageUrl); } catch { throw new ScheduleError('imageUrl must be an HTTPS URL', 400); }
    if (url.protocol !== 'https:' || url.username || url.password) throw new ScheduleError('imageUrl must be an HTTPS URL', 400);
  }
}

export function isScheduleActive(schedule, now = new Date()) {
  const parts = new Intl.DateTimeFormat('en', {
    timeZone: schedule.timezone, year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(now);
  const values = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  const today = `${values.year}-${values.month}-${values.day}`;
  return schedule.effectiveFrom <= today && (!schedule.effectiveUntil || today <= schedule.effectiveUntil);
}
