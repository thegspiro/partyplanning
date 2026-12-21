-- Times are UTC; timezone is the IANA zone they are entered and shown in.
CREATE TABLE IF NOT EXISTS parties (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  slug VARCHAR(80) NOT NULL,
  title VARCHAR(200) NOT NULL,
  description_md TEXT NULL,
  starts_at DATETIME(3) NOT NULL,
  ends_at DATETIME(3) NULL,
  timezone VARCHAR(64) NOT NULL,
  venue_name VARCHAR(200) NULL,
  address VARCHAR(500) NULL,
  map_url_override VARCHAR(2000) NULL,
  status ENUM('draft', 'active', 'ended') NOT NULL DEFAULT 'draft',
  rsvp_deadline_at DATETIME(3) NULL,
  rsvp_locked BOOLEAN NOT NULL DEFAULT FALSE,
  allow_rsvp_edits BOOLEAN NOT NULL DEFAULT TRUE,
  default_plus_ones TINYINT UNSIGNED NOT NULL DEFAULT 0,
  plus_one_names ENUM('required', 'optional', 'count_only') NOT NULL DEFAULT 'optional',
  guest_list_visibility ENUM('hidden', 'count_only', 'opted_in_names', 'all_attending_names')
    NOT NULL DEFAULT 'hidden',
  ics_sequence INT UNSIGNED NOT NULL DEFAULT 0,
  created_by BIGINT UNSIGNED NOT NULL,
  created_at DATETIME(3) NOT NULL,
  updated_at DATETIME(3) NOT NULL,
  archived_at DATETIME(3) NULL,
  UNIQUE KEY parties_slug (slug)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_ai_ci;
