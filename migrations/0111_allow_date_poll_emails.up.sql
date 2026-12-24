-- The message that asks guests to vote on a date. 'coming' belongs to migration 0067, which may
-- run before or after this one, so both list every kind.
ALTER TABLE email_templates MODIFY kind ENUM('invite', 'update', 'reminder', 'custom', 'thank_you',
  'photos', 'text_invite', 'text_reminder', 'confirmation', 'coming', 'date_poll',
  'text_date_poll') NOT NULL;
ALTER TABLE email_batches MODIFY kind ENUM('invite', 'update', 'reminder', 'custom', 'thank_you',
  'photos', 'coming', 'date_poll') NOT NULL;
ALTER TABLE email_messages MODIFY kind ENUM('invite', 'update', 'reminder', 'custom', 'thank_you',
  'photos', 'admin', 'confirmation', 'coming', 'date_poll') NOT NULL;
