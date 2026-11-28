import { randomUUID } from 'node:crypto';
import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3';

export class ImageStorageConfigurationError extends Error {}

export function createImageStore({
  bucket = process.env.S3_BUCKET,
  region = process.env.AWS_REGION,
  s3 = new S3Client({ region }),
} = {}) {

  function keyFor(imageId) {
    return `clock-images/${imageId}`;
  }

  function requireConfig() {
    if (!bucket || !region) throw new ImageStorageConfigurationError('S3_BUCKET and AWS_REGION are required');
  }

  function getUrl(imageId) {
    requireConfig();
    return `https://${bucket}.s3.${region}.amazonaws.com/${keyFor(imageId)}`;
  }

  return {
    async upload(buffer, contentType) {
      requireConfig();
      const imageId = randomUUID();
      await s3.send(new PutObjectCommand({
        Bucket: bucket,
        Key: keyFor(imageId),
        Body: buffer,
        ContentType: contentType,
      }));
      return { imageId, url: await getUrl(imageId) };
    },
    getUrl,
  };
}

