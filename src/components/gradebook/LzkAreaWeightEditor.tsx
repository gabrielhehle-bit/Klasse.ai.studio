import { useId, useState } from 'react';
import { Plus, X } from 'lucide-react';
import { cleanLzkArea, lzkAreaKey, type LzkAreaWeight } from '../../lib/lzkAreas';

export default function LzkAreaWeightEditor({ subject, areas, suggestions, onChange, initiallyOpen = false }: {
  subject: string;
  areas: LzkAreaWeight[];
  suggestions: string[];
  initiallyOpen?: boolean;
  onChange: (areas: LzkAreaWeight[]) => void;
}) {
  const nameId = useId();
  const [name, setName] = useState('');
  const [showAdd, setShowAdd] = useState(initiallyOpen);
  const [issue, setIssue] = useState('');
  const [lastAddedArea, setLastAddedArea] = useState('');
  const keys = new Set(areas.map(row => lzkAreaKey(row.area)));
  const available = [...new Map(suggestions.map(area => [lzkAreaKey(area), area])).values()]
    .filter(area => !keys.has(lzkAreaKey(area)));

  const add = (input: string) => {
    const area = cleanLzkArea(input);
    if (!area || keys.has(lzkAreaKey(area))) {
      setIssue(area ? 'Dieser Teilbereich ist bereits hinzugefügt.' : 'Gib dem Teilbereich einen Namen.');
      return;
    }
    onChange([...areas, { area, weight: 0 }]);
    setLastAddedArea(area);
    setName('');
    setIssue('');
    setShowAdd(false);
  };

  return (
    <section className="mb-5 rounded-2xl border border-emerald-200 bg-emerald-50/40 p-3 sm:p-4"
      aria-label={`LZK-Teilbereiche in ${subject}`}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <h5 className="text-base font-bold text-slate-900">LZK-Teilbereiche</h5>
          <p className="mt-1 text-sm text-slate-700">Wähle einen Vorschlag oder gib einen eigenen Namen ein. Mit einem eigenen Gewicht fließt der Teilbereich direkt in den Fachstand ein. Bei 0 % zählen seine Tests zu den übrigen LZK.</p>
        </div>
        <button type="button" aria-expanded={showAdd} aria-controls={showAdd ? `${nameId}-form` : undefined} onClick={() => { setShowAdd(!showAdd); setIssue(''); }}
          className="inline-flex min-h-11 items-center gap-2 rounded-xl border border-emerald-300 bg-white px-3 text-sm font-bold text-emerald-900 hover:bg-emerald-100">
          <Plus size={16} aria-hidden="true" /> Teilbereich hinzufügen
        </button>
      </div>
      {showAdd && <form id={`${nameId}-form`} className="mt-3 space-y-3 rounded-xl border border-emerald-100 bg-white p-3" onSubmit={event => {
        event.preventDefault();
        add(name);
      }}>
        {available.length > 0 && <div className="flex flex-wrap gap-2" aria-label="Vorgeschlagene Teilbereiche" role="group">
          {available.map((area, index) => <button key={area} type="button" autoFocus={initiallyOpen && index === 0} onClick={() => add(area)}
            className="min-h-10 rounded-lg border border-slate-200 px-3 text-sm font-semibold text-slate-700 hover:bg-emerald-50">{area}</button>)}
        </div>}
        <label htmlFor={nameId} className="block text-sm font-semibold text-slate-800">Eigener Teilbereich</label>
        <div className="flex flex-wrap gap-2">
          <input id={nameId} autoFocus={initiallyOpen && available.length === 0} value={name} onChange={event => { setName(event.target.value); setIssue(''); }} maxLength={100}
            className="input-field min-h-11 min-w-0 flex-1" />
          <button type="submit" className="min-h-11 rounded-lg bg-emerald-700 px-3 text-sm font-semibold text-white">Hinzufügen</button>
        </div>
        {issue && <p role="alert" className="text-sm text-rose-800">{issue}</p>}
      </form>}
      {areas.length > 0 && <ul className="mt-3 space-y-2">
        {areas.map((row, index) => <li key={lzkAreaKey(row.area)}
          className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-emerald-100 bg-white px-3 py-2">
          <span className="min-w-0 flex-1 break-words text-sm font-bold text-slate-900">{row.area}</span>
          <label className="flex items-center gap-2 text-sm text-slate-700">
            <span className="sr-only">{row.area} in {subject} gewichten</span>
            <input type="number" min={0} max={100} step={1} autoFocus={lastAddedArea === row.area} value={row.weight}
              onFocus={event => event.currentTarget.select()}
              onChange={event => {
                const weight = Math.max(0, Math.min(100, Math.trunc(Number(event.target.value))));
                onChange(areas.map((entry, i) => i === index ? { ...entry, weight } : entry));
              }} className="input-field min-h-11 w-20 text-center font-bold" />
            <span aria-hidden="true">%</span>
          </label>
          <button type="button" aria-label={`${row.area} aus der Gewichtung entfernen`}
            title="Aus der Gewichtung entfernen" onClick={() => onChange(areas.filter((_, i) => i !== index))}
            className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-lg border border-slate-200 text-slate-600 hover:bg-slate-100">
            <X size={16} aria-hidden="true" />
          </button>
        </li>)}
      </ul>}
    </section>
  );
}
