-- One link and one RSVP. token_hash finds the invite a link belongs to; token_enc lets admins
-- see the link again. The database never holds the token itself.
CREATE TABLE IF NOT EXISTS invites (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  party_id BIGINT UNSIGNED NOT NULL,
  kind ENUM('individual', 'household') NOT NULL,
  household_name VARCHAR(200) NULL,
  token_hash BINARY(32) NOT NULL,
  token_enc VARBINARY(255) NOT NULL,
  plus_ones_override TINYINT UNSIGNED NULL,
  personal_message TEXT NULL,
  status ENUM('not_sent', 'sent', 'opened', 'responded') NOT NULL DEFAULT 'not_sent',
  created_at DATETIME(3) NOT NULL,
  revoked_at DATETIME(3) NULL,
  UNIQUE KEY uq_invites_token_hash (token_hash),
  -- Lets invite_members prove that its party_id is the invite's own.
  UNIQUE KEY uq_invites_id_party (id, party_id),
  KEY ix_invites_party (party_id),
  CONSTRAINT fk_invites_party FOREIGN KEY (party_id) REFERENCES parties (id)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_ai_ci;
