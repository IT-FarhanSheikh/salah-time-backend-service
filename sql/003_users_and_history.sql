USE salah_time;

CREATE TABLE IF NOT EXISTS users (
  id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  username VARCHAR(100) NOT NULL,
  phone_number VARCHAR(16) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uq_users_phone_number (phone_number)
);

-- One immutable snapshot per attributed timing save, including same-date replacements.
-- details contains { mosque, prayerSchedule }; no profile phone numbers are copied.
CREATE TABLE IF NOT EXISTS user_timing_history (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  user_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  mosque_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  details JSON NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  KEY idx_history_user_id (user_id, id),
  KEY idx_history_mosque_id (mosque_id),
  CONSTRAINT fk_history_user FOREIGN KEY (user_id) REFERENCES users(id),
  CONSTRAINT fk_history_mosque FOREIGN KEY (mosque_id) REFERENCES mosques(id)
);
