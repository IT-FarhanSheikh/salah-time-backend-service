USE salah_time;

-- Preserve existing profiles/history. Old profiles have no device ID until linked separately.
-- Guard for the deployment helper, which replays migrations.
SET @device_id_exists = (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users' AND COLUMN_NAME = 'device_id'
);
SET @device_id_ddl = IF(@device_id_exists = 0,
  'ALTER TABLE users ADD COLUMN device_id VARCHAR(128) CHARACTER SET ascii COLLATE ascii_bin NULL, ADD UNIQUE KEY uq_users_device_id (device_id)',
  'SELECT 1');
PREPARE device_id_migration FROM @device_id_ddl;
EXECUTE device_id_migration;
DEALLOCATE PREPARE device_id_migration;
