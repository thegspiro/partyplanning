-- Where to send cards. Guests can fill this in through their link; only admins see it.
-- address_updated_at also tells a contact form that the address changed while it was open.
ALTER TABLE contacts ADD COLUMN address_line1 VARCHAR(200) NULL;
ALTER TABLE contacts ADD COLUMN address_line2 VARCHAR(200) NULL;
ALTER TABLE contacts ADD COLUMN city VARCHAR(100) NULL;
ALTER TABLE contacts ADD COLUMN region VARCHAR(100) NULL;
ALTER TABLE contacts ADD COLUMN postal_code VARCHAR(20) NULL;
ALTER TABLE contacts ADD COLUMN country VARCHAR(100) NULL;
ALTER TABLE contacts ADD COLUMN address_from_guest BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE contacts ADD COLUMN address_updated_at DATETIME(3) NULL;
