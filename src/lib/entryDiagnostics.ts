// Deliberate allowlist: no account identifiers, URLs, credentials, raw errors,
// browser fingerprint, storage contents, class records or analytics events.
export const ENTRY_STAGES = {
  'login-status': 'Anmeldemöglichkeiten werden geprüft …',
  'login-email': 'Anmeldecode wird angefordert …',
  'login-verify': 'E-Mail-Anmeldecode wird geprüft …',
  'login-access': 'Zugangscode wird geprüft …',
  'vault-record': 'Lokaler Tresor wird gesucht …',
  'vault-account': 'Verschlüsselter Konto-Tresor wird geprüft …',
  'vault-trusted': 'Gerätevertrauen wird geprüft …',
  'vault-password': 'Tresor-Passwort wird geprüft …',
  'vault-recovery': 'Wiederherstellungscode wird geprüft …',
  'vault-create': 'Tresor-Schlüssel wird vorbereitet …',
  'vault-save': 'Tresor-Einrichtung wird gespeichert …',
  'vault-data': 'Verschlüsselte Klassendaten werden geprüft und geladen …',
} as const;
export type EntryStage = keyof typeof ENTRY_STAGES;

export function buildEntryDiagnostic(input: {
  stage: EntryStage;
  failed: boolean;
  online: boolean;
  secureContext: boolean;
  webCrypto: boolean;
  build: string;
}): string {
  const stage = Object.prototype.hasOwnProperty.call(ENTRY_STAGES, input.stage)
    ? input.stage : 'unknown';
  return JSON.stringify({
    schema: 'klassio-entry-diagnostic-v1',
    stage,
    problem: input.failed === true,
    browserOnlineHint: input.online === true,
    secureContext: input.secureContext === true,
    webCryptoAvailable: input.webCrypto === true,
    build: typeof input.build === 'string' && /^[a-f0-9]{40}$/.test(input.build) ? input.build.slice(0, 12) : 'unknown',
  }, null, 2);
}
