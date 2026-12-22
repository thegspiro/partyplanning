-- A thank-you message written for one invite. No row means the party's usual message.
CREATE TABLE IF NOT EXISTS thank_you_notes (
  invite_id BIGINT UNSIGNED NOT NULL PRIMARY KEY,
  body_md TEXT NOT NULL,
  updated_at DATETIME(3) NOT NULL,
  updated_by BIGINT UNSIGNED NOT NULL,
  CONSTRAINT fk_thank_you_notes_invite FOREIGN KEY (invite_id) REFERENCES invites (id),
  CONSTRAINT fk_thank_you_notes_admin FOREIGN KEY (updated_by) REFERENCES admins (id)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_ai_ci;
