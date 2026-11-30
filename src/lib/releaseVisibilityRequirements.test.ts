import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const server = readFileSync('server.ts', 'utf8');
const prompt = readFileSync('src/components/ReleaseUpdateNotice.tsx', 'utf8');
const app = readFileSync('src/App.tsx', 'utf8');
const verify = readFileSync('.github/workflows/production-deploy.yml', 'utf8');
const prereq = readFileSync('.github/workflows/predeployment.yml', 'utf8');

test('release endpoint reads the actually active deployment marker, without returning a stale build version', () => {
  assert.match(server, /app\.get\("\/api\/release"/);
  assert.match(server, /readFileSync\(marker, 'utf8'\)/);
  assert.match(server, /res\.setHeader\('Cache-Control', 'no-store, max-age=0'\)/);
  assert.match(server, /res\.status\(503\)/);
  assert.match(prereq, /VITE_KLASSIO_BUILD_SHA: \$\{\{ github\.sha \}\}/);
  assert.match(prereq, /printf '%s\\n' "\$GITHUB_SHA" > KLASSIO_DEPLOYMENT_COMMIT\.txt/);
});

test('live deploy verifies exact release instead of only status ok', () => {
  assert.match(verify, /https:\/\/klassio\.at\/api\/release/);
  assert.match(verify, /jq -e --arg commit "\$RELEASE_SHA" '\.commit == \$commit'/);
});

test('PWA prompt compares client and server and never resets encrypted local data', () => {
  assert.match(prompt, /VITE_KLASSIO_BUILD_SHA/);
  assert.match(prompt, /fetch\('\/api\/release', \{ cache: 'no-store'/);
  assert.match(prompt, /serverCommit === localCommit/);
  assert.match(prompt, /Neue Version laden/);
  assert.match(prompt, /navigator\.serviceWorker\?\.getRegistrations\(\)/);
  assert.doesNotMatch(prompt, /(?:localStorage|indexedDB|localforage)\.(?:clear|delete)/i);
  assert.match(app, /<AccessGuard>\s*<ReleaseUpdateNotice \/>/);
});

test('login uses classic KLASSIO surfaces, petrol accent tokens and accessible labels', () => {
  const login = readFileSync('src/components/AccessGate.tsx', 'utf8');
  assert.match(app, /data-style="classic_light" className="relative min-h-screen bg-app-bg font-sans"/);
  assert.match(login, /data-klassio-login/);
  assert.match(login, /bg-surface-card rounded-2xl/);
  assert.match(login, /bg-accent hover:bg-accent-hover/);
  assert.doesNotMatch(login, /bg-slate-950|bg-indigo-|blur-3xl|shadow-indigo/);
  for (const id of ['klassio-login-email', 'klassio-login-code', 'klassio-login-access']) {
    assert.ok(login.includes('htmlFor="' + id + '"'));
    assert.ok(login.includes('id="' + id + '"'));
  }
  assert.match(login, /requestEmailCode/);
  assert.match(login, /verifyEmailCode/);
  assert.match(login, /verifyAccessCode/);
});

test('release notice stays compact at the bottom right and supports explicit dismissal', () => {
  assert.match(prompt, /fixed right-3 bottom-/);
  assert.match(prompt, /max-w-\[340px\]/);
  assert.doesNotMatch(prompt, /inset-x-3|shadow-2xl|mx-auto/);
  assert.match(prompt, /aria-label="Update-Hinweis schließen"/);
  assert.match(prompt, /onClick=\{\(\) => setDismissed\(true\)\}/);
  assert.match(app, /<AccessGate onSuccess=\{handleLoginSuccess\} \/>\s*<ReleaseUpdateNotice \/>/);
});
