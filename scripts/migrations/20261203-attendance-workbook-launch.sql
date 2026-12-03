SET @has_workstation_name = (
  SELECT COUNT(*) FROM information_schema.columns
  WHERE table_schema=DATABASE()
    AND table_name='attendance_workbook_connectors'
    AND column_name='workstation_name'
);
SET @workstation_name_sql = IF(
  @has_workstation_name=0,
  'ALTER TABLE attendance_workbook_connectors ADD COLUMN workstation_name VARCHAR(120) NULL AFTER created_by',
  'SELECT 1'
);
PREPARE attendance_workbook_workstation_column_stmt FROM @workstation_name_sql;
EXECUTE attendance_workbook_workstation_column_stmt;
DEALLOCATE PREPARE attendance_workbook_workstation_column_stmt;

SET @has_workstation_index = (
  SELECT COUNT(*) FROM information_schema.statistics
  WHERE table_schema=DATABASE()
    AND table_name='attendance_workbook_connectors'
    AND index_name='attendance_workbook_connector_workstation_idx'
);
SET @workstation_index_sql = IF(
  @has_workstation_index=0,
  'ALTER TABLE attendance_workbook_connectors ADD KEY attendance_workbook_connector_workstation_idx (workbook_id,workstation_name,revoked_at)',
  'SELECT 1'
);
PREPARE attendance_workbook_workstation_index_stmt FROM @workstation_index_sql;
EXECUTE attendance_workbook_workstation_index_stmt;
DEALLOCATE PREPARE attendance_workbook_workstation_index_stmt;

CREATE TABLE IF NOT EXISTS attendance_workbook_launch_tokens (
  id CHAR(36) NOT NULL PRIMARY KEY,
  token_hash CHAR(64) NOT NULL,
  workbook_id CHAR(36) NOT NULL,
  user_id CHAR(36) NOT NULL,
  origin VARCHAR(255) NOT NULL,
  expires_at DATETIME(3) NOT NULL,
  consumed_at DATETIME(3) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY attendance_workbook_launch_token_uq (token_hash),
  KEY attendance_workbook_launch_workbook_idx (workbook_id, expires_at),
  CONSTRAINT attendance_workbook_launch_workbook_fk FOREIGN KEY (workbook_id) REFERENCES attendance_workbook_registry (id) ON DELETE RESTRICT,
  CONSTRAINT attendance_workbook_launch_user_fk FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS attendance_workbook_leases (
  id CHAR(36) NOT NULL PRIMARY KEY,
  workbook_id CHAR(36) NOT NULL,
  connector_id CHAR(36) NOT NULL,
  user_id CHAR(36) NOT NULL,
  workstation_name VARCHAR(120) NOT NULL,
  acquired_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  renewed_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  expires_at DATETIME(3) NOT NULL,
  released_at DATETIME(3) NULL,
  KEY attendance_workbook_lease_active_idx (workbook_id, released_at, expires_at),
  KEY attendance_workbook_lease_connector_idx (connector_id, released_at),
  CONSTRAINT attendance_workbook_lease_workbook_fk FOREIGN KEY (workbook_id) REFERENCES attendance_workbook_registry (id) ON DELETE RESTRICT,
  CONSTRAINT attendance_workbook_lease_connector_fk FOREIGN KEY (connector_id) REFERENCES attendance_workbook_connectors (id) ON DELETE RESTRICT,
  CONSTRAINT attendance_workbook_lease_user_fk FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
