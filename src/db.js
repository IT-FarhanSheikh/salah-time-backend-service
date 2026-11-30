import mysql from 'mysql2/promise';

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
  });
}

export function createMosqueRepository(pool) {
  return {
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
            ST_Distance_Sphere(POINT(longitude, latitude), POINT(?, ?)) / 1000 AS distance_km,
            EXISTS(SELECT 1 FROM prayer_timings WHERE mosque_id = mosques.id) AS timing_available
          FROM mosques
          WHERE latitude BETWEEN ? AND ? ${lonFilter}
        ) AS candidates
        WHERE distance_km <= ?
        ORDER BY distance_km, id
        LIMIT 20`,
        [lng, lat, Math.max(-90, lat - latDelta), Math.min(90, lat + latDelta), ...lonParams, radiusKm],
      );

      return rows.map(row => ({
        mosqueId: row.id,
        placeId: row.google_place_id ?? `community:${row.id}`,
        name: row.name,
        address: row.address,
        latitude: Number(row.latitude),
        longitude: Number(row.longitude),
        distanceKm: Number(row.distance_km),
        timingAvailable: Boolean(row.timing_available),
        source: 'community',
        photos: [],
      }));
    },
    async findByPlaceIds(placeIds) {
      if (placeIds.length === 0) return new Map();
      const placeholders = placeIds.map(() => '?').join(',');
      const [rows] = await pool.execute(
        `SELECT id, google_place_id,
          EXISTS(SELECT 1 FROM prayer_timings WHERE mosque_id = mosques.id) AS timing_available
         FROM mosques WHERE google_place_id IN (${placeholders})`,
        placeIds,
      );
      return new Map(rows.map(row => [row.google_place_id, {
        mosqueId: row.id,
        timingAvailable: Boolean(row.timing_available),
      }]));
    },
  };
}
