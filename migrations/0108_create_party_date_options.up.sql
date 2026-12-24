-- Dates that guests can vote on, in UTC like the party's own.
CREATE TABLE IF NOT EXISTS party_date_options (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  party_id BIGINT UNSIGNED NOT NULL,
  starts_at DATETIME(3) NOT NULL,
  ends_at DATETIME(3) NULL,
  created_at DATETIME(3) NOT NULL,
  KEY ix_party_date_options_party (party_id, starts_at),
  CONSTRAINT fk_party_date_options_party FOREIGN KEY (party_id) REFERENCES parties (id)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_ai_ci;
