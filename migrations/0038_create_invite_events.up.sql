-- What guests did, for tracking. No IP addresses. email_message_id gets its foreign key with
-- the email tables.
CREATE TABLE IF NOT EXISTS invite_events (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  invite_id BIGINT UNSIGNED NOT NULL,
  email_message_id BIGINT UNSIGNED NULL,
  type ENUM('link_opened', 'invite_viewed', 'rsvp_submitted', 'rsvp_updated', 'email_opened',
            'gallery_link_clicked') NOT NULL,
  occurred_at DATETIME(3) NOT NULL,
  user_agent VARCHAR(255) NULL,
  KEY ix_invite_events_invite_type (invite_id, type, occurred_at),
  CONSTRAINT fk_invite_events_invite FOREIGN KEY (invite_id) REFERENCES invites (id)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_ai_ci;
