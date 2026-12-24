-- Everyone an RSVP covers: invite members, coming or not, and the plus-ones who are coming.
CREATE TABLE IF NOT EXISTS rsvp_attendees (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  rsvp_id BIGINT UNSIGNED NOT NULL,
  contact_id BIGINT UNSIGNED NULL,
  is_plus_one BOOLEAN NOT NULL,
  name VARCHAR(200) NULL,
  attending BOOLEAN NOT NULL,
  sort_order SMALLINT UNSIGNED NOT NULL,
  UNIQUE KEY uq_rsvp_attendees_order (rsvp_id, sort_order),
  KEY ix_rsvp_attendees_contact (contact_id),
  CONSTRAINT fk_rsvp_attendees_rsvp FOREIGN KEY (rsvp_id) REFERENCES rsvps (id) ON DELETE CASCADE,
  CONSTRAINT fk_rsvp_attendees_contact FOREIGN KEY (contact_id) REFERENCES contacts (id)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_ai_ci;
