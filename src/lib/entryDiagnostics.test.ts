import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildEntryDiagnostic } from './entryDiagnostics.js';

test('entry diagnostics include only the explicitly allowed technical fields', () => {
  const input = {
    stage: 'vault-data' as const, failed: true, online: true, secureContext: true,
    webCrypto: true, build: 'a'.repeat(40),
    email: 'teacher@example.test', password: 'SECRET', rawError: 'student name', recovery: 'private code',
  };
  const result = JSON.parse(buildEntryDiagnostic(input));
  assert.deepEqual(result, {
    schema: 'klassio-entry-diagnostic-v1', stage: 'vault-data', problem: true,
    browserOnlineHint: true, secureContext: true, webCryptoAvailable: true, build: 'a'.repeat(12),
  });
});

test('unexpected stage and build are never copied into diagnostics', () => {
  const result = JSON.parse(buildEntryDiagnostic({
    stage: 'sensitive data' as never, failed: false, online: false, secureContext: false,
    webCrypto: false, build: 'teacher@example.test',
  }));
  assert.equal(result.stage, 'unknown');
  assert.equal(result.build, 'unknown');
});

test('diagnostic report is user initiated and never automatically transferred', () => {
  const component = readFileSync('src/components/EntrySupport.tsx', 'utf8');
  assert.match(component, /onClick=\{create\}/);
  assert.match(component, /navigator\.clipboard\.writeText\(report\)/);
  assert.match(component, /readOnly value=\{report\}/);
  assert.doesNotMatch(component, /fetch\(|sendBeacon|localStorage|sessionStorage|document\.cookie|navigator\.userAgent/);
  const gate = readFileSync('src/components/VaultGate.tsx', 'utf8');
  const login = readFileSync('src/components/AccessGate.tsx', 'utf8');
  assert.match(gate, /<EntrySupport stage=/);
  assert.match(login, /<EntrySupport stage=/);
  assert.match(gate, /setStage\('vault-data'\);\s*const success = await unlockAppVault\(vaultKey\)/);
  assert.match(gate, /gateState === 'unlocked' && isVaultUnlocked && isAppHydrated/);
});

test('cloud vault browser test depends on existing-record state, not welcome wording', () => {
  const gate = readFileSync('src/components/VaultGate.tsx', 'utf8');
  const browserTest = readFileSync('scripts/account-sync-browser-e2e.mjs', 'utf8');
  assert.match(gate, /\{loadedVaultFromAccount && \(\s*<div data-testid="vault-account-record-found"/);
  assert.match(browserTest, /querySelector\("\[data-testid=vault-account-record-found\]"\)/);
  assert.match(browserTest, /querySelector\("#vault-unlock-password"\)/);
  assert.match(browserTest, /!document\.querySelector\("#vault-new-password"\)/);
  assert.doesNotMatch(browserTest, /innerText\.includes\("Deine Daten sind da\."\)/);
});
