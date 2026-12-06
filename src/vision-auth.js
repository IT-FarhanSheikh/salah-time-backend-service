import { JWT } from 'google-auth-library';
import { readFileSync } from 'node:fs';

export class VisionAuthError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

export function createVisionAuth({
  keyFile = process.env.GOOGLE_APPLICATION_CREDENTIALS,
  apiKey = process.env.GOOGLE_VISION_API_KEY,
  googleAuth,
  scopes = ['https://www.googleapis.com/auth/cloud-vision'],
  endpoint = 'https://vision.googleapis.com/v1/images:annotate',
} = {}) {
  let auth = googleAuth;
  return async () => {
    if (keyFile) {
      try {
        if (!auth) {
          const credentials = JSON.parse(readFileSync(keyFile, 'utf8'));
          if (credentials.type !== 'service_account' || typeof credentials.client_email !== 'string' || typeof credentials.private_key !== 'string') {
            throw new VisionAuthError('OCR_NOT_CONFIGURED');
          }
          auth = new JWT({
            email: credentials.client_email, key: credentials.private_key, keyId: credentials.private_key_id,
            scopes,
            transporterOptions: { timeout: 5000, retry: false },
          });
        }
        // JWT caches access tokens and refreshes them before expiry.
        return Object.fromEntries((await auth.getRequestHeaders(endpoint)).entries());
      } catch (error) {
        throw new VisionAuthError(['ENOENT', 'EACCES', 'OCR_NOT_CONFIGURED'].includes(error.code) ? 'OCR_NOT_CONFIGURED' : 'OCR_ACCESS_DENIED');
      }
    }
    if (apiKey?.trim()) return { 'X-Goog-Api-Key': apiKey.trim() };
    throw new VisionAuthError('OCR_NOT_CONFIGURED');
  };
}
