import { buildApp } from './app.js';
import { createMosqueRepository, createPool } from './db.js';
import { createGooglePlaces } from './google.js';
import { createImageStore } from './images.js';
import { createPrayerOcr } from './prayer-ocr.js';
import { createGeminiOcr } from './gemini-ocr.js';
import { createUserRepository } from './users.js';
import { createClaudeOcr } from './claude-ocr.js';

const pool = createPool();
const app = buildApp(createMosqueRepository(pool), createGooglePlaces(process.env.GOOGLE_PLACES_API_KEY), createImageStore(), {
  userRepository: createUserRepository(pool), prayerOcr: createPrayerOcr(), geminiOcr: createGeminiOcr(), claudeOcr: createClaudeOcr(),
});
app.addHook('onClose', async () => pool.end());

try {
  await pool.query('SELECT 1');
  await app.listen({ host: process.env.HOST ?? '0.0.0.0', port: Number(process.env.PORT ?? 3000) });
} catch (error) {
  app.log.error(error);
  await app.close();
  process.exitCode = 1;
}

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, async () => {
    try {
      await app.close();
    } catch (error) {
      app.log.error(error);
      process.exitCode = 1;
    }
  });
}
