USE salah_time;

-- Each document contains a complete user-submitted schedule, including timezone,
-- OCR provenance, optional image URL, and multiple Friday congregations.
CREATE TABLE IF NOT EXISTS mosque_prayer_schedules (
  mosque_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  effective_from DATE NOT NULL,
  effective_until DATE NULL,
  schedule JSON NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (mosque_id, effective_from),
  CONSTRAINT fk_schedules_mosque FOREIGN KEY (mosque_id)
    REFERENCES mosques(id) ON DELETE CASCADE,
  CONSTRAINT chk_schedules_dates CHECK (effective_until IS NULL OR effective_until >= effective_from)
);
