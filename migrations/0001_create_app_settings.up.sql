-- Runtime settings that admins change in the UI. Never holds secrets.
CREATE TABLE IF NOT EXISTS app_settings (
  `key` VARCHAR(100) NOT NULL PRIMARY KEY,
  `value` JSON NOT NULL,
  updated_at DATETIME(3) NOT NULL
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_ai_ci;
