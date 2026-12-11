import React, { useMemo } from 'react';
import { useApp } from '../context/AppContext';
import { getStudentPerformanceSummary } from '../lib/statisticsMetrics';
import { getStudentAttendanceSummary, getStudentNotes } from '../lib/studentMetrics';

/** A compact, neutral documentation snapshot; missing notes are not a risk diagnosis. */
export default function KlassenUeberblick() {
  const { app, setPage } = useApp();
  const stats = useMemo(() => {
    const children = app.schueler || [];
    const subjects = app.faecher || Object.keys(app.notenMeta || {});
    const rows = children.map(child => {
      const grades = (['1', '2'] as const).some(semester =>
        getStudentPerformanceSummary(app, child.id, subjects, semester).hasData
      );
      const attendance = getStudentAttendanceSummary(app, child.id).hasData;
      const notes = getStudentNotes(app, child.id).length;
      const diagnostics = (app.diagnostikErhebungen || []).some(item => item.schuelerId === child.id)
        || (app.diagnosticResults || []).some(item => item.studentId === child.id);
      return { id: child.id, label: child.vorname + ' ' + child.nachname, grades, attendance, notes, diagnostics };
    });
    return {
      total: rows.length, rows,
      grades: rows.filter(row => row.grades).length,
      attendance: rows.filter(row => row.attendance).length,
      notes: rows.filter(row => row.notes > 0).length,
      diagnostics: rows.filter(row => row.diagnostics).length,
    };
  }, [app]);
  if (!stats.total) return null;
  return (
    <details className="rounded-2xl border border-[var(--border)] bg-[var(--surface)] p-4 print:hidden"
      data-testid="dashboard-klassenueberblick">
      <summary className="cursor-pointer text-sm font-semibold text-[var(--text)]">
        Klassenüberblick · {stats.total} Kinder
        <span className="ml-2 text-xs font-medium text-[var(--text3)]">Dokumentation & Lernstand ansehen</span>
      </summary>
      <p className="mt-2 text-xs text-[var(--text2)]">
        Datenstand dieser Klasse, keine Bewertung der Kinder. Ohne Einträge wird keine Auffälligkeit abgeleitet.
      </p>
      <div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-4">
        {[
          ['Leistungen', stats.grades], ['Anwesenheit', stats.attendance],
          ['Beobachtungen', stats.notes], ['Diagnostik', stats.diagnostics],
        ].map(([label, count]) => <div key={label} className="rounded-xl border border-[var(--border)] bg-[var(--surface2)] p-3">
          <span className="block text-xs font-semibold text-[var(--text2)]">{label}</span>
          <strong className="text-base text-[var(--text)]">{count} / {stats.total}</strong>
          <span className="block text-[11px] text-[var(--text3)]">Kinder mit Daten</span>
        </div>)}
      </div>
      <div className="mt-3 flex flex-wrap gap-2">
        <button type="button" onClick={() => setPage('schueler')}
          className="min-h-11 rounded-lg border border-[var(--border)] px-3 py-2 text-sm font-medium text-[var(--text)] hover:bg-[var(--surface2)] focus-visible:ring-2 focus-visible:ring-[var(--accent)]">Klassenliste öffnen</button>
        <button type="button" onClick={() => setPage('noten')}
          className="min-h-11 rounded-lg border border-[var(--border)] px-3 py-2 text-sm font-medium text-[var(--text)] hover:bg-[var(--surface2)] focus-visible:ring-2 focus-visible:ring-[var(--accent)]">Zur Notenmappe</button>
        <button type="button" onClick={() => setPage('antolin')}
          className="min-h-11 rounded-lg border border-[var(--border)] px-3 py-2 text-sm font-medium text-[var(--text)] hover:bg-[var(--surface2)] focus-visible:ring-2 focus-visible:ring-[var(--accent)]">Antolin-Klassenberichte</button>
        <button type="button" onClick={() => setPage('dossier')}
          className="min-h-11 rounded-lg border border-[var(--border)] px-3 py-2 text-sm font-medium text-[var(--text)] hover:bg-[var(--surface2)] focus-visible:ring-2 focus-visible:ring-[var(--accent)]">Schülerdossier</button>
      </div>
    </details>
  );
}