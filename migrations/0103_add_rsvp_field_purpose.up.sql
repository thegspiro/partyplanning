-- Menu courses and the potluck question are answered like other questions but set up on the
-- Food page. The order of the values is the order on the form.
ALTER TABLE rsvp_fields ADD COLUMN purpose ENUM('course', 'potluck', 'question')
  NOT NULL DEFAULT 'question';
