CREATE TABLE IF NOT EXISTS admin_passkeys (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  admin_id BIGINT UNSIGNED NOT NULL,
  credential_id VARBINARY(1023) NOT NULL,
  public_key BLOB NOT NULL,
  sign_count INT UNSIGNED NOT NULL,
  transports JSON NOT NULL,
  nickname VARCHAR(100) NOT NULL,
  created_at DATETIME(3) NOT NULL,
  last_used_at DATETIME(3) NULL,
  UNIQUE KEY uq_admin_passkeys_credential_id (credential_id),
  KEY ix_admin_passkeys_admin_id (admin_id),
  CONSTRAINT fk_admin_passkeys_admin FOREIGN KEY (admin_id) REFERENCES admins (id)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_ai_ci;
