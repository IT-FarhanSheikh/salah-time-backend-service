CREATE DATABASE IF NOT EXISTS salah_time
  CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci;

USE salah_time;

-- Names, addresses, and coordinates here must come from users or another
-- source that permits permanent storage. Google Places results are not copied here.
CREATE TABLE IF NOT EXISTS mosques (
  id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  google_place_id VARCHAR(255) CHARACTER SET ascii COLLATE ascii_bin NULL,
  name VARCHAR(255) NULL,
  address VARCHAR(500) NULL,
  latitude DECIMAL(9,6) NULL,
  longitude DECIMAL(9,6) NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_mosques_google_place_id (google_place_id),
  KEY idx_mosques_location (latitude, longitude),
  CONSTRAINT chk_mosques_latitude CHECK (latitude BETWEEN -90 AND 90),
  CONSTRAINT chk_mosques_longitude CHECK (longitude BETWEEN -180 AND 180),
  CONSTRAINT chk_mosques_identity CHECK (
    (name IS NOT NULL AND latitude IS NOT NULL AND longitude IS NOT NULL)
    OR (google_place_id IS NOT NULL AND name IS NULL AND latitude IS NULL AND longitude IS NULL AND address IS NULL)
  )
);

-- The upload workflow can insert reviewed OCR values here in a later step.
-- A missing row means timings are unavailable; the nearby API never invents them.
CREATE TABLE IF NOT EXISTS prayer_timings (
  mosque_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  prayer ENUM('Fajr','Dhuhr','Asr','Maghrib','Isha','Jummah') NOT NULL,
  azaan_time TIME NULL,
  jamaat_time TIME NULL,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (mosque_id, prayer),
  CONSTRAINT fk_prayer_timings_mosque FOREIGN KEY (mosque_id)
    REFERENCES mosques(id) ON DELETE CASCADE,
  CONSTRAINT chk_prayer_timings_has_time CHECK (azaan_time IS NOT NULL OR jamaat_time IS NOT NULL)
);
