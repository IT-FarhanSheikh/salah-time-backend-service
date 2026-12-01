// Run on the VM: sudo node --env-file=/etc/nodeapp.env ops/check-vision.js IMAGE_ID
import { createVisionAuth } from '../src/vision-auth.js';
const key = process.env.GOOGLE_VISION_API_KEY;
const keyFile = process.env.GOOGLE_APPLICATION_CREDENTIALS;
const region = process.env.AWS_REGION;
const bucket = process.env.S3_BUCKET;
const imageId = process.argv[2];
console.log({
  provider: process.env.OCR_PROVIDER ?? 'google-vision',
  visionKeyConfigured: Boolean(key?.trim()),
  serviceAccountConfigured: Boolean(keyFile),
  storageConfigured: Boolean(region && bucket),
});
if ((!key?.trim() && !keyFile) || !region || !bucket) {
  console.error('Set GOOGLE_APPLICATION_CREDENTIALS or GOOGLE_VISION_API_KEY, plus AWS_REGION and S3_BUCKET in /etc/nodeapp.env.');
  process.exit(1);
}
if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(imageId ?? '')) {
  console.error('Pass the imageId returned by the image upload API.');
  process.exit(1);
}
try {
  const response = await fetch('https://vision.googleapis.com/v1/images:annotate', {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15000),
    headers: { 'Content-Type': 'application/json', ...await createVisionAuth()() },
    body: JSON.stringify({ requests: [{
      image: { source: { imageUri: `https://${bucket}.s3.${region}.amazonaws.com/clock-images/${imageId}` } },
      features: [{ type: 'DOCUMENT_TEXT_DETECTION' }],
      imageContext: { languageHints: ['en', 'ur', 'ar', 'hi'] },
    }] }),
  });
  const body = await response.json();
  const result = body.responses?.[0];
  const error = body.error ?? result?.error;
  console.log({
    httpStatus: response.status,
    providerCode: error?.code,
    reason: error?.details?.map(detail => detail.reason).filter(Boolean),
    message: typeof error?.message === 'string' ? (key ? error.message.replaceAll(key, '[redacted]') : error.message) : undefined,
    detectedPages: result?.fullTextAnnotation?.pages?.length ?? 0,
  });
  if (!response.ok || error || !result) process.exitCode = 1;
} catch (error) {
  console.error({ errorName: error.name });
  process.exitCode = 1;
}
