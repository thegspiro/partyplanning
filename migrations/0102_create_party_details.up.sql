-- Optional information such as parking. A kind without a row is not shown to guests.
CREATE TABLE IF NOT EXISTS party_details (
  party_id BIGINT UNSIGNED NOT NULL,
  kind ENUM('dress_code', 'schedule', 'parking', 'hotels', 'kids', 'gift_registry', 'rain_plan',
            'host_contact') NOT NULL,
  body_md TEXT NOT NULL,
  after_yes BOOLEAN NOT NULL DEFAULT FALSE,
  PRIMARY KEY (party_id, kind),
  CONSTRAINT fk_party_details_party FOREIGN KEY (party_id) REFERENCES parties (id)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_ai_ci;
