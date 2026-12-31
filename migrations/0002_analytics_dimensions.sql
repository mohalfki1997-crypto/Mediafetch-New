ALTER TABLE events ADD COLUMN country TEXT NOT NULL DEFAULT 'unknown';
ALTER TABLE events ADD COLUMN device TEXT NOT NULL DEFAULT 'unknown';
CREATE INDEX IF NOT EXISTS idx_events_country ON events(country);
CREATE INDEX IF NOT EXISTS idx_events_device ON events(device);
