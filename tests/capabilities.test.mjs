import test from 'node:test';
import assert from 'node:assert/strict';
import { onRequestGet } from '../functions/api/capabilities.js';

test('capabilities endpoint reports implemented features truthfully', async () => {
  const response = await onRequestGet();
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.link_inspection, true);
  assert.deepEqual(data.platform_recognition, ['youtube', 'facebook', 'instagram', 'tiktok', 'x']);
  assert.equal(data.social_platform_downloads, false);
  assert.equal(data.direct_remote_media_download, true);
  assert.equal(data.remote_url_conversion, false);
  assert.equal(data.analytics_api, true);
  assert.equal(data.analytics, false);
  // The administrative surface is protected by an application-level control, so the
  // public manifest must no longer advertise it as unauthenticated.
  assert.equal(data.admin_authentication, true);
  assert.equal(data.bundled_sample_downloads.length, 2);
});
