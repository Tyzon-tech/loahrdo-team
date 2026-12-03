CREATE TABLE IF NOT EXISTS attendance_excel_devices (
  id CHAR(36) PRIMARY KEY,
  name VARCHAR(120) NOT NULL,
  credential_hash CHAR(64) NOT NULL UNIQUE,
  previous_hash CHAR(64) NULL,
  renewed_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  expires_at DATETIME(3) NOT NULL,
  last_seen_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  revoked_at DATETIME(3) NULL,
  enrolled_by CHAR(36) NOT NULL,
  FOREIGN KEY (enrolled_by) REFERENCES users(id) ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS attendance_excel_tickets (
  id CHAR(36) PRIMARY KEY,
  token_hash CHAR(64) NOT NULL UNIQUE,
  user_id CHAR(36) NOT NULL,
  website_session_hash CHAR(64) NOT NULL,
  origin VARCHAR(255) NOT NULL,
  workbook_id CHAR(36) NULL,
  device_id CHAR(36) NULL,
  expires_at DATETIME(3) NOT NULL,
  consumed_at DATETIME(3) NULL,
  KEY attendance_excel_tickets_expiry_idx (expires_at),
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE RESTRICT,
  FOREIGN KEY (workbook_id) REFERENCES attendance_workbook_registry(id) ON DELETE RESTRICT,
  FOREIGN KEY (device_id) REFERENCES attendance_excel_devices(id) ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS attendance_excel_sessions (
  connector_id CHAR(36) PRIMARY KEY,
  token_hash CHAR(64) NOT NULL UNIQUE,
  device_id CHAR(36) NOT NULL,
  website_session_hash CHAR(64) NOT NULL,
  expires_at DATETIME(3) NOT NULL,
  absolute_expiry DATETIME(3) NOT NULL,
  KEY attendance_excel_sessions_device_idx (device_id, expires_at),
  FOREIGN KEY (connector_id) REFERENCES attendance_workbook_connectors(id) ON DELETE RESTRICT,
  FOREIGN KEY (device_id) REFERENCES attendance_excel_devices(id) ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
