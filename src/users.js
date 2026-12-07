import { randomUUID } from 'node:crypto';
import { formatSchedule } from './prayer-schedules.js';

const userIdSchema = { type: 'string', pattern: '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' };
const userParams = { type: 'object', required: ['userId'], properties: { userId: userIdSchema } };

export class UserError extends Error {
  constructor(message, statusCode) { super(message); this.statusCode = statusCode; }
}

export function createUserRepository(pool) {
  return {
    async createUser({ username, phoneNumber }) {
      const userId = randomUUID();
      const createdAt = new Date();
      try {
        await pool.execute('INSERT INTO users (id, username, phone_number, created_at) VALUES (?, ?, ?, ?)',
          [userId, username, phoneNumber, createdAt]);
      } catch (error) {
        if (error.code === 'ER_DUP_ENTRY') throw new UserError('Phone number is already registered', 409);
        throw error;
      }
      return { userId, username, phoneNumber, createdAt: createdAt.toISOString() };
    },
    async findUserById(userId) {
      const [rows] = await pool.execute('SELECT id, username, phone_number, created_at FROM users WHERE id = ?', [userId]);
      const user = rows[0];
      return user ? { userId: user.id, username: user.username, phoneNumber: user.phone_number,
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
      type: 'object', additionalProperties: false, required: ['username', 'phoneNumber'],
      properties: {
        username: { type: 'string', minLength: 1, maxLength: 100, pattern: '\\S' },
        phoneNumber: { type: 'string', minLength: 8, maxLength: 40, pattern: '^\\+[0-9 ()-]+$' },
      },
    } },
  }, handle(async (request, reply) => {
    const username = request.body.username.trim();
    const phoneNumber = request.body.phoneNumber.replace(/[ ()-]/g, '');
    if (/[\u0000-\u001f\u007f]/.test(username)) throw new UserError('Username must not contain control characters', 400);
    if (!/^\+[1-9]\d{7,14}$/.test(phoneNumber)) throw new UserError('Use an international phone number with country code, for example +919876543210', 400);
    const user = await repository.createUser({ username, phoneNumber });
    return reply.header('Location', `/v1/users/${user.userId}`).code(201).send({ data: user });
  }));
  app.get('/v1/users/:userId', { schema: { params: userParams } }, handle(async request => ({
    data: await repository.findUserById(request.params.userId),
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
