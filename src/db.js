import mysql from 'mysql2/promise';
import { randomUUID } from 'node:crypto';
import { isScheduleActive, ScheduleError } from './prayer-schedules.js';

export function createPool() {
  return mysql.createPool({
    host: process.env.MYSQL_HOST ?? '127.0.0.1',
    port: Number(process.env.MYSQL_PORT ?? 3306),
    user: process.env.MYSQL_USER ?? 'salah_time',
    password: process.env.MYSQL_PASSWORD ?? '',
    database: process.env.MYSQL_DATABASE ?? 'salah_time',
    waitForConnections: true,
    connectionLimit: 10,
    decimalNumbers: true,
    supportBigNumbers: true, bigNumberStrings: true, timezone: 'Z',
  });
}

export function createMosqueRepository(pool) {
  async function attachSchedules(mosques) {
    if (!mosques.length) return mosques;
    const placeholders = mosques.map(() => '?').join(',');
    const [rows] = await pool.execute(
      `SELECT mosque_id, schedule FROM mosque_prayer_schedules
       WHERE mosque_id IN (${placeholders})
         AND effective_from <= DATE_ADD(UTC_DATE(), INTERVAL 1 DAY)
         AND (effective_until IS NULL OR effective_until >= DATE_SUB(UTC_DATE(), INTERVAL 1 DAY))
       ORDER BY effective_from DESC`, mosques.map(mosque => mosque.mosqueId),
    );
    const schedules = new Map();
    for (const row of rows) {
      const schedule = typeof row.schedule === 'string' ? JSON.parse(row.schedule) : row.schedule;
      if (!schedules.has(row.mosque_id) && isScheduleActive(schedule)) schedules.set(row.mosque_id, schedule);
    }
    return mosques.map(mosque => {
      const schedule = schedules.get(mosque.mosqueId);
      return { ...mosque, timingAvailable: Boolean(schedule), prayerSchedule: schedule ? {
        ...schedule, mosqueId: mosque.mosqueId, placeId: mosque.placeId?.startsWith('community:') ? null : (mosque.placeId ?? null),
      } : null };
    });
  }

  return {
    async savePrayerSchedule(input) {
      const connection = await pool.getConnection();
      try {
        await connection.beginTransaction();
        if (input.userId) {
          const [users] = await connection.execute('SELECT id FROM users WHERE id = ? FOR SHARE', [input.userId]);
          if (!users.length) throw new ScheduleError('User not found; create the user before saving timings', 400);
        }
        const [matches] = await connection.execute(
          'SELECT id, google_place_id, address, latitude, longitude FROM mosques WHERE id = ? OR google_place_id = ? FOR UPDATE',
          [input.mosqueId ?? null, input.placeId ?? null],
        );
        if (matches.length > 1) throw new ScheduleError('mosqueId and placeId identify different mosques', 409);
        let mosque = matches[0];
        if (mosque) {
          if ((input.mosqueId && input.mosqueId !== mosque.id) ||
              (input.placeId && mosque.google_place_id && input.placeId !== mosque.google_place_id)) {
            throw new ScheduleError('mosqueId and placeId do not match', 409);
          }
          if (input.placeId && !mosque.google_place_id) {
            await connection.execute('UPDATE mosques SET google_place_id = ? WHERE id = ?', [input.placeId, mosque.id]);
            mosque.google_place_id = input.placeId;
          }
        } else {
          if (!input.placeId) throw new ScheduleError('Mosque not found; provide a Google placeId to create a timing record', 404);
          mosque = { id: input.mosqueId ?? randomUUID(), google_place_id: input.placeId };
          await connection.execute('INSERT INTO mosques (id, google_place_id) VALUES (?, ?)', [mosque.id, mosque.google_place_id]);
        }
        const { mosqueId, placeId, userId, ...schedule } = input;
        schedule.jummaTimes = [...schedule.jummaTimes].sort((a, b) => a.sequence - b.sequence);
        await connection.execute(
          `INSERT INTO mosque_prayer_schedules (mosque_id, effective_from, effective_until, schedule)
           VALUES (?, ?, ?, ?) ON DUPLICATE KEY UPDATE effective_until = ?, schedule = ?`,
          [mosque.id, schedule.effectiveFrom, schedule.effectiveUntil, JSON.stringify(schedule), schedule.effectiveUntil, JSON.stringify(schedule)],
        );
        if (userId) {
          const details = {
            mosque: { mosqueId: mosque.id, placeId: mosque.google_place_id ?? null, name: schedule.mosqueName,
              address: mosque.address ?? null, latitude: mosque.latitude == null ? null : Number(mosque.latitude),
              longitude: mosque.longitude == null ? null : Number(mosque.longitude) },
            prayerSchedule: { mosqueId: mosque.id, placeId: mosque.google_place_id ?? null, ...schedule },
          };
          await connection.execute(
            'INSERT INTO user_timing_history (user_id, mosque_id, details, created_at) VALUES (?, ?, ?, UTC_TIMESTAMP(3))',
            [userId, mosque.id, JSON.stringify(details)],
          );
        }
        await connection.commit();
        return { mosqueId: mosque.id, placeId: mosque.google_place_id, ...schedule };
      } catch (error) {
        await connection.rollback();
        if (['ER_DUP_ENTRY', 'ER_LOCK_DEADLOCK', 'ER_LOCK_WAIT_TIMEOUT'].includes(error.code)) {
          throw new ScheduleError('Concurrent mosque update; please retry with its existing mosqueId', 409);
        }
        throw error;
      } finally {
        connection.release();
      }
    },
    async findNearby({ lat, lng, radiusKm }) {
      const latDelta = radiusKm / 111.32;
      const lonDelta = radiusKm / (111.32 * Math.max(Math.abs(Math.cos(lat * Math.PI / 180)), 0.000001));
      const minLon = lng - lonDelta;
      const maxLon = lng + lonDelta;
      let lonFilter = '';
      let lonParams = [];

      if (lonDelta < 180) {
        if (minLon < -180) {
          lonFilter = 'AND (longitude >= ? OR longitude <= ?)';
          lonParams = [minLon + 360, maxLon];
        } else if (maxLon > 180) {
          lonFilter = 'AND (longitude >= ? OR longitude <= ?)';
          lonParams = [minLon, maxLon - 360];
        } else {
          lonFilter = 'AND longitude BETWEEN ? AND ?';
          lonParams = [minLon, maxLon];
        }
      }

      const [rows] = await pool.execute(
        `SELECT * FROM (
          SELECT id, google_place_id, name, address, latitude, longitude,
            ST_Distance_Sphere(POINT(longitude, latitude), POINT(?, ?)) / 1000 AS distance_km
          FROM mosques
          WHERE latitude BETWEEN ? AND ? ${lonFilter}
        ) AS candidates
        WHERE distance_km <= ?
        ORDER BY distance_km, id
        LIMIT 20`,
        [lng, lat, Math.max(-90, lat - latDelta), Math.min(90, lat + latDelta), ...lonParams, radiusKm],
      );

      return attachSchedules(rows.map(row => ({
        mosqueId: row.id,
        placeId: row.google_place_id ?? `community:${row.id}`,
        name: row.name,
        address: row.address,
        latitude: Number(row.latitude),
        longitude: Number(row.longitude),
        distanceKm: Number(row.distance_km),
        source: 'community',
        photos: [],
      })));
    },
    async findByPlaceId(placeId) {
      const [rows] = await pool.execute(
        'SELECT id, google_place_id, name, address, latitude, longitude FROM mosques WHERE google_place_id = ? LIMIT 1',
        [placeId],
      );
      if (!rows.length) return null;
      const row = rows[0];
      const [mosque] = await attachSchedules([{
        mosqueId: row.id, placeId: row.google_place_id, name: row.name, address: row.address,
        latitude: row.latitude == null ? null : Number(row.latitude),
        longitude: row.longitude == null ? null : Number(row.longitude), source: 'community', photos: [],
      }]);
      return { ...mosque, name: mosque.name ?? mosque.prayerSchedule?.mosqueName ?? null };
    },
    async findByPlaceIds(placeIds) {
      if (placeIds.length === 0) return new Map();
      const placeholders = placeIds.map(() => '?').join(',');
      const [rows] = await pool.execute(
        `SELECT id, google_place_id FROM mosques WHERE google_place_id IN (${placeholders})`,
        placeIds,
      );
      const mosques = await attachSchedules(rows.map(row => ({ mosqueId: row.id, placeId: row.google_place_id })));
      return new Map(mosques.map(mosque => [mosque.placeId, mosque]));
    },
  };
}
