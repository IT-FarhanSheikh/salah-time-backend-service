import Fastify from 'fastify';
import { registerUserRoutes } from './users.js';
import { PrayerOcrError } from './prayer-ocr.js';
import { ScheduleError, scheduleSchema, validateSchedule, formatSchedule, normalizeSchedule } from './prayer-schedules.js';
import { timingSafeEqual } from 'node:crypto';
import multipart from '@fastify/multipart';
import { fileTypeFromBuffer } from 'file-type';
import { GooglePlacesConfigurationError, GooglePhotoUnavailableError, PHOTO_NAME_PATTERN } from './google.js';
import { ImageStorageConfigurationError } from './images.js';

const formatMosques = mosques => mosques.map(mosque => {
  const prayerSchedule = formatSchedule(mosque.prayerSchedule);
  return { ...mosque, prayerSchedule, timingAvailable: Boolean(prayerSchedule),
    timezone: prayerSchedule?.timezone ?? null,
    prayerTimes: prayerSchedule?.prayerTimes ?? [], jummaTimes: prayerSchedule?.jummaTimes ?? [],
  };
});

const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif']);

export function buildApp(repository, google, images, { apiToken = process.env.API_TOKEN, prayerOcr, geminiOcr, claudeOcr, userRepository } = {}) {
  const app = Fastify({ logger: true, routerOptions: { maxParamLength: 255 }, ajv: { customOptions: { removeAdditional: false } } });
  app.register(multipart, { limits: { files: 1, fields: 0, parts: 1, fileSize: MAX_IMAGE_BYTES } });

  app.addHook('onRequest', async (request, reply) => {
    if (request.method === 'OPTIONS') return reply.code(204).send();
    if (!apiToken || request.url.split('?')[0] === '/health') return;
    const expected = Buffer.from(`Bearer ${apiToken}`);
    const supplied = Buffer.from(request.headers.authorization ?? '');
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
      return reply.header('WWW-Authenticate', 'Bearer').code(401).send({ error: 'Unauthorized' });
    }
  });

  app.get('/health', async () => ({ status: 'ok' }));
  registerUserRoutes(app, userRepository);

  const uploadOptions = {
    schema: { querystring: {
      type: 'object', additionalProperties: false,
      properties: { extractTimings: { type: 'boolean', default: true }, timeType: { type: 'string', enum: ['azaan', 'jamaat'], description: 'Deprecated; both timing types are extracted automatically' } },
    } },
  };
  const uploadImage = (extractor, inlineImage = false) => async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    let file;
    let buffer;
    try {
      file = await request.file();
      if (!file || file.fieldname !== 'image') {
        return reply.code(400).send({ error: 'Upload one file using the image field' });
      }
      buffer = await file.toBuffer();
    } catch (error) {
      if (error instanceof app.multipartErrors.RequestFileTooLargeError) {
        return reply.code(413).send({ error: 'Image must be 8 MB or smaller' });
      }
      if (error instanceof app.multipartErrors.InvalidMultipartContentTypeError ||
          error instanceof app.multipartErrors.FilesLimitError ||
          error instanceof app.multipartErrors.FieldsLimitError ||
          error instanceof app.multipartErrors.PartsLimitError) {
        return reply.code(400).send({ error: 'Expected one multipart image file' });
      }
      throw error;
    }

    const detected = await fileTypeFromBuffer(buffer);
    if (!detected || !IMAGE_TYPES.has(detected.mime)) {
      return reply.code(415).send({ error: 'Use a JPEG, PNG, WebP, HEIC, or HEIF image' });
    }

    try {
      const uploaded = await images.upload(buffer, detected.mime);
      if (!request.query.extractTimings) return reply.code(201).send({ ...uploaded, ocr: { status: 'skipped', draft: null } });
      let ocr;
      try {
        if (!extractor) throw new PrayerOcrError('OCR_NOT_CONFIGURED');
        ocr = await extractor.extract({ imageId: uploaded.imageId, contentType: detected.mime, ...(inlineImage ? { buffer } : {}) });
        if (ocr.draft) ocr.draft = { ...formatSchedule(ocr.draft), imageUrl: uploaded.url };
        if (ocr.detectedTimes) {
          ocr.detectedTimes = Object.entries(ocr.detectedTimes).map(([namazName, times]) => ({ namazName, times }));
        }
      } catch (error) {
        // Keep a successfully stored image usable even if OCR is unavailable.
        const errorCode = error instanceof PrayerOcrError ? error.code : 'OCR_UPSTREAM_ERROR';
        request.log.warn({ errorName: error.name, errorCode, httpStatus: error.httpStatus, providerCode: error.providerCode, reason: error.reason }, 'Prayer-time extraction failed');
        ocr = { status: 'unavailable', errorCode, requiresReview: true, draft: null, warnings: ['Image uploaded, but extraction failed. Enter timings manually or try another upload.'] };
      }
      return reply.code(201).send({ ...uploaded, ocr });
    } catch (error) {
      request.log.error({ err: error }, 'Image upload failed');
      const unconfigured = error instanceof ImageStorageConfigurationError;
      return reply.code(unconfigured ? 503 : 502).send({
        error: unconfigured ? 'Image storage is not configured' : 'Image upload failed',
      });
    }
  };
  app.post('/v1/images', uploadOptions, uploadImage(prayerOcr));
  app.post('/v1/gemini/upload', uploadOptions, uploadImage(geminiOcr, true));
  app.post('/v1/claude/upload', uploadOptions, uploadImage(claudeOcr, true));

  app.get('/v1/images/:imageId/url', {
    schema: {
      params: {
        type: 'object',
        required: ['imageId'],
        properties: { imageId: { type: 'string', pattern: '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' } },
      },
    },
  }, async (request, reply) => {
    try {
      return { url: await images.getUrl(request.params.imageId) };
    } catch (error) {
      request.log.error({ err: error }, 'Image URL generation failed');
      const unconfigured = error instanceof ImageStorageConfigurationError;
      return reply.code(unconfigured ? 503 : 502).send({
        error: unconfigured ? 'Image storage is not configured' : 'Could not create image URL',
      });
    }
  });

  app.get('/v1/places/photo', {
    schema: {
      querystring: {
        type: 'object', required: ['name'], additionalProperties: false,
        properties: {
          name: { type: 'string', pattern: PHOTO_NAME_PATTERN, maxLength: 4096 },
          maxWidthPx: { type: 'integer', minimum: 1, maximum: 4800 },
          maxHeightPx: { type: 'integer', minimum: 1, maximum: 4800 },
        },
      },
    },
  }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    try {
      return await google.getPhotoUrl(request.query);
    } catch (error) {
      request.log.error({ err: error }, 'Google photo request failed');
      if (error instanceof GooglePhotoUnavailableError) {
        return reply.code(404).send({ error: 'Photo unavailable; refresh nearby results for a new photo reference' });
      }
      const unconfigured = error instanceof GooglePlacesConfigurationError;
      return reply.code(unconfigured ? 503 : 502).send({
        error: unconfigured ? 'Google Places is not configured' : 'Photo is temporarily unavailable',
      });
    }
  });

  app.put('/v1/mosques/prayer-times', { schema: { body: scheduleSchema } }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    try {
      const schedule = normalizeSchedule(request.body);
      validateSchedule(schedule);
      return { data: formatSchedule(await repository.savePrayerSchedule(schedule)) };
    } catch (error) {
      if (error instanceof ScheduleError) return reply.code(error.statusCode).send({ error: error.message });
      request.log.error({ err: error }, 'Prayer schedule save failed');
      return reply.code(503).send({ error: 'Could not save prayer schedule; please retry' });
    }
  });

  app.get('/v1/mosques/by-place-id/:placeId', {
    schema: {
      params: { type: 'object', required: ['placeId'], properties: {
        placeId: { type: 'string', minLength: 1, maxLength: 255, pattern: '^[A-Za-z0-9_-]+$' },
      } },
      querystring: { type: 'object', additionalProperties: false, properties: {} },
    },
  }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    let local;
    try {
      local = await repository.findByPlaceId(request.params.placeId);
    } catch (error) {
      request.log.error({ err: error }, 'Mosque lookup failed');
      return reply.code(503).send({ error: 'Could not load mosque; please retry' });
    }
    const respond = (mosque, extra = {}) => ({ data: formatMosques([mosque])[0], ...extra });
    if (local?.latitude != null && local.longitude != null && local.name) return respond(local);
    try {
      const place = await google.getByPlaceId(request.params.placeId);
      if (!place) {
        if (local) return respond(local);
        return { data: null };
      }
      return respond({ ...place, mosqueId: local?.mosqueId ?? null,
        timingAvailable: local?.timingAvailable ?? false, prayerSchedule: local?.prayerSchedule ?? null });
    } catch (error) {
      request.log.error({ err: error }, 'Google mosque lookup failed');
      if (local) return respond(local, { googleUnavailable: true });
      const unconfigured = error instanceof GooglePlacesConfigurationError;
      return reply.code(unconfigured ? 503 : 502).send({
        error: unconfigured ? 'Google Places is not configured' : 'Mosque details are temporarily unavailable',
      });
    }
  });

  app.get('/v1/mosques/nearby', {
    schema: {
      querystring: {
        type: 'object',
        required: ['lat', 'lng'],
        additionalProperties: false,
        properties: {
          lat: { type: 'number', minimum: -90, maximum: 90 },
          lng: { type: 'number', minimum: -180, maximum: 180 },
          radiusKm: { type: 'number', minimum: 0.1, maximum: 20 },
          discover: { type: 'boolean' },
        },
      },
    },
  }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const query = { ...request.query, radiusKm: request.query.radiusKm ?? 3 };
    const local = await repository.findNearby(query);
    if (local.length && !query.discover) return { data: formatMosques(local), discoverySource: 'database' };

    let discovered;
    try {
      discovered = await google.findNearby(query);
    } catch (error) {
      request.log.error({ err: error }, 'Google Places search failed');
      if (local.length) return { data: formatMosques(local), discoverySource: 'database', googleUnavailable: true };
      const unconfigured = error instanceof GooglePlacesConfigurationError;
      return reply.code(unconfigured ? 503 : 502).send({
        error: unconfigured ? 'Google Places is not configured' : 'Nearby discovery is temporarily unavailable',
      });
    }

    const links = await repository.findByPlaceIds(discovered.map(mosque => mosque.placeId));
    const byPlaceId = new Map(discovered.map(mosque => {
      const link = links.get(mosque.placeId);
      return [mosque.placeId, link ? {
        ...mosque,
        mosqueId: link.mosqueId,
        timingAvailable: link.timingAvailable,
        prayerSchedule: link.prayerSchedule ?? null,
      } : { ...mosque, prayerSchedule: null }];
    }));
    for (const mosque of local) {
      const photos = byPlaceId.get(mosque.placeId)?.photos ?? [];
      byPlaceId.set(mosque.placeId, { ...mosque, photos });
    }
    const data = [...byPlaceId.values()]
      .sort((a, b) => a.distanceKm - b.distanceKm || a.placeId.localeCompare(b.placeId))
      .slice(0, 20);
    return { data: formatMosques(data), discoverySource: local.length ? 'mixed' : 'google' };
  });

  return app;
}
