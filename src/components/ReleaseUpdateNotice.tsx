import React from 'react';
import { Download, X } from 'lucide-react';

/** Show an explicit reload prompt instead of claiming an old PWA session
 * already displays the latest deployed widgets. Never clear IndexedDB,
 * localStorage or the encrypted local vault to update a release. */
export default function ReleaseUpdateNotice() {
  const localCommit = import.meta.env.VITE_KLASSIO_BUILD_SHA || '';
  const [serverCommit, setServerCommit] = React.useState('');
  const [dismissed, setDismissed] = React.useState(false);
  React.useEffect(() => {
    if (!/^[a-f0-9]{40}$/.test(localCommit)) return;
    let live = true;
    const check = async () => {
      try {
        const response = await fetch('/api/release', { cache: 'no-store', credentials: 'same-origin' });
        if (!response.ok) return;
        const release = await response.json() as { commit?: string };
        if (live && typeof release.commit === 'string' && /^[a-f0-9]{40}$/.test(release.commit)) {
          setServerCommit(release.commit);
        }
      } catch { /* Offline mode stays operational, without a false 'current' badge. */ }
    };
    const onFocus = () => { void check(); };
    void check();
    const timer = window.setInterval(onFocus, 180_000);
    window.addEventListener('focus', onFocus);
    return () => { live = false; window.clearInterval(timer); window.removeEventListener('focus', onFocus); };
  }, [localCommit]);

  React.useEffect(() => {
    if (!serverCommit || serverCommit === localCommit) {
      setDismissed(false);
      return;
    }
    setDismissed(false);
    // Keep the compact action available until the user dismisses or loads it.
  }, [serverCommit, localCommit]);

  if (!serverCommit || serverCommit === localCommit || dismissed) return null;
  const reload = async () => {
    // Hide the prompt immediately; the reload/update work can continue afterwards.
    setDismissed(true);
    // Workbox autoUpdate will take the refreshed service worker on activation.
    // A new navigation URL also avoids stale cached SPA navigation responses.
    try {
      const registrations = await navigator.serviceWorker?.getRegistrations();
      await Promise.all((registrations || []).map(reg => reg.update().catch(() => {})));
    } catch { /* Normal browser refresh still works. */ }
    const url = new URL(window.location.href);
    url.searchParams.set('klassio-release', serverCommit.slice(0, 12));
    window.location.assign(url.toString());
  };
  return <aside aria-label="KLASSIO-Aktualisierung verfügbar"
    data-klassio-update-notice
    className="fixed right-3 bottom-[max(0.75rem,env(safe-area-inset-bottom))] z-[999999] w-[calc(100%-1.5rem)] max-w-[340px] rounded-xl border border-border bg-surface-card px-3 py-2 text-text-primary shadow-sm font-sans">
    <div className="flex items-center gap-2">
      <Download size={16} className="shrink-0 text-accent" aria-hidden="true" />
      <p role="status" className="min-w-0 flex-1 text-xs font-semibold">Neue KLASSIO-Version verfügbar</p>
      <button type="button" aria-label="Update-Hinweis schließen" onClick={() => setDismissed(true)}
        className="inline-flex size-11 sm:size-8 shrink-0 items-center justify-center rounded-lg text-text-secondary hover:bg-surface-subtle focus-visible:outline-2 focus-visible:outline-focus-ring">
        <X size={16} aria-hidden="true" />
      </button>
    </div>
    <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1 pl-6">
      <p className="text-xs text-text-secondary flex-1 min-w-0">Offene Eingaben vorher speichern.</p>
      <button type="button" onClick={() => { void reload(); }}
        className="min-h-11 sm:min-h-8 rounded-lg bg-accent px-2.5 text-xs font-semibold text-accent-text hover:bg-accent-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring">Neue Version laden</button>
    </div>
  </aside>;
}
