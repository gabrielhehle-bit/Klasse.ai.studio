import React from 'react';
import { History, X } from 'lucide-react';
import { RELEASE_NOTES } from '../lib/releaseNotes';

export default function WhatsNew() {
  const dialog = React.useRef<HTMLDialogElement>(null);
  const build = import.meta.env.VITE_KLASSIO_BUILD_SHA || '';
  const open = () => { if (!dialog.current?.open) dialog.current?.showModal(); };
  return <>
    <button type="button" onClick={open} className="inline-flex min-h-11 items-center gap-2 rounded-xl border border-border bg-surface-card px-4 py-2 text-sm font-semibold text-text-primary hover:bg-surface-subtle"><History size={16} aria-hidden="true" />Was ist neu?</button>
    <dialog ref={dialog} aria-label="Was ist neu in KLASSIO?" className="m-auto max-h-[85dvh] w-[calc(100%-2rem)] max-w-md overflow-y-auto rounded-2xl border border-border bg-surface-card p-0 text-text-primary shadow-lg backdrop:bg-black/35">
      <div className="p-5">
        <header className="flex items-start justify-between gap-3">
          <div><p className="text-xs font-medium text-text-secondary">Dokumentierter Stand · {RELEASE_NOTES.date}</p><h2 className="mt-1 text-lg font-bold">Was ist neu?</h2><p className="mt-1 text-sm text-text-secondary">{RELEASE_NOTES.title}</p></div>
          <button type="button" autoFocus aria-label="Neuigkeiten schließen" onClick={() => dialog.current?.close()} className="flex size-11 shrink-0 items-center justify-center rounded-lg hover:bg-surface-subtle"><X size={18} /></button>
        </header>
        <ul className="mt-4 divide-y divide-border">
          {RELEASE_NOTES.items.map(item => <li key={item.title} className="py-3"><h3 className="text-sm font-semibold">{item.title}</h3><p className="mt-1 text-sm leading-relaxed text-text-secondary">{item.description}</p></li>)}
        </ul>
        <p className="mt-3 text-xs text-text-secondary">Diese Hinweise sind in deiner installierten Version enthalten. {/^[a-f0-9]{40}$/.test(build) ? 'Build: ' + build.slice(0, 8) : 'Entwicklungsstand'}. Nicht jede technische Korrektur erhält einen eigenen Eintrag.</p>
      </div>
    </dialog>
  </>;
}
