SET @has_version_number = (
  SELECT COUNT(*) FROM information_schema.columns
  WHERE table_schema=DATABASE()
    AND table_name='attendance_workbook_versions'
    AND column_name='version_number'
);
SET @version_column_sql = IF(
  @has_version_number=0,
  'ALTER TABLE attendance_workbook_versions ADD COLUMN version_number INT UNSIGNED NULL AFTER workbook_id',
  'SELECT 1'
);
PREPARE attendance_workbook_version_column_stmt FROM @version_column_sql;
EXECUTE attendance_workbook_version_column_stmt;
DEALLOCATE PREPARE attendance_workbook_version_column_stmt;

SET @current_workbook = '';
SET @workbook_version = 0;
UPDATE attendance_workbook_versions
SET version_number = IF(
  BINARY @current_workbook=BINARY workbook_id,
  @workbook_version:=@workbook_version+1,
  IF(@current_workbook:=workbook_id, @workbook_version:=1, @workbook_version:=1)
)
ORDER BY workbook_id,created_at,id;

ALTER TABLE attendance_workbook_versions
  MODIFY COLUMN version_number INT UNSIGNED NOT NULL;

SET @has_version_index = (
  SELECT COUNT(*) FROM information_schema.statistics
  WHERE table_schema=DATABASE()
    AND table_name='attendance_workbook_versions'
    AND index_name='attendance_workbook_version_number_uq'
);
SET @version_index_sql = IF(
  @has_version_index=0,
  'ALTER TABLE attendance_workbook_versions ADD UNIQUE KEY attendance_workbook_version_number_uq (workbook_id,version_number)',
  'SELECT 1'
);
PREPARE attendance_workbook_version_index_stmt FROM @version_index_sql;
EXECUTE attendance_workbook_version_index_stmt;
DEALLOCATE PREPARE attendance_workbook_version_index_stmt;

CREATE TABLE IF NOT EXISTS attendance_workbook_connectors (
  id CHAR(36) NOT NULL PRIMARY KEY,
  workbook_id CHAR(36) NOT NULL,
  token_hash CHAR(64) NOT NULL,
  created_by CHAR(36) NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  last_seen_at DATETIME(3) NULL,
  revoked_at DATETIME(3) NULL,
  UNIQUE KEY attendance_workbook_connector_token_uq (token_hash),
  KEY attendance_workbook_connector_workbook_idx (workbook_id, revoked_at),
  CONSTRAINT attendance_workbook_connector_registry_fk FOREIGN KEY (workbook_id) REFERENCES attendance_workbook_registry (id) ON DELETE RESTRICT,
  CONSTRAINT attendance_workbook_connector_actor_fk FOREIGN KEY (created_by) REFERENCES users (id) ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS attendance_workbook_connector_operations (
  operation_id CHAR(36) NOT NULL PRIMARY KEY,
  connector_id CHAR(36) NOT NULL,
  request_hash CHAR(64) NOT NULL,
  version_id CHAR(36) NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  KEY attendance_workbook_connector_operation_version_idx (version_id),
  CONSTRAINT attendance_workbook_connector_operation_token_fk FOREIGN KEY (connector_id) REFERENCES attendance_workbook_connectors (id) ON DELETE RESTRICT,
  CONSTRAINT attendance_workbook_connector_operation_version_fk FOREIGN KEY (version_id) REFERENCES attendance_workbook_versions (id) ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
