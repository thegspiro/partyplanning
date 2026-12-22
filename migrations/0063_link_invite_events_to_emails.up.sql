ALTER TABLE invite_events ADD CONSTRAINT fk_invite_events_email FOREIGN KEY (email_message_id)
  REFERENCES email_messages (id);
