DELETE FROM email_templates WHERE kind = 'confirmation';
ALTER TABLE email_templates MODIFY kind ENUM('invite', 'update', 'reminder', 'custom', 'thank_you',
  'photos', 'text_invite', 'text_reminder') NOT NULL;
-- Emails that were sent stay in the history, as "something else".
UPDATE email_messages SET kind = 'custom' WHERE kind = 'confirmation';
ALTER TABLE email_messages MODIFY kind ENUM('invite', 'update', 'reminder', 'custom', 'thank_you',
  'photos', 'admin') NOT NULL;
