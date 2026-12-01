import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AccessSessionStore, coarseDeviceKind } from '../server/accessSessionStore';
import { RELEASE_NOTES } from './releaseNotes';

test('device sessions are account-scoped, current and revocation survives restart', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'klassio-device-'));
  try {
    const store = new AccessSessionStore(dir);
    const expires = Date.now() + 600000;
    store.issue('a-secret', expires, 'a', 'Windows');
    store.issue('b-secret', expires, 'a', 'Android');
    store.issue('other-secret', expires, 'b', 'macOS');
    assert.equal(store.listDevices('other-secret', 'a'), null);
    assert.equal(store.reportDevice('other-secret', 'a', 'macOS', true, null), false);
    assert.equal(store.reportDevice('a-secret', 'a', 'Windows', true, Date.now()+10000), true);
    const rows = new AccessSessionStore(dir).listDevices('a-secret', 'a')!;
    assert.equal(rows.length, 2);
    assert.equal(rows[0].current, true);
    assert.ok(rows[0].lastSyncAt);
    assert.equal(rows[1].lastSyncAt, null);
    assert.equal(rows[1].trustKnown, false);
    assert.doesNotMatch(JSON.stringify(rows), /secret|userId|tokenHash/);
    const restored = new AccessSessionStore(dir);
    restored.revoke('b-secret');
    assert.equal(restored.listDevices('a-secret', 'a')!.length, 1);
    restored.revokeUser('a');
    assert.equal(restored.listDevices('a-secret', 'a'), null);
    assert.equal(restored.listDevices('other-secret', 'b')!.length, 1);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('device classification does not retain raw user agent; notes are bundled', () => {
  assert.equal(coarseDeviceKind('Android Linux arbitrary private string'), 'Android');
  assert.equal(coarseDeviceKind('arbitrary private string'), 'Browser');
  assert.ok(RELEASE_NOTES.items.some(x => x.title === 'Meine Geräte'));
  const server = fs.readFileSync('server.ts','utf8');
  assert.match(server, /app\.get\('\/api\/access\/devices', requireEmailAccount/);
  assert.match(server, /app\.post\('\/api\/access\/devices\/report', requireEmailAccount/);
  assert.match(server, /snapshot\.vaultRecord\.id !== vaultId/);
  assert.match(server, /!accessSessions\.owns\(token, userId\)/);
  assert.match(fs.readFileSync('src/components/LehrerProfilView.tsx','utf8'), /<WhatsNew \/>/);
  assert.match(fs.readFileSync('src/components/settings/AccountSettings.tsx','utf8'), /<AccountDevices signedIn=/);
});

test('trust-only report does not imply a sync; expired sessions are excluded', () => {
  const store = new AccessSessionStore(null);
  store.issue('a', Date.now()+600000, 'teacher', 'Windows');
  store.issue('expired', Date.now()-1, 'teacher', 'Linux');
  assert.equal(store.reportDevice('a','teacher','Windows',false,null), true);
  const rows = store.listDevices('a','teacher')!;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].lastSyncAt, null);
  assert.equal(rows[0].trustKnown, true);
  assert.equal(rows[0].trustUntil, null);
});
