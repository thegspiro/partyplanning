-- One answer per invite and date. A household votes together, as it replies together.
CREATE TABLE IF NOT EXISTS party_date_votes (
  invite_id BIGINT UNSIGNED NOT NULL,
  option_id BIGINT UNSIGNED NOT NULL,
  answer ENUM('yes', 'if_needed', 'no') NOT NULL,
  updated_at DATETIME(3) NOT NULL,
  PRIMARY KEY (invite_id, option_id),
  KEY ix_party_date_votes_option (option_id),
  CONSTRAINT fk_party_date_votes_invite FOREIGN KEY (invite_id)
    REFERENCES invites (id) ON DELETE CASCADE,
  CONSTRAINT fk_party_date_votes_option FOREIGN KEY (option_id)
    REFERENCES party_date_options (id) ON DELETE CASCADE
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_ai_ci;
