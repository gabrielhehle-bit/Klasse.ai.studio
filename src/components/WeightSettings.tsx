
import React, { useEffect, useState } from 'react';
import { useApp } from '../context/AppContext';
import { FAECHER_ALLE, DEFAULT_GEWICHTUNG } from '../constants';
import { getAssessmentMode, getFachCfg, hasSubjectAssessmentEntries, getHomeworkGradebookSettings, getNotenLabel, getShowPointsPercent } from '../lib/GradeUtils';
import { Save, RotateCcw, AlertTriangle, Zap, BookOpen, Check, Info, FileText, CheckCircle2 } from 'lucide-react';
import { fillRemainingWeight, getWeightDraftSum, type WeightKey } from '../lib/gradebookWeightDraft';
import { getLzkAreas, lzkAreaKey, readLzkAreaWeights, type LzkAreaWeight } from '../lib/lzkAreas';
import { getLearningAreaGroups } from '../lib/learningAreaAssessmentOptions';
import LzkAreaWeightEditor from './gradebook/LzkAreaWeightEditor';

export default function WeightSettings({ onBack, initialFach, startWithNewArea = false }: {
  onBack: (result?: { subject: string; newArea?: string }) => void;
  initialFach?: string;
  startWithNewArea?: boolean;
}) {
  const { app, setApp } = useApp();
  const [localWeights, setLocalWeights] = useState({ ...app.notenGewichtung });
  // Track only changed subjects. Saving a weight draft must never overwrite
  // another subject's more recent settings or any stored assessment data.
  const [dirtySubjects, setDirtySubjects] = useState<string[]>([]);
  const [saveIssue, setSaveIssue] = useState<string | null>(null);
  const [selectedFach, setSelectedFach] = useState(() => initialFach || app.faecher?.[0] || 'Deutsch');
  const [showAllFaecher, setShowAllFaecher] = useState(false);
  const [hueSettingsFach, setHueSettingsFach] = useState(() => initialFach || app.faecher?.[0] || 'Deutsch');

  useEffect(() => {
    // Falls die Klasse während dieser Ansicht wechselt, niemals alte Entwürfe in die neue Klasse speichern.
    setLocalWeights({ ...app.notenGewichtung });
    setDirtySubjects([]);
    setSaveIssue(null);
    setSelectedFach(initialFach || app.faecher?.[0] || 'Deutsch');
    setHueSettingsFach(initialFach || app.faecher?.[0] || 'Deutsch');
    setShowAllFaecher(false);
  }, [app.activeClassId]);

  const getWeight = (fach: string) => {
    return localWeights[fach] || DEFAULT_GEWICHTUNG[fach] || DEFAULT_GEWICHTUNG['Deutsch'];
  };

  const updateWeight = (fach: string, field: string, value: number) => {
    const current = { ...getWeight(fach) };
    current[field] = value;
    setLocalWeights(prev => ({ ...prev, [fach]: current }));
    setDirtySubjects(prev => prev.includes(fach) ? prev : [...prev, fach]);
    setSaveIssue(null);
  };

  const addRemainingToCategory = (fach: string, target: WeightKey) => {
    const updated = fillRemainingWeight(getWeight(fach), target);
    if (!updated) return;
    setLocalWeights(prev => ({ ...prev, [fach]: updated }));
    setDirtySubjects(prev => prev.includes(fach) ? prev : [...prev, fach]);
    setSaveIssue(null);
  };

  const updateAreaWeights = (fach: string, lzkAreas: LzkAreaWeight[]) => {
    const current = getWeight(fach);
    setLocalWeights(prev => ({ ...prev, [fach]: { ...current, lzkAreas } }));
    setDirtySubjects(prev => prev.includes(fach) ? prev : [...prev, fach]);
    setSaveIssue(null);
  };

  const updateSACount = (fach: string, count: number) => {
    setApp(prev => {
      const nm = { ...(prev.notenMeta || {}) };
      const currentFach = { ...(nm[fach] || {}) };
      return {
        ...prev,
        notenMeta: {
          ...nm,
          [fach]: {
            ...currentFach,
            saCount: count
          }
        }
      };
    });
  };

  const handleModeChange = (fach: string, newMode: 'grades' | 'percent' | 'points') => {
    const currentMode = app.notenMeta?.[fach]?.assessmentMode || 'grades';
    if (currentMode === newMode) return;

    if (hasSubjectAssessmentEntries(app, fach)) {
      window.alert(`Für "${fach}" sind bereits Noten, Punkte oder Mitarbeitwerte gespeichert. Die Bewertungsart bleibt unverändert, damit aus einer Note 2 nicht versehentlich 2 Punkte werden. Eine spätere Umstellung benötigt eine ausdrückliche Datenmigration.`);
      return;
    }

    setApp(prev => {
      const nm = { ...(prev.notenMeta || {}) };
      const currentFach = { ...(nm[fach] || {}) };
      const nextMeta: Record<string, any> = {
        ...nm,
        [fach]: {
          ...currentFach,
          assessmentMode: newMode
        }
      };

      if (nextMeta.syncWpDeutschMath && (fach === 'Deutsch' || fach === 'Mathematik')) {
        const otherFach = fach === 'Deutsch' ? 'Mathematik' : 'Deutsch';
        const otherMode = getAssessmentMode(prev, otherFach);
        if (otherMode !== newMode) {
          nextMeta.syncWpDeutschMath = false;
        }
      }

      return {
        ...prev,
        notenMeta: nextMeta
      };
    });
  };

  const updateSubjectLabel = (fach: string, key: string, label: string) => {
    setApp(prev => {
      const nm = { ...(prev.notenMeta || {}) };
      const currentFach = { ...(nm[fach] || {}) };
      const currentLabels = { ...(currentFach.labels || {}) };
      return {
        ...prev,
        notenMeta: {
          ...nm,
          [fach]: {
            ...currentFach,
            labels: {
              ...currentLabels,
              [key]: label
            }
          }
        }
      };
    });
  };

  const calculateSum = (fach: string) => getWeightDraftSum(getWeight(fach));

  const handleSaveAll = () => {
    // Only edited subjects need validation: other subjects may intentionally
    // retain older settings. Never replace the complete weight map.
    const invalidFaecher = dirtySubjects.filter(f => calculateSum(f) !== 100);
    if (invalidFaecher.length > 0) {
      const first = invalidFaecher[0];
      const sum = calculateSum(first);
      setSelectedFach(first);
      setShowAllFaecher(false);
      setSaveIssue(`„${first}“ hat ${sum} % statt 100 %. ${sum < 100 ? `Es fehlen ${100 - sum} %.` : `Es sind ${sum - 100} % zu viel.`} Bitte korrigiere die Gewichtung.`);
      return;
    }
    setSaveIssue(null);
    if (dirtySubjects.length > 0) {
      setApp(prev => ({
        ...prev,
        notenGewichtung: {
          ...(prev.notenGewichtung || {}),
          ...Object.fromEntries(dirtySubjects.map(fach => [fach, localWeights[fach]])),
        },
      }));
    }
    const previousKeys = new Set(getLzkAreas(app, effectiveSelectedFach).map(row => lzkAreaKey(row.area)));
    const newAreas = startWithNewArea ? readLzkAreaWeights(getWeight(effectiveSelectedFach).lzkAreas)
      .filter(row => !previousKeys.has(lzkAreaKey(row.area))) : [];
    onBack({ subject: effectiveSelectedFach, newArea: newAreas.length === 1 ? newAreas[0].area : undefined });
  };

  const autoDistributeEvenly = (fach: string) => {
    const fields = [
      { key: 'sa', show: fach === 'Deutsch' || fach === 'Mathematik' || (getWeight(fach).sa || 0) > 0 },
      { key: 'lzk', show: true },
      { key: 'wp', show: true },
      { key: 'hue', show: true },
      { key: 'obj', show: true },
      { key: 'mi', show: true }
    ].filter(f => f.show);

    const areaWeights = readLzkAreaWeights(getWeight(fach).lzkAreas);
    const count = fields.length + areaWeights.length;
    if (count === 0) return;

    const baseShare = Math.floor(100 / count);
    const remainder = 100 % count;

    // Build standard multi-factor distribution beautifully
    const newWeightsForFach = { ...getWeight(fach) };
    
    // reset other unused fields if any
    newWeightsForFach.sa = 0;
    newWeightsForFach.lzk = 0;
    newWeightsForFach.wp = 0;
    newWeightsForFach.hue = 0;
    newWeightsForFach.obj = 0;
    newWeightsForFach.mi = 0;

    fields.forEach((field, idx) => {
      const extra = idx < remainder ? 1 : 0;
      newWeightsForFach[field.key] = baseShare + extra;
    });

    if (areaWeights.length) {
      newWeightsForFach.lzkAreas = areaWeights.map((row, index) => ({
        ...row, weight: baseShare + (fields.length + index < remainder ? 1 : 0),
      }));
    }

    setLocalWeights(prev => ({ ...prev, [fach]: newWeightsForFach }));
    setDirtySubjects(prev => prev.includes(fach) ? prev : [...prev, fach]);
    setSaveIssue(null);
  };

  const resetAllWeights = () => {
    if (confirm('Möchtest du wirklich alle Fächer-Gewichtungen auf ihre Standardwerte zurücksetzen?')) {
      const resetObj: any = {};
      activeFaecher.forEach(fach => {
        const areas = readLzkAreaWeights(getWeight(fach).lzkAreas);
        resetObj[fach] = {
          ...(DEFAULT_GEWICHTUNG[fach] || DEFAULT_GEWICHTUNG['Deutsch']),
          ...(areas.length ? { lzkAreas: areas.map(row => ({ ...row, weight: 0 })) } : {}),
        };
      });
      setLocalWeights(prev => ({ ...prev, ...resetObj }));
      setDirtySubjects(prev => [...new Set([...prev, ...activeFaecher])]);
      setSaveIssue(null);
    }
  };

  const symbols = {
    plus: { icon: '➕', label: 'Pluspunkte', color: 'text-orange-600', bg: 'bg-orange-100' },
    star: { icon: '⭐', label: 'Sterne', color: 'text-yellow-600', bg: 'bg-yellow-100' },
    marble: { icon: '🔮', label: 'Murmeln', color: 'text-purple-600', bg: 'bg-purple-100' },
    diamond: { icon: '💎', label: 'Diamanten', color: 'text-blue-600', bg: 'bg-blue-100' },
    trophy: { icon: '🏆', label: 'Pokale', color: 'text-amber-600', bg: 'bg-amber-100' }
  };

  const activeFaecher = (app.faecher && app.faecher.length > 0 ? app.faecher : FAECHER_ALLE).filter(f => app.fachConfig?.[f]?.unterrichtet !== false);
  const effectiveSelectedFach = activeFaecher.includes(selectedFach) ? selectedFach : (activeFaecher[0] || 'Deutsch');
  const hueEligibleFaecher = activeFaecher.filter(f => ['deutsch', 'mathematik', 'mathe', 'sachunterricht'].some(key => f.toLowerCase().includes(key)));
  const effectiveHueFach = hueEligibleFaecher.includes(hueSettingsFach)
    ? hueSettingsFach
    : (hueEligibleFaecher[0] || activeFaecher[0] || 'Deutsch');
  const homeworkSettings = getHomeworkGradebookSettings(app, effectiveHueFach);
  const wpSyncCompatible =
    getAssessmentMode(app, 'Deutsch') === getAssessmentMode(app, 'Mathematik');

  useEffect(() => {
    if (hueEligibleFaecher.length > 0 && !hueEligibleFaecher.includes(hueSettingsFach)) {
      setHueSettingsFach(hueEligibleFaecher[0]);
    }
  }, [app.activeClassId, app.faecher, hueSettingsFach]);

  const updateHomeworkMeta = (patch: Record<string, any>) => {
    setApp(prev => ({
      ...prev,
      notenMeta: {
        ...(prev.notenMeta || {}),
        [effectiveHueFach]: {
          ...(prev.notenMeta?.[effectiveHueFach] || {}),
          ...patch,
        },
      },
    }));
  };
  

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-slate-200 bg-white px-4 py-3 print:hidden">
        <div className="flex flex-wrap items-center gap-2">
          <label htmlFor="weight-subject" className="text-sm font-bold text-slate-800">Gewichtung für</label>
          <select id="weight-subject" value={effectiveSelectedFach} onChange={event => { setSelectedFach(event.target.value); setHueSettingsFach(event.target.value); }}
            className="rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-sm font-semibold text-slate-800">
            {activeFaecher.map(fach => <option key={fach} value={fach}>{fach}</option>)}
          </select>
        </div>
        <button type="button" onClick={() => setShowAllFaecher(value => !value)} aria-pressed={showAllFaecher}
          className="rounded-xl border border-slate-200 px-3 py-2 text-xs font-bold text-slate-700 hover:bg-slate-50">
          {showAllFaecher ? 'Nur ausgewähltes Fach' : 'Alle Fächer vergleichen'}
        </button>
      </div>

      <div className="sticky top-0 z-10 flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-slate-200 bg-white p-3 shadow-sm">
        <div>
          <p className="text-sm font-bold text-slate-900">Gewichtung bearbeiten · {effectiveSelectedFach}</p>
          <p className="text-sm text-slate-600">Die Anteile eines Fachs ergeben zusammen 100 %.</p>
          <details className="mt-1 text-sm text-slate-600">
            <summary className="cursor-pointer font-semibold">Wie berechnet KLASSIO den Stand?</summary>
            <p className="mt-1 max-w-prose">Bereiche mit Bewertungen teilen sich das wirksame Gewicht. Für gemischte Eingaben gilt die rechnerische Skala Note 1 = 100 %, 2 = 80 %, 3 = 60 %, 4 = 40 %, 5 = 20 %.</p>
          </details>
          {dirtySubjects.length > 0 && <p data-weight-unsaved-drafts className="text-sm font-semibold text-amber-800">Noch nicht gespeichert: {dirtySubjects.join(', ')}</p>}
          {saveIssue && <p role="alert" data-weight-save-issue className="mt-1 text-sm font-semibold text-rose-800">{saveIssue}</p>}
        </div>
        <div className="flex gap-2 shrink-0">
          <button type="button" onClick={() => onBack()} className="px-4 py-2 hover:bg-slate-50 border border-slate-250/70 text-slate-650 font-bold text-[0.75rem] leading-tight uppercase tracking-wider rounded-xl transition-all cursor-pointer">Abbrechen</button>
          <button onClick={handleSaveAll} className="px-5 py-2 bg-emerald-600 hover:bg-emerald-700 text-white font-black text-[0.75rem] leading-tight uppercase tracking-wider rounded-xl transition-all flex items-center gap-2 cursor-pointer shadow-md shadow-emerald-600/10 active:scale-95">
            <Save size={13} /> Speichern
          </button>
        </div>
      </div>

      <div className={showAllFaecher ? 'grid grid-cols-1 gap-4 md:grid-cols-2' : 'grid grid-cols-1 gap-4'}>
        {(showAllFaecher ? activeFaecher : activeFaecher.filter(fach => fach === effectiveSelectedFach)).map(fach => {
          const w = getWeight(fach);
          const sum = calculateSum(fach);
          const settings = getFachCfg(app, fach);
          const areas = readLzkAreaWeights(w.lzkAreas);
          const suggestions = [...getLearningAreaGroups(fach).map(group => group.area), ...getLzkAreas(app, fach).map(row => row.area)];
          const currentMode = app.notenMeta?.[fach]?.assessmentMode || 'grades';
          const visualSegments = [
            { key: 'sa', label: 'Schularbeiten', value: w.sa || 0, color: 'bg-blue-500' },
            { key: 'lzk', label: areas.length ? 'Übrige LZK' : 'Lernzielkontrollen', value: w.lzk || 0, color: 'bg-emerald-500' },
            ...areas.map(row => ({ key: `lzk:${row.area}`, label: row.area, value: row.weight, color: 'bg-teal-700' })),
            { key: 'wp', label: 'Wochenplan', value: w.wp || 0, color: 'bg-violet-500' },
            { key: 'hue', label: 'Hausübung', value: w.hue || 0, color: 'bg-amber-500' },
            { key: 'obj', label: 'Aufgaben', value: w.obj || 0, color: 'bg-cyan-500' },
            { key: 'mi', label: 'Mitarbeit', value: w.mi || 0, color: 'bg-rose-500' },
          ].filter(segment => segment.value > 0);

          return (
            <div key={fach} className="bg-white p-5 rounded-3xl border border-slate-200/80 shadow-sm relative transition-all hover:shadow-md">
              <div className="flex justify-between items-center mb-3 flex-wrap gap-2">
                <div className="flex items-center gap-1.5 flex-wrap">
                  <h4 className="font-extrabold text-[0.875rem] text-slate-800">{fach}</h4>
                  {dirtySubjects.includes(fach) && <span className="text-[0.625rem] font-semibold text-amber-800">Ungespeichert</span>}
                  <button
                    type="button"
                    onClick={() => autoDistributeEvenly(fach)}
                    className="px-2 py-0.5 text-[0.5625rem] font-black uppercase tracking-wider text-indigo-750 hover:text-indigo-900 bg-indigo-50 hover:bg-indigo-100 border border-indigo-200/50 rounded-lg transition-all active:scale-95 cursor-pointer flex items-center gap-0.5"
                    title="Verteilt die 100% gleichmäßig auf die aktiven Bereiche dieses Fachs"
                  >
                    <Zap size={10} className="text-indigo-600 animate-pulse" />
                    <span>= Verteilen</span>
                  </button>
                </div>
                <div className={`px-3 py-1 rounded-full text-[0.6875rem] font-black border transition-all ${sum === 100 ? 'bg-emerald-50 text-emerald-700 border-emerald-200' : sum < 100 ? 'bg-amber-50 text-amber-700 border-amber-200' : 'bg-rose-50 text-rose-700 border-rose-200'}`}>
                  {sum === 100 ? '✓ ' : ''}{sum}%
                </div>
              </div>

              {settings.supportsLzk && !settings.miOnly && <LzkAreaWeightEditor subject={fach} areas={areas}
                initiallyOpen={startWithNewArea && fach === initialFach}
                suggestions={suggestions} onChange={rows => updateAreaWeights(fach, rows)} />}

              <div className="space-y-4">
                {[
                  { key: 'sa', label: getNotenLabel(app, fach, 'sa', 'Schularbeiten'), show: fach === 'Deutsch' || fach === 'Mathematik' || (w.sa || 0) > 0 },
                  { key: 'lzk', label: getNotenLabel(app, fach, 'lzk', 'Lernzielkontrollen'), show: true },
                  { key: 'wp', label: getNotenLabel(app, fach, 'wp', 'Wochenplan'), show: true },
                  { key: 'hue', label: getNotenLabel(app, fach, 'hue', 'Hausübung'), show: true },
                  { key: 'obj', label: getNotenLabel(app, fach, 'obj', 'Aufgaben/Objekte'), show: true },
                  { key: 'mi', label: getNotenLabel(app, fach, 'mi', 'Mitarbeit'), show: true }
                ].filter(f => f.show).map(field => (
                  <div key={field.key} className="space-y-1">
                    <div className="flex flex-wrap justify-between items-center gap-2 text-[0.6875rem] font-medium text-text-secondary">
                      {field.key === 'lzk' && areas.length > 0
                        ? <span className="text-sm font-bold text-slate-800">Übrige LZK</span>
                        : <input
                          type="text" aria-label={`Name für ${field.label} in ${fach}`}
                          className="w-40 rounded-md border border-transparent bg-transparent px-1.5 py-1 text-sm font-semibold text-slate-800 hover:border-slate-200"
                          value={field.label}
                          onChange={e => updateSubjectLabel(fach, field.key, e.target.value)}
                          placeholder="Name..."
                        />}
                      <div className="flex flex-wrap items-center gap-2">
                        {field.key === 'sa' && (
                          <div className="flex items-center gap-1 mr-2 px-2 py-1 bg-blue-50 rounded-lg">
                            <span className="text-[0.5625rem] uppercase font-black text-blue-400">Anzahl:</span>
                            <input
                              type="number" min="0" max="10"
                              className="w-8 bg-transparent border-none p-0 text-center font-bold text-blue-700 text-[0.6875rem] focus:ring-0"
                              value={app.notenMeta?.[fach]?.saCount ?? 4}
                              onChange={(e) => updateSACount(fach, parseInt(e.target.value) || 0)}
                            />
                          </div>
                        )}
                        <input
                          type="number"
                          min="0" max="100" step="1"
                          data-weight-key={field.key}
                          data-weight-subject={fach}
                          aria-label={`${field.key === 'lzk' && areas.length ? 'Übrige LZK' : field.label} in ${fach} gewichten`}
                          className="min-h-10 w-16 rounded-lg border border-slate-200 px-1 text-center text-sm font-bold text-slate-900"
                          value={w[field.key] || 0}
                          onFocus={e => e.target.select()}
                          onChange={e => updateWeight(fach, field.key, Math.min(100, Math.max(0, parseInt(e.target.value) || 0)))}
                        />
                        <span className="font-bold">%</span>
                        {sum < 100 && (
                          <button type="button"
                            onClick={() => addRemainingToCategory(fach, field.key as WeightKey)}
                            aria-label={`Fehlende ${100 - sum} Prozentpunkte zu ${field.label} in ${fach} hinzufügen`}
                            title={`Nur ${field.label} aufstocken: +${100 - sum} %, die anderen Gewichte bleiben gleich`}
                            className="min-h-9 rounded-lg border border-emerald-200 bg-emerald-50 px-2 text-[0.625rem] font-bold text-emerald-800 hover:bg-emerald-100 focus-visible:outline focus-visible:outline-2 focus-visible:outline-emerald-600">
                            +{100 - sum} % Rest
                          </button>
                        )}
                      </div>
                    </div>
                  </div>
                ))}
              </div>

              <div data-weight-distribution-preview className="mt-4 space-y-2" aria-label={`Gewichtsverteilung für ${fach}: insgesamt ${sum} Prozent`}>
                <div className="flex h-2.5 w-full overflow-hidden rounded-full bg-slate-200" role="img"
                  aria-label={`Gewichtungsverteilung: ${visualSegments.map(segment => `${segment.label} ${segment.value} Prozent`).join(', ') || 'noch keine Anteile'}; Summe ${sum} Prozent`}>
                  {visualSegments.map(segment => (
                    <div key={segment.key} className={`h-full shrink-0 ${segment.color}`}
                      style={{ width: `${segment.value}%` }} title={`${segment.label}: ${segment.value} %`} aria-hidden="true" />
                  ))}
                </div>
                <div className="flex flex-wrap gap-x-3 gap-y-1">
                  {visualSegments.map(segment => (
                    <span key={segment.key} className="inline-flex items-center gap-1 text-[0.625rem] text-slate-600">
                      <span className={`h-2 w-2 shrink-0 rounded-sm ${segment.color}`} aria-hidden="true" />
                      {segment.label} {segment.value} %
                    </span>
                  ))}
                  {sum < 100 && <span className="text-[0.625rem] font-semibold text-amber-800">{100 - sum} % noch offen</span>}
                  {sum > 100 && <span className="text-[0.625rem] font-semibold text-rose-800">{sum - 100} % zu viel</span>}
                </div>
              </div>
              <details className="mt-4 rounded-xl border border-slate-200 p-3">
                <summary className="mb-2 cursor-pointer text-sm font-bold text-slate-800">Standard-Bewertungsart für neue Einträge</summary>
              {/* Bewertungsart-Einstellung */}
              <div className="mb-4 p-3 bg-slate-50 border border-slate-200/70 rounded-2xl">
                <div className="flex items-center justify-between mb-2">
                  <span className="text-[0.6875rem] font-bold text-slate-700 uppercase tracking-wider">
                    Bewertungsart
                  </span>
                  <span className="text-[0.625rem] text-slate-400 font-medium">
                    {currentMode === 'grades' ? 'Standard-Noten 1–5' : currentMode === 'percent' ? 'Prozentwert 0–100%' : 'Punkte / Maximalpunkte'}
                  </span>
                </div>
                <div className="grid grid-cols-3 gap-1.5 bg-slate-200/70 p-1 rounded-xl">
                  <button
                    type="button"
                    onClick={() => handleModeChange(fach, 'grades')}
                    className={`py-1.5 px-2 text-[0.6875rem] sm:text-[0.75rem] font-bold rounded-lg transition-all flex items-center justify-center gap-1 cursor-pointer select-none ${
                      currentMode === 'grades'
                        ? 'bg-white text-slate-900 shadow-xs font-black'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    <span>🎯</span> Noten
                  </button>
                  <button
                    type="button"
                    onClick={() => handleModeChange(fach, 'percent')}
                    className={`py-1.5 px-2 text-[0.6875rem] sm:text-[0.75rem] font-bold rounded-lg transition-all flex items-center justify-center gap-1 cursor-pointer select-none ${
                      currentMode === 'percent'
                        ? 'bg-white text-slate-900 shadow-xs font-black'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    <span>📊</span> Prozent
                  </button>
                  <button
                    type="button"
                    onClick={() => handleModeChange(fach, 'points')}
                    className={`py-1.5 px-2 text-[0.6875rem] sm:text-[0.75rem] font-bold rounded-lg transition-all flex items-center justify-center gap-1 cursor-pointer select-none ${
                      currentMode === 'points'
                        ? 'bg-white text-slate-900 shadow-xs font-black'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    <span>🔢</span> Punkte
                  </button>
                </div>
              </div>

              {hasSubjectAssessmentEntries(app, fach) && (
                <p className="mb-3 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs font-medium text-amber-900">
                  Bestehende Bewertungen sind geschützt. Ein Wechsel der Bewertungsart
                  benötigt eine sichere Datenmigration, statt alte Zahlen anders zu interpretieren.
                </p>
              )}

              {currentMode === 'points' && (
                <div className="mb-4 rounded-2xl border border-amber-200 bg-amber-50/60 p-3">
                  <label className="flex cursor-pointer items-start gap-3">
                    <input
                      type="checkbox"
                      checked={getShowPointsPercent(app, fach)}
                      onChange={(event) => setApp(prev => ({
                        ...prev,
                        notenMeta: {
                          ...(prev.notenMeta || {}),
                          [fach]: {
                            ...(prev.notenMeta?.[fach] || {}),
                            showPointsPercent: event.target.checked,
                          },
                        },
                      }))}
                      className="mt-0.5 h-4 w-4 rounded border-amber-300 text-amber-700 focus:ring-amber-600"
                    />
                    <span>
                      <span className="block text-xs font-black text-amber-950">Prozentwerte bei Punkten anzeigen</span>
                      <span className="mt-0.5 block text-[0.6875rem] leading-relaxed text-amber-800">
                        Zeigt z. B. „24 / 30 Pkt.“ zusätzlich als „80 %“ in Notenmappe und Schülerdossier. Die Prozentberechnung bleibt auch bei ausgeblendeter Anzeige aktiv.
                      </span>
                    </span>
                  </label>
                </div>
              )}

              </details>
              <div className="mt-5 pt-4 border-t border-slate-100 flex items-center justify-between">
                <span className="text-[0.625rem] font-black uppercase tracking-wider text-slate-400">Verteilung:</span>
                {sum === 100 ? (
                  <div className="flex items-center gap-1 px-2.5 py-0.5 bg-emerald-50 text-emerald-700 rounded-lg text-[0.625rem] font-black uppercase tracking-wider border border-emerald-100">
                    <span>Gewichtung vollständig · 100 %</span>
                  </div>
                ) : sum < 100 ? (
                  <div className="flex items-center gap-1 px-2.5 py-0.5 bg-amber-50 text-amber-700 rounded-lg text-[0.625rem] font-black uppercase tracking-wider border border-amber-250/50">
                    <AlertTriangle size={11} className="text-amber-600" />
                    <span>{sum}% ({100 - sum}% fehlen)</span>
                  </div>
                ) : (
                  <div className="flex items-center gap-1 px-2.5 py-0.5 bg-rose-50 text-rose-700 rounded-lg text-[0.625rem] font-black uppercase tracking-wider border border-rose-200">
                    <AlertTriangle size={11} />
                    <span>{sum}% (+{sum - 100}% zu viel)</span>
                  </div>
                )}
              </div>
            </div>
          );
        })}
      </div>

      <details className="rounded-2xl border border-slate-200 bg-white p-4">
        <summary className="cursor-pointer text-sm font-bold text-slate-800">Wochenplan-Spiegelung & Standardgewichte</summary>
          <label className="flex items-center gap-2 cursor-pointer group mt-2">
            <div className={`w-10 h-5 rounded-full relative transition-colors ${app.notenMeta?.syncWpDeutschMath ? 'bg-indigo-500' : 'bg-slate-200'}`}>
              <div className={`absolute top-0.5 left-0.5 bg-white w-4 h-4 rounded-full transition-transform ${app.notenMeta?.syncWpDeutschMath ? 'translate-x-5' : 'translate-x-0'}`} />
            </div>
            <span className="text-[0.75rem] font-bold text-slate-700 group-hover:text-slate-900 transition-colors flex items-center gap-1.5">
              <Zap size={14} className={app.notenMeta?.syncWpDeutschMath ? 'text-indigo-500 fill-indigo-100' : 'text-slate-400'} />
              Wochenplan-Noteneinträge zwischen Deutsch und Mathematik spiegeln
            </span>
            <input
              type="checkbox"
              className="hidden"
              checked={Boolean(app.notenMeta?.syncWpDeutschMath && wpSyncCompatible)}
              disabled={!wpSyncCompatible}
              onChange={(e) => {
                if (!wpSyncCompatible) return;
                setApp(prev => ({
                  ...prev,
                  notenMeta: {
                    ...(prev.notenMeta || {}),
                    syncWpDeutschMath: e.target.checked
                  }
                }));
              }}
            />
          </label>
          <p className="text-xs text-slate-600 mt-2">
            {wpSyncCompatible
              ? 'Bei Aktivierung werden WOPL-Werte auch im anderen Fach geändert. In Punkte-Modus werden unterschiedliche Höchstpunkte proportional umgerechnet; Abschnittsnamen, Datum, Höchstpunkte und Spalten bleiben pro Fach getrennt.'
              : 'Spiegelung ist nur möglich, wenn Deutsch und Mathematik dieselbe Bewertungsart verwenden.'}
          </p>
        <button type="button" onClick={resetAllWeights} className="mt-3 inline-flex min-h-10 items-center gap-2 rounded-lg border border-slate-200 px-3 text-sm font-semibold text-slate-700 hover:bg-slate-50">
          <RotateCcw size={14} /> Alle Fachgewichte zurücksetzen
        </button>
      </details>

      <details className="rounded-2xl border border-stone-200 bg-white p-3 shadow-sm" id="weight-participation-settings">
        <summary className="cursor-pointer px-2 py-2 text-sm font-bold text-slate-800">Mitarbeit – Symbole, Schwellen und Bewertungsmodus (erweiterte Einstellungen)</summary>
      <div className="card bg-white border border-stone-100 p-4 shadow-sm rounded-2xl">
        <div className="flex flex-col gap-1 mb-8">
          <h4 className="text-[0.8125rem] font-black uppercase tracking-widest text-amber-950">Mitarbeit-Steuerung</h4>
          <p className="text-[0.6875rem] text-stone-400 font-medium">Tracking-Symbole und Noten-Schwellen deines Belohnungssystems.</p>
        </div>

        <div className="space-y-10">
          <div className="space-y-4">
            <label className="text-[0.625rem] font-black uppercase text-stone-400 tracking-widest flex items-center gap-2 px-1">
              Symbol-Auswahl
            </label>
            <div className="grid grid-cols-2 sm:grid-cols-6 gap-3">
              {[
                { id: 'plus', icon: '➕', label: 'Pluspunkte' },
                { id: 'star', icon: '⭐', label: 'Sterne' },
                { id: 'marble', icon: '🔮', label: 'Murmeln' },
                { id: 'diamond', icon: '💎', label: 'Diamanten' },
                { id: 'trophy', icon: '🏆', label: 'Pokale' }
              ].map(s => (
                <button
                  key={s.id}
                  onClick={() => setApp(prev => ({
                    ...prev,
                    mitarbeit_settings: {
                      ...(prev.mitarbeit_settings || { thresholds: { 1: 13, 2: 10, 3: 7, 4: 4, 5: 0 }, mode: 'absolute' }),
                      symbol: s.id,
                      custom_icon: null
                    }
                  }))}
                  className={`p-4 rounded-3xl border-2 flex flex-col items-center gap-2 transition-all ${app.mitarbeit_settings?.symbol === s.id && !app.mitarbeit_settings?.custom_icon ? 'bg-amber-800 border-amber-900 text-white shadow-lg -translate-y-1' : 'bg-stone-50 border-stone-100 text-stone-400 hover:border-amber-200'}`}
                >
                  <span className="text-[1.5rem] leading-normal">{s.icon}</span>
                  <span className="text-[0.5625rem] font-black uppercase tracking-tighter text-center">{s.label}</span>
                </button>
              ))}
              <button
                onClick={() => {
                  const icon = prompt('Gib ein Emoji oder Symbol ein:', '🍎') || '🍎';
                  setApp(prev => ({
                    ...prev,
                    mitarbeit_settings: {
                      ...(prev.mitarbeit_settings || { thresholds: { 1: 13, 2: 10, 3: 7, 4: 4, 5: 0 }, mode: 'absolute' }),
                      symbol: 'custom',
                      custom_icon: icon
                    }
                  }));
                }}
                className={`p-4 rounded-3xl border-2 border-dashed flex flex-col items-center gap-2 transition-all ${app.mitarbeit_settings?.symbol === 'custom' ? 'bg-amber-800 border-amber-900 text-white shadow-lg' : 'bg-stone-50 border-stone-200 text-stone-400 hover:border-amber-200'}`}
              >
                <span className="text-[1.5rem] leading-normal">{app.mitarbeit_settings?.custom_icon || '✏️'}</span>
                <span className="text-[0.5625rem] font-black uppercase tracking-tighter text-center">Eigene Wahl</span>
              </button>
            </div>
          </div>

          <div className="space-y-6">
            <div className="flex items-center justify-between px-1">
              <label className="text-[0.625rem] font-black uppercase text-stone-400 tracking-widest flex items-center gap-2">
                Berechnungs-Modus
              </label>
              <div className="flex bg-stone-100 p-1 rounded-xl">
                <button 
                  onClick={() => setApp(prev => ({ ...prev, mitarbeit_settings: { ...(prev.mitarbeit_settings || {}), mode: 'absolute' } }))}
                  className={`px-4 py-1.5 rounded-lg text-[0.625rem] font-black uppercase transition-all ${(app.mitarbeit_settings?.mode === 'absolute' || !app.mitarbeit_settings?.mode) ? 'bg-white text-amber-900 shadow-sm' : 'text-stone-400'}`}
                >
                  Fixe Punkte
                </button>
                <button 
                  onClick={() => setApp(prev => ({ ...prev, mitarbeit_settings: { ...(prev.mitarbeit_settings || {}), mode: 'relative' } }))}
                  className={`px-4 py-1.5 rounded-lg text-[0.625rem] font-black uppercase transition-all ${app.mitarbeit_settings?.mode === 'relative' ? 'bg-white text-amber-900 shadow-sm' : 'text-stone-400'}`}
                >
                  Relativ (Durchschnitt)
                </button>
                <button 
                  onClick={() => setApp(prev => ({ ...prev, mitarbeit_settings: { ...(prev.mitarbeit_settings || {}), mode: 'manual' } }))}
                  className={`px-4 py-1.5 rounded-lg text-[0.625rem] font-black uppercase transition-all ${app.mitarbeit_settings?.mode === 'manual' ? 'bg-white text-amber-900 shadow-sm' : 'text-stone-400'}`}
                >
                  Manuelle Bewertung
                </button>
              </div>
            </div>

            {app.mitarbeit_settings?.mode === 'manual' ? (
              <div className="space-y-4">
                <div className="p-8 bg-amber-50 border border-amber-100 rounded-[2.5rem] flex flex-col items-center text-center gap-4">
                  <div className="w-16 h-16 bg-white rounded-full flex items-center justify-center text-[1.875rem] leading-tight shadow-sm border border-amber-100">
                    ✍️
                  </div>
                  <div>
                    <h5 className="text-[0.9375rem] font-black text-amber-950 uppercase tracking-widest leading-tight">Manuelle Mitarbeitbewertung</h5>
                    <p className="text-[0.75rem] text-amber-800/60 font-medium px-4 mt-1">
                      In diesem Modus gibst du die Mitarbeit direkt in der Bewertungsart des Fachs ein: Note (1–5), Prozent (0–100 %) oder Punkte.
                      Punkte/Symbole werden ignoriert.
                    </p>
                  </div>
                </div>
              </div>
            ) : app.mitarbeit_settings?.mode === 'relative' ? (
              <div className="space-y-4">
                <div className="p-6 bg-indigo-50 border border-indigo-100 rounded-3xl space-y-4">
                  <div className="flex items-center gap-3">
                    <div className="w-10 h-10 bg-indigo-600 rounded-2xl flex items-center justify-center text-white shadow-sm">
                      <Zap size={18} />
                    </div>
                    <div>
                      <h5 className="text-[0.8125rem] font-black text-indigo-950 uppercase tracking-widest">Team-Durchschnitts-Tool</h5>
                      <p className="text-[0.6875rem] text-indigo-600/70 font-medium">Noten hängen vom Niveau der ganzen Klasse ab.</p>
                    </div>
                  </div>
                  
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                    {[
                      { note: 1, label: 'Besser als Schnitt', def: 20 },
                      { note: 2, label: 'Besser als Schnitt', def: 10 },
                      { note: 3, label: 'Rund um Schnitt', def: 0 },
                      { note: 4, label: 'Unter Schnitt', def: -10 }
                    ].map(cfg => (
                      <div key={cfg.note} className="bg-white p-4 rounded-2xl border border-indigo-100 shadow-sm transition-all hover:shadow-md">
                        <div className="flex items-center justify-between mb-2">
                           <span className="text-[0.625rem] font-black text-indigo-400 uppercase tracking-widest">Note {cfg.note}</span>
                           <span className="text-[0.625rem] font-bold text-indigo-700 bg-indigo-50 px-2 py-0.5 rounded-full">
                             {cfg.def > 0 ? `+${cfg.def}%` : `${cfg.def}%`}
                           </span>
                        </div>
                        <input 
                          type="number"
                          className="w-full bg-stone-50 border border-stone-100 rounded-xl px-3 py-2 text-[0.8125rem] font-bold outline-none focus:ring-2 ring-indigo-500/20"
                          value={app.mitarbeit_settings?.relative_thresholds?.[cfg.note] ?? cfg.def}
                          placeholder="% Abweichung"
                          onFocus={e => e.target.select()}
                          onChange={(e) => {
                            const val = parseInt(e.target.value) || 0;
                            setApp(prev => ({
                              ...prev,
                              mitarbeit_settings: {
                                ...(prev.mitarbeit_settings || {}),
                                relative_thresholds: {
                                  ...(prev.mitarbeit_settings?.relative_thresholds || {}),
                                  [cfg.note]: val
                                }
                              }
                            }));
                          }}
                        />
                      </div>
                    ))}
                  </div>

                  <div className="flex flex-col items-center gap-4 mt-2">
                    <button 
                      onClick={() => {
                        const isConfirmed = app.mitarbeit_settings?.relative_confirmed;
                        if (isConfirmed) {
                          if (confirm("Möchtest du das Team-Durchschnitts-Tool wieder deaktivieren?")) {
                            setApp(prev => ({
                              ...prev,
                              mitarbeit_settings: {
                                ...(prev.mitarbeit_settings || {}),
                                relative_confirmed: false
                              }
                            }));
                          }
                        } else {
                          if (confirm("Möchtest du das Team-Durchschnitts-Tool wirklich aktivieren? Die Noten deiner Schüler hängen dann direkt vom Klassendurchschnitt ab.")) {
                            setApp(prev => ({
                              ...prev,
                              mitarbeit_settings: {
                                ...(prev.mitarbeit_settings || {}),
                                relative_confirmed: true
                              }
                            }));
                          }
                        }
                      }}
                      className={`w-full py-4 rounded-2xl font-black text-[0.75rem] uppercase tracking-widest transition-all ${app.mitarbeit_settings?.relative_confirmed ? 'bg-emerald-600 text-white shadow-emerald-200 shadow-lg' : 'bg-indigo-600 text-white shadow-indigo-200 shadow-lg hover:bg-indigo-700'}`}
                    >
                      {app.mitarbeit_settings?.relative_confirmed ? '✅ Modus Bestätigt & Aktiviert' : '🚀 JETZT BESTÄTIGEN & AKTIVIEREN'}
                    </button>
                    <p className="text-[0.625rem] text-indigo-600/50 italic leading-relaxed text-center px-4">
                      Der Notenschlüssel berechnet sich jede Woche neu anhand des Durchschnitts aller gesammelten {app.mitarbeit_settings?.custom_icon || (symbols[app.mitarbeit_settings?.symbol as keyof typeof symbols] || symbols.plus).label}.
                    </p>
                  </div>
                </div>
              </div>
            ) : (
              <div className="space-y-4">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  {[1, 2, 3, 4].map(note => (
                    <div key={note} className="flex items-center gap-4 p-5 bg-stone-50 rounded-3xl border border-stone-100 group hover:border-amber-200 transition-all">
                      <div className={`w-12 h-12 rounded-2xl flex items-center justify-center font-black text-[1.25rem] leading-normal shadow-sm ${note === 1 ? 'bg-emerald-500 text-white' : note === 2 ? 'bg-blue-500 text-white' : note === 3 ? 'bg-amber-500 text-white' : 'bg-orange-500 text-white'}`}>
                        {note}
                      </div>
                      <div className="flex-1">
                        <div className="text-[0.625rem] font-black text-stone-400 uppercase tracking-widest mb-1.5">Note {note} ab...</div>
                        <div className="flex items-center gap-3">
                          <input 
                            type="number"
                            className="bg-white px-4 py-2.5 rounded-xl border border-stone-200 text-[0.9375rem] font-black outline-none focus:ring-4 ring-amber-500/10 w-24 text-center"
                            value={app.mitarbeit_settings?.thresholds?.[note] || (note === 1 ? 13 : note === 2 ? 10 : note === 3 ? 7 : 4)}
                            onFocus={e => e.target.select()}
                            onChange={(e) => {
                              const val = parseInt(e.target.value) || 0;
                              setApp(prev => ({
                                ...prev,
                                mitarbeit_settings: {
                                  ...(prev.mitarbeit_settings || { symbol: 'plus', thresholds: { 1: 13, 2: 10, 3: 7, 4: 4, 5: 0 } }),
                                  thresholds: {
                                    ...(prev.mitarbeit_settings?.thresholds || { 1: 13, 2: 10, 3: 7, 4: 4, 5: 0 }),
                                    [note]: val
                                  }
                                }
                              }));
                            }}
                          />
                          <span className="text-[0.75rem] font-black text-amber-950/40 uppercase tracking-widest">
                            {app.mitarbeit_settings?.custom_icon || (symbols[app.mitarbeit_settings?.symbol as keyof typeof symbols] || symbols.plus).label}
                          </span>
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
                <div className="flex items-center gap-3 p-4 bg-emerald-50/50 rounded-2xl border border-emerald-100 text-[0.6875rem] text-emerald-800 font-bold justify-center uppercase tracking-widest">
                  Note 5 steht für alles darunter.
                </div>
              </div>
            )}
          </div>
        </div>
      </div>

      </details>

      {/* The existing homework deduction controls remain editable; only the display is collapsible. */}
      <details className="rounded-2xl border border-rose-200 bg-white p-3 shadow-sm" id="weight-homework-settings">
        <summary className="cursor-pointer px-2 py-2 text-sm font-bold text-slate-800">Hausübungsregeln – Berechnung und Abzüge (erweiterte Einstellungen)</summary>
      {/* Hausübungs-Steuerung & Abzugs-Logik */}
      <div className="card bg-white border border-rose-100 p-8 shadow-sm rounded-[2rem]">
        <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4 mb-8">
          <div className="flex flex-col gap-1">
            <h4 className="text-[0.8125rem] font-black uppercase tracking-widest text-rose-950 flex items-center gap-2">
              <BookOpen size={16} className="text-rose-600" />
              <span>Hausübungen · Berechnung &amp; Abzüge</span>
            </h4>
            {hueEligibleFaecher.length > 0 && (
              <select
                value={effectiveHueFach}
                onChange={(e) => setHueSettingsFach(e.target.value)}
                className="mt-2 w-full sm:w-auto bg-white border border-rose-200 rounded-xl px-3 py-2 text-[0.75rem] font-bold text-rose-900 outline-none focus:border-rose-400"
                aria-label="Fach für Hausübungsregeln"
              >
                {hueEligibleFaecher.map(fach => (
                  <option key={fach} value={fach}>{fach}</option>
                ))}
              </select>
            )}
            <p className="text-[0.6875rem] text-stone-400 font-medium">
              Vollständige Transparenz: Keine unsichtbaren Abzüge. Du bestimmst, wie vergessene HÜs einfließen.
            </p>
          </div>
          <div className="flex items-center gap-2 bg-rose-50 border border-rose-200/60 px-3 py-1.5 rounded-xl">
            <span className="text-[0.625rem] font-black uppercase tracking-wider text-rose-900">Modus:</span>
            <span className={`text-[0.625rem] font-black px-2 py-0.5 rounded-md uppercase tracking-wider ${homeworkSettings.mode === 'document' ? 'bg-amber-100 text-amber-900 border border-amber-200' : 'bg-emerald-100 text-emerald-900 border border-emerald-200'}`}>
              {homeworkSettings.mode === 'document' ? 'Nur Dokumentieren' : 'In Bewertung einrechnen'}
            </span>
          </div>
        </div>

        <div className="space-y-8">
          {/* Main Mode Toggle */}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <button
              type="button"
              onClick={() => updateHomeworkMeta({ hueMode: 'grade' })}
              className={`p-5 rounded-3xl border-2 text-left transition-all flex items-start gap-3.5 cursor-pointer ${homeworkSettings.mode !== 'document' ? 'bg-rose-50/50 border-rose-400 shadow-md ring-2 ring-rose-200/50' : 'bg-stone-50 border-stone-100 hover:border-rose-200'}`}
            >
              <div className={`w-8 h-8 rounded-xl flex items-center justify-center shrink-0 mt-0.5 ${homeworkSettings.mode !== 'document' ? 'bg-rose-600 text-white shadow-xs' : 'bg-stone-200 text-stone-600'}`}>
                <CheckCircle2 size={18} />
              </div>
              <div className="space-y-1">
                <div className="text-[0.8125rem] font-black text-slate-850 uppercase tracking-tight">
                  In Bewertung berücksichtigen
                </div>
                <p className="text-[0.6875rem] text-slate-500 leading-relaxed">
                  Hausübungen fließen mit dem konfigurierten Gewicht (%) in die Fachnote ein. Ausgangswert sind 100% mit definiertem Abzug pro vergessene HÜ.
                </p>
              </div>
            </button>

            <button
              type="button"
              onClick={() => updateHomeworkMeta({ hueMode: 'document' })}
              className={`p-5 rounded-3xl border-2 text-left transition-all flex items-start gap-3.5 cursor-pointer ${homeworkSettings.mode === 'document' ? 'bg-amber-50/60 border-amber-400 shadow-md ring-2 ring-amber-200/50' : 'bg-stone-50 border-stone-100 hover:border-amber-200'}`}
            >
              <div className={`w-8 h-8 rounded-xl flex items-center justify-center shrink-0 mt-0.5 ${homeworkSettings.mode === 'document' ? 'bg-amber-600 text-white shadow-xs' : 'bg-stone-200 text-stone-600'}`}>
                <FileText size={18} />
              </div>
              <div className="space-y-1">
                <div className="text-[0.8125rem] font-black text-slate-850 uppercase tracking-tight">
                  Nur dokumentieren
                </div>
                <p className="text-[0.6875rem] text-slate-500 leading-relaxed">
                  HÜs werden rein dokumentiert (für Elterngespräche &amp; Nachverfolgung). Fehlende HÜs führen zu <strong>keinem automatischen Noten- oder Punkteabzug</strong>.
                </p>
              </div>
            </button>
          </div>

          {homeworkSettings.mode === 'grade' && homeworkSettings.percentDeduction > 0 &&
            homeworkSettings.participationDeduction > 0 && (getWeight(effectiveHueFach).hue || 0) > 0 &&
            (getWeight(effectiveHueFach).mi || 0) > 0 && app.mitarbeit_settings?.mode !== 'manual' && (
            <p role="note" className="rounded-xl border border-amber-300 bg-amber-50 px-4 py-3 text-sm font-semibold text-amber-900">
              Achtung: Vergessene Hausübungen können hier doppelt wirken: im eigenen HÜ-Anteil und als Abzug bei der Mitarbeit.
              Wenn du nur eine Auswirkung möchtest, setze den Mitarbeitsabzug auf 0.
            </p>
          )}
          {/* Configurable Deductions */}
          {homeworkSettings.mode !== 'document' && (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-6 pt-2">
              {/* Percentage Deduction */}
              <div className="p-6 bg-rose-50/30 border border-rose-100 rounded-3xl space-y-4">
                <div className="flex items-center justify-between">
                  <span className="text-[0.6875rem] font-black text-rose-900 uppercase tracking-wider">
                    Prozentabzug pro vergessene HÜ
                  </span>
                  <span className="text-[0.6875rem] font-black text-rose-700 bg-white px-2.5 py-1 rounded-lg border border-rose-200 shadow-3xs">
                    -{homeworkSettings.percentDeduction}%
                  </span>
                </div>
                <p className="text-[0.6875rem] text-slate-500 leading-relaxed">
                  Startwert bei 0 fehlenden HÜs ist 100%. Jede vergessene Hausübung verringert diesen Wert um den eingestellten Prozentsatz.
                </p>
                <div className="flex items-center gap-3">
                  <input
                    type="range"
                    min="0"
                    max="20"
                    step="1"
                    className="w-full accent-rose-600 h-2 bg-rose-100 rounded-lg cursor-pointer"
                    value={homeworkSettings.percentDeduction}
                    onChange={(e) => {
                      const val = parseInt(e.target.value) || 0;
                      updateHomeworkMeta({ hueDeduction: val });
                    }}
                  />
                  <input
                    type="number"
                    min="0"
                    max="50"
                    className="w-16 px-2 py-1 bg-white border border-rose-200 rounded-xl text-center font-black text-rose-800 text-[0.8125rem] shadow-3xs outline-none focus:ring-2 focus:ring-rose-500/20"
                    value={homeworkSettings.percentDeduction}
                    onChange={(e) => {
                      const val = Math.max(0, parseInt(e.target.value) || 0);
                      updateHomeworkMeta({ hueDeduction: val });
                    }}
                  />
                </div>
              </div>

              {/* Mitarbeit Striche Deduction */}
              <div className="p-6 bg-orange-50/30 border border-orange-100 rounded-3xl space-y-4">
                <div className="flex items-center justify-between">
                  <span className="text-[0.6875rem] font-black text-orange-900 uppercase tracking-wider">
                    Mitarbeitsabzug (Striche)
                  </span>
                  <span className="text-[0.6875rem] font-black text-orange-700 bg-white px-2.5 py-1 rounded-lg border border-orange-200 shadow-3xs">
                    {(homeworkSettings.participationDeduction) === 0 ? 'Kein Abzug' : `-${homeworkSettings.participationDeduction} Strich pro HÜ`}
                  </span>
                </div>
                <p className="text-[0.6875rem] text-slate-500 leading-relaxed">
                  Zieht bei der symbolbasierten Mitarbeit automatisch Striche ab, wenn eine Hausübung vergessen wurde.
                </p>
                <div className="flex items-center gap-3">
                  <input
                    type="range"
                    min="0"
                    max="5"
                    step="0.5"
                    className="w-full accent-orange-500 h-2 bg-orange-100 rounded-lg cursor-pointer"
                    value={homeworkSettings.participationDeduction}
                    onChange={(e) => {
                      const val = parseFloat(e.target.value) || 0;
                      updateHomeworkMeta({ hueMitarbeitWeight: val });
                    }}
                  />
                  <input
                    type="number"
                    min="0"
                    max="10"
                    step="0.5"
                    className="w-16 px-2 py-1 bg-white border border-orange-200 rounded-xl text-center font-black text-orange-800 text-[0.8125rem] shadow-3xs outline-none focus:ring-2 focus:ring-orange-500/20"
                    value={homeworkSettings.participationDeduction}
                    onChange={(e) => {
                      const val = Math.max(0, parseFloat(e.target.value) || 0);
                      updateHomeworkMeta({ hueMitarbeitWeight: val });
                    }}
                  />
                </div>
              </div>
            </div>
          )}

          {/* Transparency Calculation Preview Matrix */}
          <div className="bg-slate-50 border border-slate-200/80 rounded-3xl p-6 space-y-3">
            <div className="flex items-center justify-between">
              <span className="text-[0.6875rem] font-black uppercase tracking-wider text-slate-700 flex items-center gap-1.5">
                <Info size={14} className="text-slate-400" />
                <span>Transparente HÜ-Berechnungstabelle (Beispiel)</span>
              </span>
              <span className="text-[0.5625rem] font-black text-slate-400 uppercase tracking-widest">
                Formel: 100% − (Vergessen × {homeworkSettings.percentDeduction}%)
              </span>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-6 gap-2 pt-1">
              {[0, 1, 2, 3, 4, 5].map(misses => {
                const ded = homeworkSettings.percentDeduction;
                const pct = Math.max(0, 100 - misses * ded);
                let note = 1;
                if (pct >= 87.5) note = 1;
                else if (pct >= 75) note = 2;
                else if (pct >= 62.5) note = 3;
                else if (pct >= 50) note = 4;
                else note = 5;

                return (
                  <div key={misses} className="bg-white border border-slate-200 p-3 rounded-2xl text-center space-y-1 shadow-3xs">
                    <div className="text-[0.625rem] font-bold text-slate-400 uppercase">
                      {misses === 0 ? '0 Fehlend' : `${misses}× Vergessen`}
                    </div>
                    <div className="text-[0.875rem] font-black text-slate-800">
                      {homeworkSettings.mode === 'document' ? 'Dokumentiert' : `${pct}%`}
                    </div>
                    {homeworkSettings.mode !== 'document' && (
                      <div className={`text-[0.5625rem] font-black uppercase px-1.5 py-0.5 rounded ${note === 1 ? 'bg-emerald-100 text-emerald-800' : note === 2 ? 'bg-blue-100 text-blue-800' : note === 3 ? 'bg-amber-100 text-amber-800' : note === 4 ? 'bg-orange-100 text-orange-800' : 'bg-rose-100 text-rose-800'}`}>
                        Note {note}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      </div>
      </details>
    </div>
  );
}
