DELETE FROM email_templates WHERE kind IN ('text_invite', 'text_reminder');
ALTER TABLE email_templates MODIFY kind ENUM('invite', 'update', 'reminder', 'custom', 'thank_you',
  'photos') NOT NULL;
