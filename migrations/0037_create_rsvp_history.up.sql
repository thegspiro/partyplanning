-- One row per save, holding the whole RSVP as it was saved, with the question texts.
CREATE TABLE IF NOT EXISTS rsvp_history (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  rsvp_id BIGINT UNSIGNED NOT NULL,
  snapshot JSON NOT NULL,
  changed_at DATETIME(3) NOT NULL,
  changed_by ENUM('guest', 'admin') NOT NULL,
  admin_id BIGINT UNSIGNED NULL,
  KEY ix_rsvp_history_rsvp (rsvp_id),
  KEY ix_rsvp_history_admin (admin_id),
  CONSTRAINT fk_rsvp_history_rsvp FOREIGN KEY (rsvp_id) REFERENCES rsvps (id) ON DELETE CASCADE,
  CONSTRAINT fk_rsvp_history_admin FOREIGN KEY (admin_id) REFERENCES admins (id)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_ai_ci;
