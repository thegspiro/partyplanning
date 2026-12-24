-- One admin action, such as sending a reminder to everyone who has not replied. send_key comes
-- from the page with the Send button, so pressing it twice sends once.
CREATE TABLE IF NOT EXISTS email_batches (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  party_id BIGINT UNSIGNED NOT NULL,
  kind ENUM('invite', 'update', 'reminder', 'custom', 'thank_you', 'photos') NOT NULL,
  audience JSON NOT NULL,
  send_key CHAR(36) NOT NULL,
  created_by BIGINT UNSIGNED NOT NULL,
  created_at DATETIME(3) NOT NULL,
  UNIQUE KEY uq_email_batches_send_key (send_key),
  KEY ix_email_batches_party (party_id),
  KEY ix_email_batches_created_by (created_by),
  CONSTRAINT fk_email_batches_party FOREIGN KEY (party_id) REFERENCES parties (id),
  CONSTRAINT fk_email_batches_admin FOREIGN KEY (created_by) REFERENCES admins (id)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_ai_ci;
