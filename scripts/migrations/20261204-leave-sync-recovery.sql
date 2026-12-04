SET @has_sync_attempts = (
  SELECT COUNT(*) FROM information_schema.columns
  WHERE table_schema=DATABASE()
    AND table_name='leave_requests'
    AND column_name='sync_attempts'
);
SET @sync_attempts_sql = IF(
  @has_sync_attempts=0,
  'ALTER TABLE leave_requests ADD COLUMN sync_attempts INT UNSIGNED NOT NULL DEFAULT 0 AFTER sync_error',
  'SELECT 1'
);
PREPARE leave_sync_attempts_stmt FROM @sync_attempts_sql;
EXECUTE leave_sync_attempts_stmt;
DEALLOCATE PREPARE leave_sync_attempts_stmt;

SET @has_sync_next_attempt_at = (
  SELECT COUNT(*) FROM information_schema.columns
  WHERE table_schema=DATABASE()
    AND table_name='leave_requests'
    AND column_name='sync_next_attempt_at'
);
SET @sync_next_attempt_at_sql = IF(
  @has_sync_next_attempt_at=0,
  'ALTER TABLE leave_requests ADD COLUMN sync_next_attempt_at DATETIME(3) NULL AFTER sync_attempts',
  'SELECT 1'
);
PREPARE leave_sync_next_attempt_at_stmt FROM @sync_next_attempt_at_sql;
EXECUTE leave_sync_next_attempt_at_stmt;
DEALLOCATE PREPARE leave_sync_next_attempt_at_stmt;

SET @has_sync_permanent = (
  SELECT COUNT(*) FROM information_schema.columns
  WHERE table_schema=DATABASE()
    AND table_name='leave_requests'
    AND column_name='sync_permanent'
);
SET @sync_permanent_sql = IF(
  @has_sync_permanent=0,
  'ALTER TABLE leave_requests ADD COLUMN sync_permanent TINYINT(1) NOT NULL DEFAULT 0 AFTER sync_next_attempt_at',
  'SELECT 1'
);
PREPARE leave_sync_permanent_stmt FROM @sync_permanent_sql;
EXECUTE leave_sync_permanent_stmt;
DEALLOCATE PREPARE leave_sync_permanent_stmt;

SET @has_sync_recovery_index = (
  SELECT COUNT(*) FROM information_schema.statistics
  WHERE table_schema=DATABASE()
    AND table_name='leave_requests'
    AND index_name='leave_sync_recovery'
);
SET @sync_recovery_index_sql = IF(
  @has_sync_recovery_index=0,
  'ALTER TABLE leave_requests ADD KEY leave_sync_recovery (sync_status,sync_permanent,sync_next_attempt_at)',
  'SELECT 1'
);
PREPARE leave_sync_recovery_index_stmt FROM @sync_recovery_index_sql;
EXECUTE leave_sync_recovery_index_stmt;
DEALLOCATE PREPARE leave_sync_recovery_index_stmt;
