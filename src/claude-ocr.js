import { PrayerOcrError } from './prayer-ocr.js';
import { PRAYER_NAMES, PRAYER_EXTRACTION_PROMPT, parsePrayerReadings } from './prayer-extraction.js';

const RESPONSE_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['readings', 'warnings'],
  properties: {
    readings: { type: 'array', items: {
      type: 'object', additionalProperties: false,
      required: ['namazName', 'time', 'timingType', 'periodInferred', 'sequence', 'evidence'],
      properties: {
        namazName: { type: 'string', enum: PRAYER_NAMES }, time: { type: 'string' },
        timingType: { type: 'string', enum: ['azaan', 'jamaat', 'unknown'] },
        periodInferred: { type: 'boolean' }, sequence: { type: 'integer' }, evidence: { type: 'string' },
      },
    } },
    warnings: { type: 'array', items: { type: 'string' } },
  },
};

export function createClaudeOcr({
  apiKey = process.env.ANTHROPIC_API_KEY,
  model = process.env.CLAUDE_MODEL ?? 'claude-haiku-5-5',
  fetchImpl = fetch,
} = {}) {
  return {
    async extract({ buffer, contentType }) {
      if (!['image/jpeg', 'image/png', 'image/webp'].includes(contentType)) {
        return { provider: 'claude', status: 'unsupported_format', requiresReview: true, draft: null,
          warnings: ['Use JPEG, PNG or WebP for Claude extraction; the original image was uploaded.'] };
      }
      if (!apiKey?.trim() || !/^claude-haiku-[a-z0-9-]+$/.test(model)) throw new PrayerOcrError('OCR_NOT_CONFIGURED');
      const image = buffer.toString('base64');
      // Claude limits each base64-encoded image to 10 MiB; retain the uploaded S3 object on failure.
      if (image.length > 10 * 1024 * 1024) throw new PrayerOcrError('OCR_IMAGE_TOO_LARGE');
      let response;
      try {
        response = await fetchImpl('https://api.anthropic.com/v1/messages', {
          method: 'POST', redirect: 'error', signal: AbortSignal.timeout(20000),
          headers: { 'Content-Type': 'application/json', 'anthropic-version': '2026-10-21', Authorization: `Bearer ${apiKey.trim()}` },
          body: JSON.stringify({
            model, max_tokens: 4096,
            messages: [{ role: 'user', content: [
              { type: 'image', source: { type: 'base64', media_type: contentType, data: image } },
              { type: 'text', text: PRAYER_EXTRACTION_PROMPT },
            ] }],
            output_config: { effort: 'low', format: { type: 'json_schema', schema: RESPONSE_SCHEMA } },
          }),
        });
      } catch (error) {
        throw new PrayerOcrError(['TimeoutError', 'AbortError'].includes(error.name) ? 'OCR_TIMEOUT' : 'OCR_UPSTREAM_ERROR');
      }
      if (!response.ok) {
        const code = [401, 403].includes(response.status) ? 'OCR_ACCESS_DENIED'
          : response.status === 404 ? 'OCR_MODEL_UNAVAILABLE' : response.status === 429 ? 'OCR_RATE_LIMITED'
          : response.status === 413 ? 'OCR_IMAGE_TOO_LARGE' : 'OCR_UPSTREAM_ERROR';
        throw new PrayerOcrError(code, { httpStatus: response.status });
      }
      let body, extracted;
      try {
        body = await response.json();
        if (body.type !== 'message' || body.stop_reason !== 'end_turn' || !Array.isArray(body.content)) throw new Error();
        extracted = JSON.parse(body.content.filter(part => part.type === 'text').map(part => part.text).join(''));
      } catch { throw new PrayerOcrError('OCR_INVALID_RESPONSE'); }
      const result = parsePrayerReadings(extracted, 'claude');
      const inputTokens = body.usage?.input_tokens ?? 0;
      const outputTokens = body.usage?.output_tokens ?? 0;
      const cacheReadTokens = body.usage?.cache_read_input_tokens ?? 0;
      const cacheWriteTokens = body.usage?.cache_creation_input_tokens ?? 0;
      return { ...result, model, usage: {
        inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens,
        reasoningTokens: body.usage?.output_tokens_details?.thinking_tokens ?? 0,
        totalTokens: inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens,
      } };
    },
  };
}
