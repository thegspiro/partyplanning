-- How many days ahead the app reminds guests on its own. NULL, or no row, means it does not.
CREATE TABLE IF NOT EXISTS party_reminders (
  party_id BIGINT UNSIGNED NOT NULL PRIMARY KEY,
  -- Before the reply deadline, to guests who have not replied.
  reply_days TINYINT UNSIGNED NULL,
  -- Before the party, to guests who are coming.
  coming_days TINYINT UNSIGNED NULL,
  CONSTRAINT fk_party_reminders_party FOREIGN KEY (party_id) REFERENCES parties (id)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_ai_ci;
