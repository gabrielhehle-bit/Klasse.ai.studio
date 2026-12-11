import React from 'react';
import { User, Users, LineChart, ArrowRight, SlidersHorizontal, Sparkles } from 'lucide-react';

interface DiagnosticHomeProps {
  onSelectMode: (mode: 'individual' | 'class' | 'results') => void;
  onOpenLegacy: () => void;
  resultsCount?: number;
  studentsCount?: number;
  activeClassName?: string;
}

export const DiagnosticHome: React.FC<DiagnosticHomeProps> = ({
  onSelectMode,
  onOpenLegacy,
  resultsCount = 0,
  studentsCount = 0,
  activeClassName,
}) => {
  return (
    <div data-klassio-design-pilot="v2-diagnostik" className="mx-auto w-full max-w-[90rem] space-y-5 py-2 sm:space-y-6 sm:py-3">
      {/* Header Bereich - Ruhig und fokussiert */}
      <div className="text-left">
        <div className="flex flex-col sm:flex-row sm:items-baseline justify-between gap-2 border-b border-slate-200/80 pb-5">
          <div>
            <p className="mb-1 text-[11px] font-semibold uppercase tracking-[0.12em] text-[var(--accent-ink)]">Lernentwicklung verstehen</p>
            <h1 className="text-2xl sm:text-3xl font-semibold text-[var(--text)] tracking-tight">
              Diagnostik & Lernstand
            </h1>
            <p className="text-sm text-[var(--text2)] mt-1">
              Was möchtest du gerade herausfinden?
            </p>
          </div>
          {activeClassName && (
            <div className="self-start sm:self-center">
              <span className="inline-flex items-center px-3 py-1 rounded-full text-xs font-semibold bg-slate-100 text-slate-700 border border-slate-200">
                Klasse: {activeClassName}
              </span>
            </div>
          )}
        </div>
      </div>

      {/* Pädagogischer Ablauf */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3" aria-label="Diagnostischer Ablauf">
        {[
          ['1', 'Erkennen', 'Beobachten oder gezielt prüfen'],
          ['2', 'Verstehen', 'Ergebnisse im Verlauf einordnen'],
          ['3', 'Fördern', 'Nächste pädagogische Schritte ableiten'],
        ].map(([step, title, description]) => (
          <div key={step} className="flex items-start gap-3 rounded-xl border border-slate-200/80 bg-slate-50/70 px-3.5 py-3">
            <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-white border border-slate-200 text-[11px] font-black text-slate-700">
              {step}
            </span>
            <div>
              <div className="text-xs font-bold text-slate-900">{title}</div>
              <div className="mt-0.5 text-[11px] leading-relaxed text-slate-500">{description}</div>
            </div>
          </div>
        ))}
      </div>

      {/* Die 3 Hauptbereiche */}
      <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3">
        {/* 1. Einzelkind */}
        <button type="button" data-diagnostic-mode="individual" id="card-diagnostic-individual" onClick={() => onSelectMode('individual')}
          className="group flex min-w-0 flex-col justify-between rounded-xl border border-[var(--border)] bg-[var(--surface)] p-4 text-left transition-colors hover:border-[var(--accent)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent)] sm:p-5">
          <div>
            <div className="w-10 h-10 rounded-lg bg-[var(--accent-soft)] text-[var(--accent-ink)] flex items-center justify-center mb-3">
              <User className="w-5 h-5" />
            </div>
            <h2 className="text-lg font-semibold text-[var(--text)] mb-2">
              Einzelkind
            </h2>
            <p className="text-sm text-[var(--text2)] leading-relaxed">
              Gezielt beobachten oder einen kurzen 1:1-Check durchführen.
            </p>
          </div>

          <div className="mt-4 pt-3 border-t border-[var(--border)] flex items-center justify-between gap-2 text-sm font-medium text-[var(--accent-ink)]">
            <span>Kind auswählen</span>
            <ArrowRight className="w-4 h-4 shrink-0" />
          </div>
        </button>

        {/* 2. Klasse */}
        <button type="button" data-diagnostic-mode="class" id="card-diagnostic-class" onClick={() => onSelectMode('class')}
          className="group flex min-w-0 flex-col justify-between rounded-xl border border-[var(--border)] bg-[var(--surface)] p-4 text-left transition-colors hover:border-[var(--accent)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent)] sm:p-5">
          <div>
            <div className="w-10 h-10 rounded-lg bg-[var(--accent-soft)] text-[var(--accent-ink)] flex items-center justify-center mb-3">
              <Users className="w-5 h-5" />
            </div>
            <h2 className="text-lg font-semibold text-[var(--text)] mb-2">
              Klasse
            </h2>
            <p className="text-sm text-[var(--text2)] leading-relaxed">
              Kurzes Screening oder Überblick über einen Lernbereich.
            </p>
          </div>

          <div className="mt-4 pt-3 border-t border-[var(--border)] flex items-center justify-between gap-2 text-sm font-medium text-[var(--accent-ink)]">
            <span>Bereich wählen</span>
            <ArrowRight className="w-4 h-4 shrink-0" />
          </div>
        </button>

        {/* 3. Ergebnisse & Entwicklung */}
        <button type="button" data-diagnostic-mode="results" id="card-diagnostic-results" onClick={() => onSelectMode('results')}
          className="group flex min-w-0 flex-col justify-between rounded-xl border border-[var(--border)] bg-[var(--surface)] p-4 text-left transition-colors hover:border-[var(--accent)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent)] sm:p-5">
          <div>
            <div className="w-10 h-10 rounded-lg bg-[var(--accent-soft)] text-[var(--accent-ink)] flex items-center justify-center mb-3">
              <LineChart className="w-5 h-5" />
            </div>
            <div className="flex items-center justify-between mb-2">
              <h2 className="text-lg font-semibold text-[var(--text)]">
                Verstehen & Fördern
              </h2>
              {resultsCount > 0 && (
                <span className="px-2.5 py-0.5 rounded-full text-xs font-semibold bg-[var(--surface2)] text-[var(--text2)]">
                  {resultsCount}
                </span>
              )}
            </div>
            <p className="text-sm text-[var(--text2)] leading-relaxed">
              Ergebnisse einordnen, Lernverläufe verstehen und nächste Schritte ableiten.
            </p>
          </div>

          <div className="mt-4 pt-3 border-t border-[var(--border)] flex items-center justify-between gap-2 text-sm font-medium text-[var(--accent-ink)]">
            <span>Ergebnisse einordnen</span>
            <ArrowRight className="w-4 h-4 shrink-0" />
          </div>
        </button>
      </div>

      {/* Unauffälliger sekundärer Link zur bisherigen Diagnostik (Übergang) */}
      <div className="mt-5 pt-4 border-t border-[var(--border)] flex flex-col sm:flex-row items-center justify-between gap-4 text-slate-500 text-xs">
        <div className="flex items-center gap-2">
          <Sparkles className="w-4 h-4 text-slate-400" />
          <span>Bisherige Verfahren bleiben für ältere Einträge erreichbar.</span>
        </div>

        <button
          id="btn-open-legacy-diagnostik"
          onClick={onOpenLegacy}
          className="inline-flex min-h-11 items-center gap-2 px-3 py-2 rounded-lg text-[var(--text2)] hover:text-slate-900 hover:bg-slate-100 font-medium transition-colors cursor-pointer border border-transparent hover:border-slate-200"
          title="Historische Diagnostik und bisherige Verfahren öffnen"
        >
          <SlidersHorizontal className="w-3.5 h-3.5" />
          <span>Archiv & bisherige Diagnostik</span>
        </button>
      </div>
    </div>
  );
};
