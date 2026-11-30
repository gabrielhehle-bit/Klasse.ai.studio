import React from 'react';
import { CheckCircle2, Loader2, Circle } from 'lucide-react';
import { ENTRY_STAGES, type EntryStage } from '../lib/entryDiagnostics';

export default function EntryProgress({ stage }: { stage: EntryStage }) {
  const loadingData = stage === 'vault-data';
  return <div className="rounded-xl border border-border bg-surface-card p-3 text-sm text-text-primary" role="status" aria-live="polite">
    <div className="mb-2 flex items-center gap-2 font-semibold"><CheckCircle2 size={16} className="text-success shrink-0" aria-hidden="true" />Anmeldung bestätigt</div>
    <div className="flex items-start gap-2">
      {loadingData ? <CheckCircle2 size={16} className="mt-0.5 shrink-0 text-success" aria-hidden="true" /> : <Loader2 size={16} className="mt-0.5 shrink-0 animate-spin text-accent" aria-hidden="true" />}
      <span>{loadingData ? 'Tresor-Schlüssel verfügbar' : ENTRY_STAGES[stage]}</span>
    </div>
    <div className="mt-2 flex items-start gap-2 text-text-secondary">
      {loadingData ? <Loader2 size={16} className="mt-0.5 shrink-0 animate-spin text-accent" aria-hidden="true" /> : <Circle size={16} className="mt-0.5 shrink-0" aria-hidden="true" />}
      <span>{loadingData ? 'Klassen und Planungen werden geprüft und geladen …' : 'Klassen laden – nach der Tresorprüfung'}</span>
    </div>
  </div>;
}
