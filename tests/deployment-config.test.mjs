import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const read = (p) => readFile(new URL(p, import.meta.url), 'utf8');

test('D1 binding uses the created database name and ID', async () => {
  const cfg = await read('../wrangler.toml');
  assert.match(cfg, /binding = "DB"/);
  assert.match(cfg, /database_name = "mediafetch-analytics"/);
  assert.match(cfg, /database_id = "c69ce1e9-a880-43a2-bf94-d47e710e4614"/);
});

test('both ordered migrations define analytics dimensions and indexes', async () => {
  const base = await read('../migrations/0001_analytics.sql');
  const dims = await read('../migrations/0002_analytics_dimensions.sql');
  assert.match(base, /CREATE TABLE IF NOT EXISTS events/);
  assert.match(base, /idx_events_created_at/);
  assert.match(dims, /ADD COLUMN country/);
  assert.match(dims, /ADD COLUMN device/);
});

test('deployment runbook requires Access protection and never claims account setup is done', async () => {
  const guide = await read('../docs/BUILD13_D1_SETUP.txt');
  assert.match(guide, /\/admin\/\*/);
  assert.match(guide, /\/api\/stats/);
  assert.match(guide, /blocked when signed out/);
  assert.match(guide, /cannot configure the Pages binding or Cloudflare Access/);
});
