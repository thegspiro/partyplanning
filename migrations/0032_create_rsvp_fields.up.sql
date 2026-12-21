-- The questions on each party's RSVP form. Questions are hidden, never deleted, so answers
-- already given survive.
CREATE TABLE IF NOT EXISTS rsvp_fields (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  party_id BIGINT UNSIGNED NOT NULL,
  field_key VARCHAR(40) NOT NULL,
  label VARCHAR(200) NOT NULL,
  help_text VARCHAR(500) NULL,
  type ENUM('text', 'textarea', 'select', 'multiselect', 'checkbox', 'number', 'yes_no') NOT NULL,
  options JSON NOT NULL,
  required BOOLEAN NOT NULL DEFAULT FALSE,
  scope ENUM('invite', 'each_attendee') NOT NULL,
  sort_order INT UNSIGNED NOT NULL,
  is_builtin BOOLEAN NOT NULL DEFAULT FALSE,
  is_hidden BOOLEAN NOT NULL DEFAULT FALSE,
  created_at DATETIME(3) NOT NULL,
  UNIQUE KEY uq_rsvp_fields_party_key (party_id, field_key),
  CONSTRAINT fk_rsvp_fields_party FOREIGN KEY (party_id) REFERENCES parties (id)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_ai_ci;
