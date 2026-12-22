-- Work done in the background. A job is finished when done_at is set, and given up when
-- attempts has reached max_attempts.
CREATE TABLE IF NOT EXISTS jobs (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  type VARCHAR(64) NOT NULL,
  payload JSON NOT NULL,
  run_at DATETIME(3) NOT NULL,
  attempts INT UNSIGNED NOT NULL DEFAULT 0,
  max_attempts INT UNSIGNED NOT NULL,
  locked_until DATETIME(3) NULL,
  locked_by CHAR(36) NULL,
  last_error VARCHAR(1000) NULL,
  done_at DATETIME(3) NULL,
  KEY ix_jobs_due (done_at, run_at)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_ai_ci;
