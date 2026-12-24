-- Emails that an admin wrote to go out later. Who gets one is decided at that time. send_key
-- becomes the key of the email_batches row, so it is sent once.
CREATE TABLE IF NOT EXISTS scheduled_emails (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  party_id BIGINT UNSIGNED NOT NULL,
  kind VARCHAR(20) NOT NULL,
  audience JSON NOT NULL,
  subject VARCHAR(200) NOT NULL,
  body_md TEXT NOT NULL,
  send_at DATETIME(3) NOT NULL,
  send_key CHAR(36) NOT NULL,
  status ENUM('waiting', 'sent', 'failed', 'cancelled') NOT NULL DEFAULT 'waiting',
  -- How many people it went to.
  people INT UNSIGNED NULL,
  problem VARCHAR(500) NULL,
  created_by BIGINT UNSIGNED NOT NULL,
  created_at DATETIME(3) NOT NULL,
  finished_at DATETIME(3) NULL,
  UNIQUE KEY uq_scheduled_emails_send_key (send_key),
  KEY ix_scheduled_emails_party (party_id),
  KEY ix_scheduled_emails_due (status, send_at),
  KEY ix_scheduled_emails_created_by (created_by),
  CONSTRAINT fk_scheduled_emails_party FOREIGN KEY (party_id) REFERENCES parties (id),
  CONSTRAINT fk_scheduled_emails_admin FOREIGN KEY (created_by) REFERENCES admins (id)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_ai_ci;
