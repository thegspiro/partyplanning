-- One row per completed CSV import. admin_id has no foreign key yet, because this migration
-- may run before the one that creates admins; a later migration adds it.
CREATE TABLE IF NOT EXISTS contact_imports (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  admin_id BIGINT UNSIGNED NOT NULL,
  filename VARCHAR(255) NOT NULL,
  row_count INT UNSIGNED NOT NULL,
  created INT UNSIGNED NOT NULL,
  updated INT UNSIGNED NOT NULL,
  skipped INT UNSIGNED NOT NULL,
  errors JSON NOT NULL,
  created_at DATETIME(3) NOT NULL,
  KEY ix_contact_imports_admin (admin_id)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_ai_ci;
