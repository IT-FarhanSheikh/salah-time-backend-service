import { randomUUID } from 'node:crypto';
import { formatSchedule } from './prayer-schedules.js';

const userIdSchema = { type: 'string', pattern: '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' };
const deviceIdSchema = { type: 'string', minLength: 1, maxLength: 128, pattern: '^[A-Za-z0-9._:-]+$' };
const userParams = { type: 'object', required: ['userId'], properties: { userId: userIdSchema } };

export class UserError extends Error {
  constructor(message, statusCode) { super(message); this.statusCode = statusCode; }
}

export function createUserRepository(pool) {
  return {
    async createUser({ username, phoneNumber, deviceId }) {
      const userId = randomUUID();
      const createdAt = new Date();
      try {
        await pool.execute('INSERT INTO users (id, username, phone_number, device_id, created_at) VALUES (?, ?, ?, ?, ?)',
          [userId, username, phoneNumber, deviceId, createdAt]);
      } catch (error) {
        if (error.code === 'ER_DUP_ENTRY') throw new UserError('Device ID or phone number is already registered', 409);
        throw error;
      }
      return { userId, username, phoneNumber, deviceId, createdAt: createdAt.toISOString() };
    },
    async findUserByDeviceId(deviceId) {
      const [rows] = await pool.execute('SELECT id, username, phone_number, device_id, created_at FROM users WHERE device_id = ?', [deviceId]);
      const user = rows[0];
      return user ? { userId: user.id, username: user.username, phoneNumber: user.phone_number, deviceId: user.device_id,
        createdAt: user.created_at.toISOString() } : null;
    },
    async findUserHistory(userId, { limit = 20, cursor } = {}) {
      const pageSize = Math.min(100, Math.max(1, Math.trunc(Number(limit)) || 20));
      const [rows] = await pool.execute(
        `SELECT id, details, created_at FROM user_timing_history
         WHERE user_id = ? ${cursor ? 'AND id < ?' : ''}
         ORDER BY id DESC LIMIT ${pageSize + 1}`,
        cursor ? [userId, cursor] : [userId],
      );
      const page = rows.slice(0, pageSize);
      return {
        data: page.map(row => {
          const details = typeof row.details === 'string' ? JSON.parse(row.details) : row.details;
          return { historyId: String(row.id), updatedAt: row.created_at.toISOString(),
            mosque: details.mosque, prayerSchedule: formatSchedule(details.prayerSchedule) };
        }),
        nextCursor: rows.length > pageSize ? String(page.at(-1).id) : null,
      };
    },
  };
}

export function registerUserRoutes(app, repository) {
  const handle = action => async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    try { return await action(request, reply); }
    catch (error) {
      if (error instanceof UserError) return reply.code(error.statusCode).send({ error: error.message });
      request.log.error({ errorName: error.name, errorCode: error.code }, 'User request failed');
      return reply.code(503).send({ error: 'Could not process user request; please retry' });
    }
  };
  app.post('/v1/users', {
    schema: { body: {
      type: 'object', additionalProperties: false, required: ['username', 'phoneNumber', 'deviceId'],
      properties: {
        deviceId: deviceIdSchema,
        username: { type: 'string', minLength: 1, maxLength: 100, pattern: '\\S' },
        phoneNumber: { type: 'string', minLength: 8, maxLength: 40, pattern: '^\\+[0-9 ()-]+$' },
      },
    } },
  }, handle(async (request, reply) => {
    const username = request.body.username.trim();
    const phoneNumber = request.body.phoneNumber.replace(/[ ()-]/g, '');
    if (/[\u0000-\u001f\u007f]/.test(username)) throw new UserError('Username must not contain control characters', 400);
    if (!/^\+[1-9]\d{7,14}$/.test(phoneNumber)) throw new UserError('Use an international phone number with country code, for example +919876543210', 400);
    const user = await repository.createUser({ username, phoneNumber, deviceId: request.body.deviceId });
    return reply.header('Location', `/v1/users/${encodeURIComponent(user.deviceId)}`).code(201).send({ data: user });
  }));
  app.get('/v1/users/:deviceId', { schema: { params: { type: 'object', required: ['deviceId'], properties: { deviceId: deviceIdSchema } } } }, handle(async request => ({
    data: await repository.findUserByDeviceId(request.params.deviceId),
  })));
  app.get('/v1/users/:userId/history', {
    schema: {
      params: userParams,
      querystring: { type: 'object', additionalProperties: false, properties: {
        limit: { type: 'integer', minimum: 1, maximum: 100, default: 20 },
        cursor: { type: 'string', pattern: '^[1-9][0-9]{0,19}$' },
      } },
    },
  }, handle(request => repository.findUserHistory(request.params.userId, request.query)));
}
