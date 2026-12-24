-- Links from "Forgot your password?". A row goes away when its link expires or is used.
CREATE TABLE IF NOT EXISTS admin_password_resets (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  admin_id BIGINT UNSIGNED NOT NULL,
  token_hash CHAR(64) NOT NULL,
  expires_at DATETIME(3) NOT NULL,
  UNIQUE KEY uq_admin_password_resets_token_hash (token_hash),
  KEY ix_admin_password_resets_admin_id (admin_id),
  CONSTRAINT fk_admin_password_resets_admin FOREIGN KEY (admin_id) REFERENCES admins (id)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_ai_ci;
