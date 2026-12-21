ALTER TABLE contact_imports
  ADD CONSTRAINT fk_contact_imports_admin FOREIGN KEY (admin_id) REFERENCES admins (id);
