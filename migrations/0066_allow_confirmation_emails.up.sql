-- The email a guest gets after replying.
ALTER TABLE email_templates MODIFY kind ENUM('invite', 'update', 'reminder', 'custom', 'thank_you',
  'photos', 'text_invite', 'text_reminder', 'confirmation') NOT NULL;
ALTER TABLE email_messages MODIFY kind ENUM('invite', 'update', 'reminder', 'custom', 'thank_you',
  'photos', 'admin', 'confirmation') NOT NULL;
