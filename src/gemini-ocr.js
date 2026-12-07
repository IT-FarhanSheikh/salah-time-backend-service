import { readFileSync } from 'node:fs';
import { createVisionAuth } from './vision-auth.js';
import { PrayerOcrError } from './prayer-ocr.js';
import { PRAYER_NAMES, PRAYER_EXTRACTION_PROMPT, parsePrayerReadings } from './prayer-extraction.js';

const RESPONSE_SCHEMA = {
  type: 'OBJECT', required: ['readings', 'warnings'],
  properties: {
    readings: { type: 'ARRAY', items: {
      type: 'OBJECT', required: ['namazName', 'time', 'timingType', 'periodInferred', 'sequence', 'evidence'],
      properties: {
        namazName: { type: 'STRING', enum: PRAYER_NAMES }, time: { type: 'STRING' },
        timingType: { type: 'STRING', enum: ['azaan', 'jamaat', 'unknown'] }, periodInferred: { type: 'BOOLEAN' },
        sequence: { type: 'INTEGER' }, evidence: { type: 'STRING' },
      },
    } },
    warnings: { type: 'ARRAY', items: { type: 'STRING' } },
  },
};

export function createGeminiOcr({
  projectId = process.env.GOOGLE_CLOUD_PROJECT,
  keyFile = process.env.GOOGLE_APPLICATION_CREDENTIALS,
  model = process.env.GEMINI_MODEL ?? 'gemini-3.8-flash',
  authHeaders,
  fetchImpl = fetch,
} = {}) {
  let getHeaders = authHeaders;
  return {
    async extract({ buffer, contentType }) {
      if (!['image/jpeg', 'image/png', 'image/webp'].includes(contentType)) {
        return { provider: 'gemini', status: 'unsupported_format', requiresReview: true, draft: null,
          warnings: ['Use JPEG, PNG or WebP for Gemini extraction; the original image was uploaded.'] };
      }
      if (!projectId) {
        try { projectId = JSON.parse(readFileSync(keyFile, 'utf8')).project_id; }
        catch { throw new PrayerOcrError('OCR_NOT_CONFIGURED'); }
      }
      if (!/^[a-z][a-z0-9-]{4,61}[a-z0-9]$/.test(projectId ?? '') || !/^gemini-[a-z0-9.-]+$/.test(model) || (!keyFile && !authHeaders)) {
        throw new PrayerOcrError('OCR_NOT_CONFIGURED');
      }
      const endpoint = `https://aiplatform.googleapis.com/v1/projects/${projectId}/locations/global/publishers/google/models/${model}:generateContent`;
      getHeaders ??= createVisionAuth({ keyFile, apiKey: '', endpoint, scopes: ['https://www.googleapis.com/auth/cloud-platform'] });
      let headers;
      try { headers = await getHeaders(); }
      catch (error) { throw new PrayerOcrError(error.code === 'OCR_NOT_CONFIGURED' ? error.code : 'OCR_ACCESS_DENIED'); }
      let response;
      try {
        response = await fetchImpl(endpoint, {
          method: 'POST', redirect: 'error', signal: AbortSignal.timeout(20000),
          headers: { 'Content-Type': 'application/json', ...headers },
          body: JSON.stringify({
            contents: [{ role: 'user', parts: [{ text: PRAYER_EXTRACTION_PROMPT }, { inlineData: { mimeType: contentType, data: buffer.toString('base64') } }] }],
            generationConfig: { temperature: 0, maxOutputTokens: 4096, thinkingConfig: { thinkingLevel: 'LOW' },
              responseMimeType: 'application/json', responseSchema: RESPONSE_SCHEMA },
          }),
        });
      } catch (error) {
        throw new PrayerOcrError(['TimeoutError', 'AbortError'].includes(error.name) ? 'OCR_TIMEOUT' : 'OCR_UPSTREAM_ERROR');
      }
      if (!response.ok) {
        const code = [401, 403].includes(response.status) ? 'OCR_ACCESS_DENIED'
          : response.status === 404 ? 'OCR_MODEL_UNAVAILABLE' : response.status === 429 ? 'OCR_RATE_LIMITED' : 'OCR_UPSTREAM_ERROR';
        throw new PrayerOcrError(code, { httpStatus: response.status });
      }
      let body, extracted;
      try {
        body = await response.json();
        if (body.candidates?.length !== 1 || body.candidates[0].finishReason !== 'STOP') throw new Error();
        extracted = JSON.parse(body.candidates[0].content.parts.filter(part => !part.thought).map(part => part.text ?? '').join(''));
      } catch { throw new PrayerOcrError('OCR_INVALID_RESPONSE'); }
      const result = parsePrayerReadings(extracted, 'gemini');
      return { ...result, model, usage: {
        inputTokens: body.usageMetadata?.promptTokenCount ?? 0,
        outputTokens: body.usageMetadata?.candidatesTokenCount ?? 0,
        reasoningTokens: body.usageMetadata?.thoughtsTokenCount ?? 0,
        totalTokens: body.usageMetadata?.totalTokenCount ?? 0,
      } };
    },
  };
}
