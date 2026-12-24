-- Whether guests see the address and map link only once they have said yes.
ALTER TABLE parties ADD COLUMN address_after_yes BOOLEAN NOT NULL DEFAULT FALSE;
