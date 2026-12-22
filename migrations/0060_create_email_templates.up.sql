-- Admins' own wording. A row without a party is the default for every party. party_key makes
-- the unique key cover those rows too, because NULLs never count as equal.
CREATE TABLE IF NOT EXISTS email_templates (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  party_id BIGINT UNSIGNED NULL,
  party_key BIGINT UNSIGNED GENERATED ALWAYS AS (COALESCE(party_id, 0)) VIRTUAL,
  kind ENUM('invite', 'update', 'reminder', 'custom', 'thank_you', 'photos') NOT NULL,
  subject VARCHAR(200) NOT NULL,
  body_md TEXT NOT NULL,
  updated_at DATETIME(3) NOT NULL,
  UNIQUE KEY uq_email_templates_party_kind (party_key, kind),
  KEY ix_email_templates_party (party_id),
  CONSTRAINT fk_email_templates_party FOREIGN KEY (party_id) REFERENCES parties (id)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_ai_ci;
