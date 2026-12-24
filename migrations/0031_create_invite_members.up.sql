-- The unique key means a contact is never invited twice to one party.
CREATE TABLE IF NOT EXISTS invite_members (
  invite_id BIGINT UNSIGNED NOT NULL,
  contact_id BIGINT UNSIGNED NOT NULL,
  party_id BIGINT UNSIGNED NOT NULL,
  is_primary BOOLEAN NOT NULL,
  PRIMARY KEY (invite_id, contact_id),
  UNIQUE KEY uq_invite_members_party_contact (party_id, contact_id),
  KEY ix_invite_members_invite_party (invite_id, party_id),
  KEY ix_invite_members_contact (contact_id),
  CONSTRAINT fk_invite_members_invite FOREIGN KEY (invite_id, party_id)
    REFERENCES invites (id, party_id) ON DELETE CASCADE,
  CONSTRAINT fk_invite_members_contact FOREIGN KEY (contact_id) REFERENCES contacts (id)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_ai_ci;
