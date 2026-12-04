SET NAMES utf8mb4;

CREATE TABLE IF NOT EXISTS users (
  id CHAR(36) NOT NULL,
  name VARCHAR(120) NOT NULL,
  email VARCHAR(190) NOT NULL,
  phone_number VARCHAR(32) NULL,
  password_hash VARCHAR(255) NOT NULL,
  role ENUM('requisitioner','department_head','transport_head','director','president','transport_staff','assistant','guard','driver','admin') NOT NULL,
  department VARCHAR(190) NOT NULL DEFAULT '',
  must_change_password TINYINT(1) NOT NULL DEFAULT 0,
  profile_complete TINYINT(1) NOT NULL DEFAULT 1,
  is_super_admin TINYINT(1) NOT NULL DEFAULT 0,
  failed_attempts INT NOT NULL DEFAULT 0,
  locked_until DATETIME NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY users_email_uq (email),
  KEY users_super_admin_idx (is_super_admin, id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS permission_slip_admins (
  user_id CHAR(36) NOT NULL,
  assigned_by CHAR(36) NULL,
  assigned_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (user_id),
  CONSTRAINT permission_slip_admin_user_fk FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE,
  CONSTRAINT permission_slip_admin_actor_fk FOREIGN KEY (assigned_by) REFERENCES users (id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS permission_slip_signatories (
  user_id CHAR(36) NOT NULL,
  assigned_by CHAR(36) NULL,
  assigned_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (user_id),
  CONSTRAINT permission_slip_signatory_user_fk FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE,
  CONSTRAINT permission_slip_signatory_actor_fk FOREIGN KEY (assigned_by) REFERENCES users (id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS system_access_history (
  id CHAR(36) NOT NULL,
  actor_id CHAR(36) NULL,
  actor_name VARCHAR(120) NOT NULL,
  actor_email VARCHAR(190) NOT NULL,
  target_id CHAR(36) NULL,
  target_email VARCHAR(190) NOT NULL,
  module_key ENUM('global','permission_slips') NOT NULL,
  role_key ENUM('super_admin','admin') NOT NULL,
  action ENUM('granted','revoked') NOT NULL,
  happened_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY system_access_history_time_idx (happened_at),
  KEY system_access_history_target_idx (target_email, happened_at),
  CONSTRAINT system_access_history_actor_fk FOREIGN KEY (actor_id) REFERENCES users (id) ON DELETE SET NULL,
  CONSTRAINT system_access_history_target_fk FOREIGN KEY (target_id) REFERENCES users (id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS sessions (
  id CHAR(36) NOT NULL,
  user_id CHAR(36) NOT NULL,
  token_hash CHAR(64) NOT NULL,
  user_agent VARCHAR(255) NOT NULL DEFAULT '',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  last_seen_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  expires_at DATETIME NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY sessions_token_uq (token_hash),
  KEY sessions_token_last_seen_idx (token_hash, last_seen_at),
  KEY sessions_user_idx (user_id),
  KEY sessions_expiry_idx (expires_at),
  CONSTRAINT sessions_user_fk FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS permission_sessions (
  id CHAR(36) NOT NULL,
  user_id CHAR(36) NOT NULL,
  token_hash CHAR(64) NOT NULL,
  user_agent VARCHAR(255) NOT NULL DEFAULT '',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  last_seen_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  expires_at DATETIME NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY permission_sessions_token_uq (token_hash),
  KEY permission_sessions_user_idx (user_id),
  KEY permission_sessions_expiry_idx (expires_at),
  CONSTRAINT permission_sessions_user_fk FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS permission_slips (
  id CHAR(36) NOT NULL,
  employee_id CHAR(36) NOT NULL,
  employee_name VARCHAR(120) NOT NULL,
  employee_email VARCHAR(190) NOT NULL,
  department VARCHAR(190) NOT NULL,
  requested_date DATE NOT NULL,
  time_out CHAR(5) NOT NULL,
  time_in CHAR(5) NOT NULL,
  reason VARCHAR(500) NOT NULL,
  employee_signature MEDIUMTEXT NOT NULL,
  status ENUM('pending_approval','approved','rejected') NOT NULL DEFAULT 'pending_approval',
  department_head_id CHAR(36) NULL,
  department_head_name VARCHAR(120) NULL,
  department_head_signature MEDIUMTEXT NULL,
  receipt_image MEDIUMBLOB NULL,
  rejection_reason VARCHAR(500) NULL,
  requested_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  approved_at DATETIME NULL,
  rejected_at DATETIME NULL,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY permission_employee_idx (employee_id, requested_at),
  KEY permission_employee_email_idx (employee_email, requested_at),
  KEY permission_status_idx (status, department)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS permission_history (
  id CHAR(36) NOT NULL,
  permission_slip_id CHAR(36) NOT NULL,
  actor_id CHAR(36) NULL,
  actor_name VARCHAR(120) NOT NULL,
  actor_role ENUM('requisitioner','department_head','system') NOT NULL,
  type ENUM('submitted','approved','rejected') NOT NULL,
  message VARCHAR(500) NOT NULL,
  happened_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY permission_history_idx (permission_slip_id, happened_at),
  CONSTRAINT permission_history_slip_fk FOREIGN KEY (permission_slip_id) REFERENCES permission_slips (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS registration_otps (
  email VARCHAR(190) NOT NULL,
  name VARCHAR(120) NOT NULL,
  department VARCHAR(190) NOT NULL,
  password_hash VARCHAR(255) NOT NULL,
  code_hash CHAR(64) NOT NULL,
  send_nonce CHAR(36) NOT NULL,
  attempts TINYINT UNSIGNED NOT NULL DEFAULT 0,
  last_sent_at DATETIME NOT NULL,
  expires_at DATETIME NOT NULL,
  PRIMARY KEY (email),
  KEY registration_otps_expiry_idx (expires_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS vehicles (
  id CHAR(36) NOT NULL,
  driver_name VARCHAR(120) NOT NULL,
  type VARCHAR(80) NOT NULL,
  plate_no VARCHAR(32) NOT NULL,
  status ENUM('in_service','maintenance') NOT NULL DEFAULT 'in_service',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY vehicles_plate_uq (plate_no)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS request_sequences (
  year SMALLINT NOT NULL,
  last_number INT NOT NULL DEFAULT 0,
  PRIMARY KEY (year)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS requests (
  id CHAR(36) NOT NULL,
  number VARCHAR(32) NOT NULL,
  requisitioner_id CHAR(36) NOT NULL,
  requisitioner_name VARCHAR(120) NOT NULL,
  department VARCHAR(190) NOT NULL,
  passengers INT NOT NULL,
  date_start DATE NOT NULL,
  date_end DATE NOT NULL,
  time_needed CHAR(5) NOT NULL,
  purpose TEXT NOT NULL,
  status ENUM('pending_review','pending_recommendation','pending_approval','returned','approved','dispatched','completed') NOT NULL DEFAULT 'pending_review',
  attempt INT NOT NULL DEFAULT 1,
  vehicle_id CHAR(36) NULL,
  vehicle_type VARCHAR(80) NULL,
  plate_no VARCHAR(32) NULL,
  review_remarks TEXT NULL,
  approved_at DATETIME NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  submitted_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY requests_number_uq (number),
  KEY requests_requisitioner_idx (requisitioner_id, submitted_at),
  KEY requests_status_idx (status),
  KEY requests_status_date_idx (status, date_start, submitted_at),
  KEY requests_date_submitted_idx (date_start, submitted_at),
  KEY requests_vehicle_idx (vehicle_id),
  CONSTRAINT requests_requisitioner_fk FOREIGN KEY (requisitioner_id) REFERENCES users (id) ON DELETE RESTRICT,
  CONSTRAINT requests_vehicle_fk FOREIGN KEY (vehicle_id) REFERENCES vehicles (id) ON DELETE SET NULL,
  CONSTRAINT requests_passengers_ck CHECK (passengers BETWEEN 1 AND 200),
  CONSTRAINT requests_dates_ck CHECK (date_end >= date_start),
  CONSTRAINT requests_attempt_ck CHECK (attempt >= 1)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;



CREATE TABLE IF NOT EXISTS request_destinations (
  request_id CHAR(36) NOT NULL,
  sort_order INT NOT NULL,
  destination VARCHAR(200) NOT NULL,
  PRIMARY KEY (request_id, sort_order),
  CONSTRAINT request_destinations_fk FOREIGN KEY (request_id) REFERENCES requests (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS request_signatures (
  id CHAR(36) NOT NULL,
  request_id CHAR(36) NOT NULL,
  stage ENUM('review','recommend','approve') NOT NULL,
  attempt INT NOT NULL,
  signer_id CHAR(36) NULL,
  signer_name VARCHAR(120) NOT NULL,
  signer_role ENUM('requisitioner','department_head','transport_head','director','president','transport_staff','assistant','guard','driver','admin') NOT NULL,
  proxy_signer_name VARCHAR(120) NULL,
  image MEDIUMTEXT NULL,
  method ENUM('drawn','uploaded') NOT NULL,
  remarks TEXT NULL,
  signed_at DATETIME NOT NULL,
  PRIMARY KEY (id),
  KEY request_signatures_request_idx (request_id, attempt),
  CONSTRAINT request_signatures_request_fk FOREIGN KEY (request_id) REFERENCES requests (id) ON DELETE CASCADE,
  CONSTRAINT request_signatures_signer_fk FOREIGN KEY (signer_id) REFERENCES users (id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS request_history (
  id CHAR(36) NOT NULL,
  request_id CHAR(36) NOT NULL,
  attempt INT NOT NULL,
  actor_id CHAR(36) NULL,
  actor_name VARCHAR(120) NOT NULL,
  actor_role ENUM('requisitioner','department_head','transport_head','director','president','transport_staff','assistant','guard','driver','admin') NOT NULL,
  type ENUM('submitted','updated','signed','returned','resubmitted','approved','dispatch','completed') NOT NULL,
  message VARCHAR(500) NOT NULL,
  reason TEXT NULL,
  happened_at DATETIME NOT NULL,
  PRIMARY KEY (id),
  KEY request_history_request_idx (request_id, happened_at),
  CONSTRAINT request_history_request_fk FOREIGN KEY (request_id) REFERENCES requests (id) ON DELETE CASCADE,
  CONSTRAINT request_history_actor_fk FOREIGN KEY (actor_id) REFERENCES users (id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS request_returns (
  id CHAR(36) NOT NULL,
  request_id CHAR(36) NOT NULL,
  stage ENUM('review','recommend','approve') NOT NULL,
  by_id CHAR(36) NULL,
  by_name VARCHAR(120) NOT NULL,
  by_role ENUM('requisitioner','department_head','transport_head','director','president','transport_staff','assistant','guard','driver','admin') NOT NULL,
  reason TEXT NOT NULL,
  attempt INT NOT NULL,
  returned_at DATETIME NOT NULL,
  PRIMARY KEY (id),
  KEY request_returns_request_idx (request_id, returned_at),
  CONSTRAINT request_returns_request_fk FOREIGN KEY (request_id) REFERENCES requests (id) ON DELETE CASCADE,
  CONSTRAINT request_returns_actor_fk FOREIGN KEY (by_id) REFERENCES users (id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS dispatch_records (
  request_id CHAR(36) NOT NULL,
  dispatched_by VARCHAR(120) NULL,
  time_out DATETIME NULL,
  time_in DATETIME NULL,
  user_signature_name VARCHAR(120) NULL,
  odometer_start INT NULL,
  odometer_end INT NULL,
  driver_report TEXT NULL,
  driver_name VARCHAR(120) NULL,
  completed_at DATETIME NULL,
  PRIMARY KEY (request_id),
  CONSTRAINT dispatch_records_request_fk FOREIGN KEY (request_id) REFERENCES requests (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS notifications (
  id CHAR(36) NOT NULL,
  request_id CHAR(36) NOT NULL,
  to_user_id CHAR(36) NOT NULL,
  to_name VARCHAR(120) NOT NULL,
  to_email VARCHAR(190) NOT NULL,
  subject VARCHAR(255) NOT NULL,
  kind ENUM('action_review','action_recommend','action_approve','returned','approved_requester','approved_transport','trip_ticket_reminder') NOT NULL,
  stage ENUM('review','recommend','approve') NULL,
  heading VARCHAR(255) NOT NULL,
  body TEXT NOT NULL,
  cta_label VARCHAR(80) NOT NULL,
  read_at DATETIME NULL,
  email_status ENUM('pending','sent','failed') NULL,
  email_error VARCHAR(500) NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY notifications_inbox_idx (to_user_id, created_at),
  KEY notifications_request_idx (request_id),
  CONSTRAINT notifications_request_fk FOREIGN KEY (request_id) REFERENCES requests (id) ON DELETE CASCADE,
  CONSTRAINT notifications_user_fk FOREIGN KEY (to_user_id) REFERENCES users (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS notification_attachments (
  notification_id CHAR(36) NOT NULL,
  mime VARCHAR(32) NOT NULL DEFAULT 'image/png',
  image MEDIUMBLOB NOT NULL,
  PRIMARY KEY (notification_id),
  CONSTRAINT notification_attachments_fk FOREIGN KEY (notification_id) REFERENCES notifications (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS sheet_sources (
  id CHAR(36) NOT NULL,
  staff_group ENUM('NON_TEACHING','COLLEGE','BASIC_ED') NOT NULL,
  spreadsheet_id VARCHAR(255) NOT NULL,
  sheet_name VARCHAR(120) NOT NULL DEFAULT 'STAFF',
  last_synced_at DATETIME NULL,
  sync_status ENUM('NEVER','RUNNING','SUCCESS','FAILED') NOT NULL DEFAULT 'NEVER',
  sync_message VARCHAR(500) NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY sheet_sources_group_uq (staff_group)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS employee_sheet_mappings (
  id CHAR(36) NOT NULL,
  user_id CHAR(36) NOT NULL,
  staff_group ENUM('NON_TEACHING','COLLEGE','BASIC_ED') NOT NULL,
  sheet_employee_name VARCHAR(190) NOT NULL,
  employee_status_note VARCHAR(255) NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY employee_sheet_mapping_user_group_uq (user_id, staff_group),
  UNIQUE KEY employee_sheet_mapping_name_group_uq (sheet_employee_name, staff_group),
  CONSTRAINT employee_sheet_mapping_user_fk FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS leave_balances (
  id CHAR(36) NOT NULL,
  user_id CHAR(36) NOT NULL,
  staff_group ENUM('NON_TEACHING','COLLEGE','BASIC_ED') NOT NULL,
  cycle_label VARCHAR(64) NOT NULL,
  expiry_date DATE NOT NULL,
  total_allocation DECIMAL(5,1) NOT NULL DEFAULT 17,
  leaves_this_month DECIMAL(5,1) NOT NULL DEFAULT 0,
  leaves_this_year DECIMAL(5,1) NOT NULL DEFAULT 0,
  rem_el DECIMAL(5,1) NOT NULL DEFAULT 6,
  rem_sl DECIMAL(5,1) NOT NULL DEFAULT 5,
  rem_vl DECIMAL(5,1) NOT NULL DEFAULT 5,
  rem_bl DECIMAL(5,1) NOT NULL DEFAULT 1,
  total_lates INT UNSIGNED NOT NULL DEFAULT 0,
  carry_over_bl DECIMAL(5,1) NOT NULL DEFAULT 0,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY leave_balances_user_cycle_uq (user_id, cycle_label),
  KEY leave_balances_group_idx (staff_group),
  CONSTRAINT leave_balances_user_fk FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS attendance_logs (
  id CHAR(36) NOT NULL,
  user_id CHAR(36) NOT NULL,
  staff_group ENUM('NON_TEACHING','COLLEGE','BASIC_ED') NOT NULL,
  incident_date DATE NOT NULL,
  day_of_week VARCHAR(12) NOT NULL,
  code VARCHAR(12) NOT NULL,
  leave_type VARCHAR(40) NOT NULL,
  credited_days DECIMAL(3,1) NOT NULL DEFAULT 0,
  synced_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY attendance_logs_user_date_uq (user_id, incident_date),
  KEY attendance_logs_date_idx (incident_date, staff_group),
  CONSTRAINT attendance_logs_user_fk FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS leave_discrepancy_flags (
  id CHAR(36) NOT NULL,
  attendance_log_id CHAR(36) NULL,
  user_id CHAR(36) NOT NULL,
  message VARCHAR(1000) NOT NULL,
  status ENUM('OPEN','RESOLVED') NOT NULL DEFAULT 'OPEN',
  hr_reply VARCHAR(1000) NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  resolved_at DATETIME NULL,
  PRIMARY KEY (id),
  KEY leave_flags_user_idx (user_id, status, created_at),
  KEY leave_flags_log_idx (attendance_log_id),
  CONSTRAINT leave_flags_log_fk FOREIGN KEY (attendance_log_id) REFERENCES attendance_logs (id) ON DELETE SET NULL,
  CONSTRAINT leave_flags_user_fk FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS attendance_notifications (
  id CHAR(36) NOT NULL,
  user_id CHAR(36) NOT NULL,
  event_type ENUM('ADDED','UPDATED','REMOVED','SYNC_FAILED','FLAG_REPLY') NOT NULL,
  heading VARCHAR(255) NOT NULL,
  body VARCHAR(1000) NOT NULL,
  read_at DATETIME NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY attendance_notifications_inbox_idx (user_id, created_at),
  CONSTRAINT attendance_notifications_user_fk FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS attendance_sync_logs (
  id CHAR(36) NOT NULL,
  staff_group ENUM('NON_TEACHING','COLLEGE','BASIC_ED') NOT NULL,
  status ENUM('RUNNING','SUCCESS','FAILED') NOT NULL,
  rows_seen INT UNSIGNED NOT NULL DEFAULT 0,
  changes_applied INT UNSIGNED NOT NULL DEFAULT 0,
  message VARCHAR(500) NULL,
  started_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  finished_at DATETIME NULL,
  PRIMARY KEY (id),
  KEY attendance_sync_logs_group_idx (staff_group, started_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS doc_config (
  id TINYINT NOT NULL DEFAULT 1,
  institution VARCHAR(190) NOT NULL,
  certification VARCHAR(120) NOT NULL,
  office VARCHAR(190) NOT NULL,
  title VARCHAR(190) NOT NULL,
  doc_no VARCHAR(64) NOT NULL,
  revision_no VARCHAR(16) NOT NULL,
  effective_date DATE NOT NULL,
  PRIMARY KEY (id),
  CONSTRAINT doc_config_single_ck CHECK (id = 1)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS signatory_assistants (
  stage_key VARCHAR(16) NOT NULL,
  assistant_name VARCHAR(120) NOT NULL,
  assistant_user_id CHAR(36) NULL,
  PRIMARY KEY (stage_key),
  CONSTRAINT signatory_assistants_stage_ck CHECK (stage_key IN ('review','recommend','approve')),
  CONSTRAINT signatory_assistants_user_fk FOREIGN KEY (assistant_user_id) REFERENCES users (id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS main_signatory_assignments (
  stage_key VARCHAR(16) NOT NULL,
  user_id CHAR(36) NOT NULL,
  PRIMARY KEY (stage_key),
  UNIQUE KEY main_signatory_assignments_user_uq (user_id),
  CONSTRAINT main_signatory_assignments_stage_ck CHECK (stage_key IN ('review','recommend','approve')),
  CONSTRAINT main_signatory_assignments_user_fk FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS analytics_pageviews (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  path VARCHAR(255) NOT NULL,
  viewed_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY analytics_path_idx (path),
  KEY analytics_viewed_idx (viewed_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE IF NOT EXISTS hrdo_users (
  id CHAR(36) NOT NULL,
  name VARCHAR(120) NOT NULL,
  email VARCHAR(190) NOT NULL,
  password_hash VARCHAR(255) NOT NULL,
  role ENUM('employee','hrdo_staff','hrdo_admin') NOT NULL DEFAULT 'employee',
  is_external TINYINT(1) NOT NULL DEFAULT 0,
  department VARCHAR(190) NOT NULL DEFAULT '',
  must_change_password TINYINT(1) NOT NULL DEFAULT 0,
  failed_attempts INT NOT NULL DEFAULT 0,
  locked_until DATETIME NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY hrdo_users_email_uq (email)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS hrdo_sessions (
  id CHAR(36) NOT NULL,
  user_id CHAR(36) NOT NULL,
  token_hash CHAR(64) NOT NULL,
  user_agent VARCHAR(255) NOT NULL DEFAULT '',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  last_seen_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  expires_at DATETIME NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY hrdo_sessions_token_uq (token_hash),
  KEY hrdo_sessions_token_last_seen_idx (token_hash, last_seen_at),
  KEY hrdo_sessions_user_idx (user_id),
  KEY hrdo_sessions_expiry_idx (expires_at),
  CONSTRAINT hrdo_sessions_user_fk FOREIGN KEY (user_id) REFERENCES hrdo_users (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS hrdo_registration_otps (
  email VARCHAR(190) NOT NULL,
  name VARCHAR(120) NOT NULL,
  department VARCHAR(190) NOT NULL,
  password_hash VARCHAR(255) NOT NULL,
  code_hash CHAR(64) NOT NULL,
  send_nonce CHAR(36) NOT NULL,
  attempts TINYINT UNSIGNED NOT NULL DEFAULT 0,
  last_sent_at DATETIME NOT NULL,
  expires_at DATETIME NOT NULL,
  PRIMARY KEY (email),
  KEY hrdo_registration_otps_expiry_idx (expires_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS hrdo_coe_requests (
  id CHAR(36) NOT NULL,
  employee_id CHAR(36) NOT NULL,
  employee_name VARCHAR(120) NOT NULL,
  employee_email VARCHAR(190) NOT NULL,
  employee_number VARCHAR(40) NOT NULL DEFAULT '',
  department VARCHAR(190) NOT NULL DEFAULT '',
  purpose VARCHAR(255) NOT NULL,
  note TEXT NULL,
  copy_type ENUM('soft','original','both') NOT NULL DEFAULT 'original',
  status ENUM('pending','under_review','correction_requested','processing','awaiting_review','ready_for_pickup','released','rejected') NOT NULL DEFAULT 'pending',
  remarks TEXT NULL,
  correction_message TEXT NULL,
  deadline_at DATETIME NOT NULL,
  verified_at DATETIME NULL,
  verified_by_name VARCHAR(120) NULL,
  correction_requested_at DATETIME NULL,
  finalized_at DATETIME NULL,
  ready_at DATETIME NULL,
  released_at DATETIME NULL,
  released_by_name VARCHAR(120) NULL,
  received_by_name VARCHAR(120) NULL,
  email_thread_id VARCHAR(255) NULL,
  processed_by_id CHAR(36) NULL,
  processed_by_name VARCHAR(120) NULL,
  requested_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY hrdo_coe_employee_idx (employee_id, requested_at),
  KEY hrdo_coe_status_idx (status),
  KEY hrdo_coe_requested_idx (requested_at, status),
  KEY hrdo_coe_deadline_idx (deadline_at),
  CONSTRAINT hrdo_coe_employee_fk FOREIGN KEY (employee_id) REFERENCES hrdo_users (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS hrdo_coe_documents (
  request_id CHAR(36) NOT NULL,
  file_name VARCHAR(255) NOT NULL,
  mime VARCHAR(255) NOT NULL DEFAULT 'application/pdf',
  size_bytes INT UNSIGNED NOT NULL,
  content MEDIUMBLOB NOT NULL,
  uploaded_by_id CHAR(36) NULL,
  uploaded_by_name VARCHAR(120) NOT NULL,
  uploaded_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (request_id),
  CONSTRAINT hrdo_coe_documents_request_fk FOREIGN KEY (request_id) REFERENCES hrdo_coe_requests (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS hrdo_coe_history (
  id CHAR(36) NOT NULL,
  request_id CHAR(36) NOT NULL,
  actor_name VARCHAR(120) NOT NULL,
  actor_role ENUM('employee','hrdo_staff','hrdo_admin','system') NOT NULL,
  type ENUM('submitted','viewed','verified','correction_requested','resubmitted','processing','template_sent','document_uploaded','ready_for_pickup','released','rejected') NOT NULL,
  message VARCHAR(500) NOT NULL,
  happened_at DATETIME NOT NULL,
  PRIMARY KEY (id),
  KEY hrdo_coe_history_request_idx (request_id, happened_at),
  CONSTRAINT hrdo_coe_history_request_fk FOREIGN KEY (request_id) REFERENCES hrdo_coe_requests (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
-- Additive migration. Existing auth, attendance, COE, VHTT and receipt tables remain intact.
CREATE TABLE IF NOT EXISTS hr_sheet_profiles (
  id CHAR(36) NOT NULL PRIMARY KEY,
  department_group ENUM('NON_TEACHING','COLLEGE','BASIC_ED') NOT NULL,
  sheet_row_number INT UNSIGNED NOT NULL,
  full_name VARCHAR(190) NOT NULL,
  normalized_full_name VARCHAR(190) NOT NULL,
  name_key VARCHAR(190) NOT NULL,
  claimed_by_user_id CHAR(36) NULL,
  is_active TINYINT(1) NOT NULL DEFAULT 1,
  cycle_start DATE NOT NULL,
  cycle_end DATE NOT NULL,
  leaves_this_month DECIMAL(6,1) NOT NULL DEFAULT 0,
  leaves_this_year DECIMAL(6,1) NOT NULL DEFAULT 0,
  remaining_el DECIMAL(6,1) NOT NULL DEFAULT 0,
  remaining_sl DECIMAL(6,1) NOT NULL DEFAULT 0,
  remaining_vl DECIMAL(6,1) NOT NULL DEFAULT 0,
  remaining_bl DECIMAL(6,1) NOT NULL DEFAULT 0,
  remarks VARCHAR(1000) NULL,
  synced_at DATETIME(3) NOT NULL,
  UNIQUE KEY hr_sheet_profiles_row_uq (department_group, sheet_row_number),
  UNIQUE KEY hr_sheet_profiles_user_uq (claimed_by_user_id),
  KEY hr_sheet_profiles_match_idx (department_group, name_key, is_active),
  CONSTRAINT hr_sheet_profiles_user_fk FOREIGN KEY (claimed_by_user_id) REFERENCES users(id) ON DELETE SET NULL,
  CONSTRAINT hr_sheet_profiles_row_ck CHECK (sheet_row_number >= 8)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS attendance_leave_incidents (
  id CHAR(36) NOT NULL PRIMARY KEY,
  profile_id CHAR(36) NOT NULL,
  incident_date DATE NOT NULL,
  code VARCHAR(12) NOT NULL,
  leave_type VARCHAR(40) NOT NULL,
  credited_days DECIMAL(3,1) NOT NULL,
  is_active TINYINT(1) NOT NULL DEFAULT 1,
  revision INT UNSIGNED NOT NULL DEFAULT 1,
  acknowledged_at DATETIME(3) NULL,
  acknowledged_by_user_id CHAR(36) NULL,
  explanation VARCHAR(1000) NULL,
  synced_at DATETIME(3) NOT NULL,
  UNIQUE KEY attendance_leave_incidents_date_uq (profile_id, incident_date),
  KEY attendance_leave_incidents_date_idx (incident_date, code),
  CONSTRAINT attendance_leave_incidents_profile_fk FOREIGN KEY (profile_id) REFERENCES hr_sheet_profiles(id) ON DELETE RESTRICT,
  CONSTRAINT attendance_leave_incidents_user_fk FOREIGN KEY (acknowledged_by_user_id) REFERENCES users(id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Preserve prior acknowledgments/explanations when a tracker code is corrected.
CREATE TABLE IF NOT EXISTS attendance_incident_responses (
  incident_id CHAR(36) NOT NULL,
  incident_revision INT UNSIGNED NOT NULL,
  user_id CHAR(36) NULL,
  code VARCHAR(12) NOT NULL,
  acknowledged_at DATETIME(3) NOT NULL,
  explanation VARCHAR(1000) NULL,
  PRIMARY KEY (incident_id, incident_revision),
  CONSTRAINT attendance_incident_responses_incident_fk FOREIGN KEY (incident_id) REFERENCES attendance_leave_incidents(id) ON DELETE RESTRICT,
  CONSTRAINT attendance_incident_responses_user_fk FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS attendance_profile_claims (
  id CHAR(36) NOT NULL PRIMARY KEY,
  user_id CHAR(36) NOT NULL,
  department_group ENUM('NON_TEACHING','COLLEGE','BASIC_ED') NOT NULL,
  first_name VARCHAR(100) NOT NULL,
  middle_initial VARCHAR(6) NOT NULL DEFAULT '',
  last_name VARCHAR(100) NOT NULL,
  name_key VARCHAR(190) NOT NULL,
  status ENUM('PENDING_REVIEW','DUPLICATE_REVIEW_REQUIRED','NO_MATCH_REVIEW_REQUIRED','APPROVED') NOT NULL,
  profile_id CHAR(36) NULL,
  approved_by_user_id CHAR(36) NULL,
  approved_by_hrdo_user_id CHAR(36) NULL,
  requested_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  approved_at DATETIME(3) NULL,
  UNIQUE KEY attendance_profile_claims_user_uq (user_id),
  KEY attendance_profile_claims_status_idx (status, requested_at),
  CONSTRAINT attendance_profile_claims_user_fk FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  CONSTRAINT attendance_profile_claims_profile_fk FOREIGN KEY (profile_id) REFERENCES hr_sheet_profiles(id) ON DELETE RESTRICT,
  CONSTRAINT attendance_profile_claims_actor_fk FOREIGN KEY (approved_by_user_id) REFERENCES users(id) ON DELETE SET NULL,
  CONSTRAINT attendance_profile_claims_hrdo_actor_fk FOREIGN KEY (approved_by_hrdo_user_id) REFERENCES hrdo_users(id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS sync_audit_logs (
  id CHAR(36) NOT NULL PRIMARY KEY,
  department_group ENUM('NON_TEACHING','COLLEGE','BASIC_ED') NOT NULL,
  spreadsheet_id VARCHAR(255) NOT NULL,
  payload_hash CHAR(64) NOT NULL,
  captured_at DATETIME(3) NOT NULL,
  status ENUM('RUNNING','SUCCESS','FAILED','STALE') NOT NULL,
  rows_seen INT UNSIGNED NOT NULL DEFAULT 0,
  changes_applied INT UNSIGNED NOT NULL DEFAULT 0,
  message VARCHAR(500) NULL,
  started_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  finished_at DATETIME(3) NULL,
  KEY sync_audit_logs_source_idx (department_group, status, captured_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Separate audit stream for the development-only XLSM sync planner.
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
  workstation_name VARCHAR(120) NULL,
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

-- Session scope is per system. Identity remains linked to the existing users table.
CREATE TABLE IF NOT EXISTS attendance_sessions (
  id CHAR(36) NOT NULL PRIMARY KEY,
  user_id CHAR(36) NOT NULL,
  token_hash CHAR(64) NOT NULL,
  user_agent VARCHAR(255) NOT NULL DEFAULT '',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  last_seen_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  expires_at DATETIME NOT NULL,
  UNIQUE KEY attendance_sessions_token_uq (token_hash),
  KEY attendance_sessions_user_idx (user_id),
  KEY attendance_sessions_expiry_idx (expires_at),
  CONSTRAINT attendance_sessions_user_fk FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Only accounts first created through Attendance are restricted. Existing LOA
-- accounts keep their explicitly established access to the other systems.
CREATE TABLE IF NOT EXISTS attendance_only_accounts (
  user_id CHAR(36) NOT NULL PRIMARY KEY,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT attendance_only_accounts_user_fk FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE IF NOT EXISTS leave_reporting_lines (
 employee_id CHAR(36) PRIMARY KEY,
 supervisor_id CHAR(36) NOT NULL,
 is_department_head TINYINT NOT NULL DEFAULT 0,
 updated_by CHAR(36) NOT NULL,
 updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
 FOREIGN KEY(employee_id) REFERENCES users(id),
 FOREIGN KEY(supervisor_id) REFERENCES users(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE IF NOT EXISTS leave_requests (
 id CHAR(36) PRIMARY KEY,
 employee_id CHAR(36) NOT NULL,
 profile_id CHAR(36) NOT NULL,
 employee_name VARCHAR(200) NOT NULL,
 department VARCHAR(200) NOT NULL,
 code VARCHAR(3) NOT NULL,
 reason TEXT NOT NULL,
 dates JSON NOT NULL,
 employee_signature MEDIUMTEXT NOT NULL,
 medical_certificate MEDIUMTEXT NULL,
 recommender_id CHAR(36) NOT NULL,
 recommender_name VARCHAR(200) NOT NULL,
 president_required TINYINT NOT NULL,
 recommender_signature MEDIUMTEXT NULL,
 recommended_at DATETIME NULL,
 hr_id CHAR(36) NULL,
 hr_name VARCHAR(200) NULL,
 hr_signature MEDIUMTEXT NULL,
 decided_at DATETIME NULL,
 status VARCHAR(30) NOT NULL DEFAULT 'pending_recommendation',
 note TEXT NOT NULL,
 credited TINYINT NULL,
 balances JSON NULL,
 sync_status VARCHAR(20) NOT NULL DEFAULT 'not_required',
 sync_error VARCHAR(500) NULL,
 sync_attempts INT UNSIGNED NOT NULL DEFAULT 0,
 sync_next_attempt_at DATETIME(3) NULL,
 sync_permanent TINYINT(1) NOT NULL DEFAULT 0,
 created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
 KEY leave_employee (employee_id, created_at),
 KEY leave_queue (recommender_id, status),
 KEY leave_sync (sync_status),
 KEY leave_sync_recovery (sync_status,sync_permanent,sync_next_attempt_at),
 FOREIGN KEY (employee_id) REFERENCES users(id),
 FOREIGN KEY (profile_id) REFERENCES hr_sheet_profiles(id),
 FOREIGN KEY (recommender_id) REFERENCES users(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE IF NOT EXISTS leave_request_days (
 profile_id CHAR(36) NOT NULL,
 leave_date DATE NOT NULL,
 request_id CHAR(36) NOT NULL,
 PRIMARY KEY(profile_id, leave_date),
 FOREIGN KEY(request_id) REFERENCES leave_requests(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE IF NOT EXISTS leave_email_outbox (
 id CHAR(36) PRIMARY KEY,
 request_id CHAR(36) NOT NULL,
 recipient VARCHAR(254) NOT NULL,
 subject VARCHAR(200) NOT NULL,
 message TEXT NOT NULL,
 sent_at DATETIME NULL,
 attempts INT NOT NULL DEFAULT 0,
 last_error VARCHAR(500) NULL,
 FOREIGN KEY(request_id) REFERENCES leave_requests(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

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
