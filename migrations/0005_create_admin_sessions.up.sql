-- id is the SHA-256 of the cookie, so a copy of the database cannot be used to sign in.
CREATE TABLE IF NOT EXISTS admin_sessions (
  id CHAR(64) NOT NULL PRIMARY KEY,
  admin_id BIGINT UNSIGNED NOT NULL,
  stage ENUM('password_ok', 'full') NOT NULL,
  csrf_secret CHAR(43) NOT NULL,
  webauthn_challenge VARCHAR(255) NULL,
  webauthn_challenge_expires_at DATETIME(3) NULL,
  created_at DATETIME(3) NOT NULL,
  last_seen_at DATETIME(3) NOT NULL,
  expires_at DATETIME(3) NOT NULL,
  ip_prefix VARCHAR(50) NOT NULL,
  user_agent VARCHAR(255) NOT NULL,
  KEY ix_admin_sessions_admin_id (admin_id),
  KEY ix_admin_sessions_expires_at (expires_at),
  CONSTRAINT fk_admin_sessions_admin FOREIGN KEY (admin_id) REFERENCES admins (id)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_ai_ci;
