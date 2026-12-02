# Lernarena – Entwicklungsentwurf
- Ein zentraler Einstieg im Lehrer-Cockpit; keine täglichen Einstellungsdialoge.
- Klassenlokale, in boardSettings abgelegte Grundeinstellungen (Schulstufe, Rundenlänge, Buchstaben, Sternanzeige). Keine personenbezogenen Schülerdaten.
- Start: Fachkachel, anschließend Spiel und direkt sichtbare Stufenbuttons. Zurück zum Fach ohne neue Einrichtung.
- Erster vertikaler Schnitt: lokale Aufgaben für alle vier Schulstufen; kein externer KI-Aufruf. Bestehende Spezialwerkzeuge bleiben unverändert.
- Abnahme vor Freigabe: Lehrplanabgleich Österreich, fachliche Stichproben je Spiel und Niveau, tatsächliche Browser- und Touchprüfung in kleinen/großen Tafelflächen, Persistenz über Klassenwechsel/Seitenwechsel/Neuladen/Vault-Sync; vollständige Tests, TypeScript und Build. Einzigartige Optionen allein beweisen keine fachliche Eindeutigkeit.
- Offene Weiterentwicklung: feingranulare Lernstofffreigaben je Spiel, größere fachlich geprüfte Wortbank nach tatsächlich eingeführten Graphemen, Wort-Bild-Zuordnungen und Leseverständnis, weiter differenzierte Deutschspiele, Zuordnen/Sortieren/Memory, bestehende Spezialwerkzeuge aus der Arena starten, Vorschläge aus Wochenplanung. Erst nach geprüfter Migration bestehende Katalogkarten zusammenlegen.

## Zweite Prüfung
- Separater Zahlenraum-Deckel je Klassenprofil, Spiel-Freigaben über zweite Einstellungsseite, alte Profile normalisieren.
- Zahlenfolgen mit verschiedenen Schrittweiten, Division erst ab mittlerem Niveau, Groß-/Kleinbuchstaben und Silben-Enden; Wiederholungen möglichst vermeiden. Schutz vor doppelter Sternvergabe und schnellem Weiterklicken per synchronen Sperren; Katalog- und Favoritentests für das neue Widget ergänzt.
- Zusätzliche Tests prüfen Rechenrichtigkeit, Zahlenraumgrenzen, Spielefreigaben und Wiederholungen. Noch nicht ausgeführt.
- Offene Grenzen: kleine Wort-/Satzdatenbanken, keine vollständige Lehrplanabdeckung, keine Integration der bestehenden Spezialwerkzeuge, tatsächliche Browser- und Sync-Prüfung ausstehend.

## Dritte Prüfung
- CI des vorherigen Commits: zwei konkrete Katalogtest-Fehler (Inventar und Reihenfolge) und Browser-Timeout bei der erwarteten Anzahl der Favoriten. Katalogreihenfolge wiederhergestellt, Inventar-/Favoritenprüfung gezielt aktualisiert; erneute Ausführung erforderlich.
- Echte visuelle Zahlenhäuser und strukturierte Plättchenhilfe bis 10; zusätzliche Rechtschreibvarianten für Klasse 2–4. Zahlenfolgen als gleichmäßige Folge formuliert.
- Separat noch offen: Browser-Routine-Timeout beim bestehenden Widget dienste; Ursache nicht belegt. Keine Freigabe ohne weitere Abnahme.

- Gezielter Chrome-Ablauf für Lernarena ergänzt: Einrichtung, Fachwahl, Zahlenhaus, eindeutige Lösung, Fehlversuch, Sterne, Geometrie, Schließen/Wiederöffnen. Noch kein erfolgreicher Ausführungsnachweis. Wiederholungslogik auch bei erschöpfter Aufgabenbank verbessert.
