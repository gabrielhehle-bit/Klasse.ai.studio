/** Curated user-facing notes shipped in this bundle, never read from a newer server release.
 * Release authors: update this manifest when user-visible changes are shipped.
 * Older bundles retain their own notes. Do not invent a release date or claim that an undocumented build is covered.
 */
export const RELEASE_NOTES = {
  date: '30.11.2026',
  title: 'Konto, Tresor und Einstieg',
  items: [
    { title: 'Meine Geräte', description: 'Unter Konto & Schulmail siehst du angemeldete Browser-Sitzungen, gemeldete Abgleiche und den lokalen Vertrauensstatus.' },
    { title: 'Verständlicher Start', description: 'Die Anmeldung zeigt die tatsächlichen Schritte bis zum Laden deiner Klassen an.' },
    { title: 'Was ist neu?', description: 'Die dokumentierten Verbesserungen sind jederzeit im Profil nachlesbar.' },
    { title: 'Tresor und Hilfe', description: 'Klarere Passwort- und Wiederherstellungshinweise sowie eine freiwillige technische Fehlerdiagnose ohne Schülerdaten oder Zugangsdaten.' },
    { title: 'Ruhigere Oberfläche', description: 'Einheitliches Login-Design und ein kleiner, schließbarer Update-Hinweis unten rechts.' },
  ],
} as const;
