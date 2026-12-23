-- Deletes every saved mailing address.
ALTER TABLE contacts
  DROP COLUMN address_line1,
  DROP COLUMN address_line2,
  DROP COLUMN city,
  DROP COLUMN region,
  DROP COLUMN postal_code,
  DROP COLUMN country,
  DROP COLUMN address_from_guest,
  DROP COLUMN address_updated_at;
