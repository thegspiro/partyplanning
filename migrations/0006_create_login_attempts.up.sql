CREATE TABLE IF NOT EXISTS login_attempts (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  email VARCHAR(254) NOT NULL,
  ip_prefix VARCHAR(50) NOT NULL,
  succeeded BOOLEAN NOT NULL,
  created_at DATETIME(3) NOT NULL,
  KEY ix_login_attempts_email (email, id),
  KEY ix_login_attempts_ip_prefix (ip_prefix, id),
  KEY ix_login_attempts_created_at (created_at)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_ai_ci;
