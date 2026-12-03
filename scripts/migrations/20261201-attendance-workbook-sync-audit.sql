CREATE TABLE IF NOT EXISTS attendance_workbook_sync_audit_events (
  id CHAR(36) NOT NULL PRIMARY KEY,
  operation_id CHAR(36) NOT NULL,
  event_key VARCHAR(64) NOT NULL,
  department_group ENUM('NON_TEACHING','COLLEGE','BASIC_ED') NOT NULL,
  actor_id CHAR(36) NULL,
  source_version CHAR(64) NOT NULL,
  payload_hash CHAR(64) NOT NULL,
  event_hash CHAR(64) NOT NULL,
  event_type ENUM('PREPARED','BLOCKED','CONFLICT','FAILED','APPLIED') NOT NULL,
  rows_seen INT UNSIGNED NOT NULL DEFAULT 0,
  changes_detected INT UNSIGNED NOT NULL DEFAULT 0,
  details JSON NOT NULL,
  message VARCHAR(500) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY attendance_workbook_sync_event_uq (operation_id, event_key),
  KEY attendance_workbook_sync_group_idx (department_group, created_at),
  KEY attendance_workbook_sync_actor_idx (actor_id, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
