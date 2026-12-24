-- Which admins are emailed about a party's replies. No row means no emails.
CREATE TABLE IF NOT EXISTS reply_alerts (
  party_id BIGINT UNSIGNED NOT NULL,
  admin_id BIGINT UNSIGNED NOT NULL,
  mode ENUM('each', 'daily') NOT NULL,
  -- The newest rsvp_history row this admin was told about.
  last_history_id BIGINT UNSIGNED NOT NULL,
  -- For "each", when they were last emailed. For "daily", when the last summary was due.
  last_run_at DATETIME(3) NOT NULL,
  PRIMARY KEY (party_id, admin_id),
  KEY ix_reply_alerts_admin (admin_id),
  CONSTRAINT fk_reply_alerts_party FOREIGN KEY (party_id) REFERENCES parties (id),
  CONSTRAINT fk_reply_alerts_admin FOREIGN KEY (admin_id) REFERENCES admins (id)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_ai_ci;
