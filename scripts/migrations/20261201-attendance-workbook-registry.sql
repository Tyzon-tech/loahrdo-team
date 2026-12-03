CREATE TABLE IF NOT EXISTS attendance_workbook_cycles (
  id CHAR(36) NOT NULL PRIMARY KEY,
  cycle_type ENUM('CALENDAR_YEAR','ACADEMIC_CYCLE') NOT NULL,
  cycle_label VARCHAR(120) NOT NULL,
  starts_on DATE NOT NULL,
  ends_on DATE NOT NULL,
  created_by CHAR(36) NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY attendance_workbook_cycle_label_uq (cycle_type, cycle_label),
  KEY attendance_workbook_cycle_dates_idx (starts_on, ends_on),
  CONSTRAINT attendance_workbook_cycle_actor_fk FOREIGN KEY (created_by) REFERENCES users (id) ON DELETE RESTRICT,
  CONSTRAINT attendance_workbook_cycle_dates_ck CHECK (ends_on >= starts_on)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS attendance_workbook_registry (
  id CHAR(36) NOT NULL PRIMARY KEY,
  cycle_id CHAR(36) NOT NULL,
  department_group ENUM('NON_TEACHING','COLLEGE','BASIC_ED') NOT NULL,
  created_by CHAR(36) NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY attendance_workbook_cycle_group_uq (cycle_id, department_group),
  CONSTRAINT attendance_workbook_registry_cycle_fk FOREIGN KEY (cycle_id) REFERENCES attendance_workbook_cycles (id) ON DELETE RESTRICT,
  CONSTRAINT attendance_workbook_registry_actor_fk FOREIGN KEY (created_by) REFERENCES users (id) ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS attendance_workbook_versions (
  id CHAR(36) NOT NULL PRIMARY KEY,
  workbook_id CHAR(36) NOT NULL,
  version_number INT UNSIGNED NOT NULL,
  original_filename VARCHAR(255) NOT NULL,
  sha256 CHAR(64) NOT NULL,
  byte_size BIGINT UNSIGNED NOT NULL,
  created_by CHAR(36) NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY attendance_workbook_version_content_uq (workbook_id, sha256),
  UNIQUE KEY attendance_workbook_version_number_uq (workbook_id, version_number),
  CONSTRAINT attendance_workbook_version_registry_fk FOREIGN KEY (workbook_id) REFERENCES attendance_workbook_registry (id) ON DELETE RESTRICT,
  CONSTRAINT attendance_workbook_version_actor_fk FOREIGN KEY (created_by) REFERENCES users (id) ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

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
