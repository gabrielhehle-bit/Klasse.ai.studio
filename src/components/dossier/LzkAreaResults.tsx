import { useApp } from '../../context/AppContext';
import { getLzkAreaRows } from '../../lib/assessmentAreas';
import { getLzkAreas, lzkAreaKey } from '../../lib/lzkAreas';

const formatPercent = (percent: number) => `${percent.toLocaleString('de-AT', { maximumFractionDigits: 1 })} %`;

export default function LzkAreaResults({ studentId, subject, semester = '1' }: { studentId: string; subject?: string; semester?: string }) {
  const { app } = useApp();
  const rows = getLzkAreaRows(app, studentId, subject, semester);
  const groups = new Map<string, { fach: string; area: string; rows: typeof rows }>();
  for (const fach of subject ? [subject] : new Set(rows.map(row => row.fach))) {
    for (const { area } of getLzkAreas(app, fach)) {
      groups.set(JSON.stringify([fach, lzkAreaKey(area)]), { fach, area, rows: [] });
    }
  }
  for (const row of rows) {
    groups.get(JSON.stringify([row.fach, lzkAreaKey(row.area)]))?.rows.push(row);
  }
  if (!groups.size) return null;

  return <section data-lzk-area-results className="space-y-4 rounded-2xl border border-slate-200 bg-white p-3 sm:p-4">
    <div>
      <h3 className="text-base font-bold text-slate-900">Lernzielkontrollen nach Teilbereich</h3>
      <p className="mt-1 text-sm text-slate-600">Die Balken zeigen den mittleren erreichten Anteil der bewerteten LZK. Jede bewertete LZK zählt hier gleich viel.</p>
    </div>
    <ul className="space-y-3">
      {[...groups].map(([key, group]) => {
        const values = group.rows.flatMap(row => row.percent === null ? [] : [row.percent]);
        const average = values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;
        return <li key={key} className="rounded-xl border border-slate-200 bg-slate-50 p-3">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <h4 className="break-words text-sm font-bold text-slate-900">{subject ? group.area : `${group.fach} · ${group.area}`}</h4>
            <p className="text-sm font-bold tabular-nums text-slate-800">{average === null ? 'Noch keine bewertete LZK' : formatPercent(average)}</p>
          </div>
          {average !== null && <div role="meter" aria-label={`Durchschnitt in ${group.area}`}
            aria-valuemin={0} aria-valuemax={100} aria-valuenow={Number(average.toFixed(1))} aria-valuetext={formatPercent(average)}
            className="mt-2 h-3 overflow-hidden rounded-full bg-slate-200">
            <div className="h-full rounded-full bg-teal-700" style={{ width: `${average}%` }} />
          </div>}
          {group.rows.length > 0 && <details className="mt-2">
            <summary className="cursor-pointer rounded text-sm font-semibold text-slate-700 focus-visible:outline focus-visible:outline-2 focus-visible:outline-emerald-600">
              {values.length} von {group.rows.length} LZK bewertet · Ergebnisse anzeigen
            </summary>
            <ul className="mt-2 space-y-1">
              {group.rows.map(row => <li key={row.index} className="flex flex-wrap justify-between gap-2 rounded-lg bg-white p-2 text-sm text-slate-700">
                <span>{row.label}{row.date ? ` · ${row.date}` : ''}</span>
                <strong className="tabular-nums">{row.display}</strong>
              </li>)}
            </ul>
          </details>}
        </li>;
      })}
    </ul>
  </section>;
}
