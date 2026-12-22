-- The party's Memtly photo gallery. The key that guests need is encrypted by the app.
ALTER TABLE parties ADD COLUMN memtly_status ENUM('disabled', 'pending', 'ready', 'failed')
  NOT NULL DEFAULT 'disabled';
ALTER TABLE parties ADD COLUMN memtly_gallery_id VARCHAR(32) NULL;
ALTER TABLE parties ADD COLUMN memtly_gallery_key_enc VARBINARY(1024) NULL;
ALTER TABLE parties ADD COLUMN memtly_error VARCHAR(500) NULL;
