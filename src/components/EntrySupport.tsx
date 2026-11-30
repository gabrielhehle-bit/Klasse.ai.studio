import React from 'react';
import { LifeBuoy, Copy } from 'lucide-react';
import { buildEntryDiagnostic, type EntryStage } from '../lib/entryDiagnostics';

export default function EntrySupport({ stage, failed }: { stage: EntryStage; failed: boolean }) {
  const [report, setReport] = React.useState('');
  const [copyStatus, setCopyStatus] = React.useState('');
  const create = () => {
    setCopyStatus('');
    setReport(buildEntryDiagnostic({
      stage, failed,
      online: navigator.onLine,
      secureContext: window.isSecureContext,
      webCrypto: Boolean(window.crypto?.subtle),
      build: import.meta.env.VITE_KLASSIO_BUILD_SHA || '',
    }));
  };
  React.useEffect(() => {
    setReport('');
    setCopyStatus('');
  }, [stage, failed]);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(report);
      setCopyStatus('Diagnose kopiert.');
    } catch {
      setCopyStatus('Bitte markiere und kopiere den Text manuell.');
    }
  };
  return (
    <details className="rounded-xl border border-border bg-surface-card text-text-secondary" data-testid="entry-support">
      <summary className="min-h-11 px-3 py-3 cursor-pointer text-sm font-semibold text-text-primary">
        <LifeBuoy size={16} aria-hidden="true" className="mr-2 inline text-accent" />Ich habe ein Problem
      </summary>
      <div className="space-y-3 px-3 pb-3 text-xs leading-relaxed">
        <p>Erstelle einen technischen Bericht für den KLASSIO-Support. Er enthält nur die aktuelle Startphase, die Programmversion und einfache technische Merkmale. Keine Schülerdaten, E-Mail-Adressen, Passwörter oder Wiederherstellungscodes. Es wird nichts automatisch gesendet.</p>
        <button type="button" onClick={create} className="min-h-11 rounded-lg border border-border bg-surface-subtle px-3 font-semibold text-text-primary hover:bg-surface-muted">Diagnose erstellen</button>
        {report && <>
          <label className="block font-semibold">Diagnosebericht (vor dem Weitergeben prüfen)
            <textarea readOnly value={report} rows={10} className="mt-1 block w-full resize-y rounded-lg border border-border bg-surface-subtle p-2 text-xs font-mono text-text-primary" />
          </label>
          <button type="button" onClick={() => void copy()} className="inline-flex min-h-11 items-center gap-2 rounded-lg bg-accent px-3 font-semibold text-accent-text hover:bg-accent-hover"><Copy size={14} aria-hidden="true" />Bericht kopieren</button>
          <p role="status">{copyStatus}</p>
        </>}
        <p>Gib den Bericht nur bei Bedarf an den Support weiter. Der Online-Hinweis des Browsers bestätigt nicht, dass der Server erreichbar ist.</p>
      </div>
    </details>
  );
}
