-- attendee_id is NULL for questions asked once per invite.
CREATE TABLE IF NOT EXISTS rsvp_answers (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  rsvp_id BIGINT UNSIGNED NOT NULL,
  attendee_id BIGINT UNSIGNED NULL,
  field_id BIGINT UNSIGNED NOT NULL,
  value JSON NOT NULL,
  UNIQUE KEY uq_rsvp_answers_attendee_field (attendee_id, field_id),
  KEY ix_rsvp_answers_rsvp (rsvp_id),
  KEY ix_rsvp_answers_field (field_id),
  CONSTRAINT fk_rsvp_answers_rsvp FOREIGN KEY (rsvp_id) REFERENCES rsvps (id) ON DELETE CASCADE,
  CONSTRAINT fk_rsvp_answers_attendee FOREIGN KEY (attendee_id)
    REFERENCES rsvp_attendees (id) ON DELETE CASCADE,
  CONSTRAINT fk_rsvp_answers_field FOREIGN KEY (field_id) REFERENCES rsvp_fields (id)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_ai_ci;
