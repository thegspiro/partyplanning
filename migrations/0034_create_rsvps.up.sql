-- version goes up with every save, so two open tabs cannot silently overwrite each other.
CREATE TABLE IF NOT EXISTS rsvps (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  invite_id BIGINT UNSIGNED NOT NULL,
  response ENUM('yes', 'no', 'maybe') NOT NULL,
  attendee_count SMALLINT UNSIGNED NOT NULL,
  announce_attendance BOOLEAN NOT NULL DEFAULT FALSE,
  message_to_host TEXT NULL,
  first_submitted_at DATETIME(3) NOT NULL,
  updated_at DATETIME(3) NOT NULL,
  version INT UNSIGNED NOT NULL,
  UNIQUE KEY uq_rsvps_invite (invite_id),
  CONSTRAINT fk_rsvps_invite FOREIGN KEY (invite_id) REFERENCES invites (id)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_ai_ci;
