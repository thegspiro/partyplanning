-- How many people of an invite really came. 0 means nobody did; no row means not marked yet.
CREATE TABLE IF NOT EXISTS attendance (
  invite_id BIGINT UNSIGNED NOT NULL PRIMARY KEY,
  attended_count TINYINT UNSIGNED NOT NULL,
  checked_in_at DATETIME(3) NOT NULL,
  checked_in_by BIGINT UNSIGNED NOT NULL,
  CONSTRAINT fk_attendance_invite FOREIGN KEY (invite_id) REFERENCES invites (id),
  CONSTRAINT fk_attendance_admin FOREIGN KEY (checked_in_by) REFERENCES admins (id)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_ai_ci;
