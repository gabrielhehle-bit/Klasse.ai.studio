import React from 'react';
import { MonitorSmartphone, RefreshCw } from 'lucide-react';
import { fetchAccountDevices, reportAccountDevice, deviceTrustLabel, type AccountDevice } from '../../lib/accountDevices';
import { getActiveVaultRecord } from '../../lib/vaultStorage';
import { readLocalDeviceTrust } from '../../lib/trustedDeviceVault';

const dateLabel = (time: number | null | undefined) => time && Number.isFinite(time) ? new Date(time).toLocaleString('de-AT', { dateStyle: 'short', timeStyle: 'short' }) : 'Noch nicht bekannt';

export default function AccountDevices({ signedIn, refreshKey }: { signedIn: boolean; refreshKey: number }) {
  const [devices, setDevices] = React.useState<AccountDevice[]>([]);
  const [localTrust, setLocalTrust] = React.useState<number | null | undefined>(undefined);
  const [loading, setLoading] = React.useState(false);
  const [error, setError] = React.useState('');
  const [refresh, setRefresh] = React.useState(0);
  React.useEffect(() => {
    let active = true;
    setDevices([]); setLocalTrust(undefined); setError('');
    if (!signedIn) { setLoading(false); return; }
    setLoading(true);
    void (async () => {
      try {
        const vault = getActiveVaultRecord();
        if (vault) {
          const value = await readLocalDeviceTrust(vault.id);
          if (!active) return;
          setLocalTrust(value);
          // Update only local trust; do not pretend refreshing the list synchronizes class data.
          await reportAccountDevice(vault.id);
        }
        const list = await fetchAccountDevices();
        if (active) setDevices(list);
      } catch {
        if (active) setError('Geräte konnten nicht geladen werden. Prüfe Verbindung und Anmeldung.');
      } finally { if (active) setLoading(false); }
    })();
    return () => { active = false; };
  }, [signedIn, refreshKey, refresh]);

  return <section data-testid="account-devices" className="mt-5 space-y-3 rounded-xl border border-border bg-surface-card p-4 text-text-primary">
    <div className="flex flex-wrap items-start justify-between gap-3">
      <div className="flex items-start gap-2">
        <MonitorSmartphone size={20} className="mt-0.5 shrink-0 text-accent" aria-hidden="true" />
        <div><h3 className="text-sm font-semibold">Meine Geräte</h3><p className="mt-1 text-xs text-text-secondary">Angemeldete Browser-Sitzungen deines E-Mail-Kontos.</p></div>
      </div>
      {signedIn && <button type="button" disabled={loading} onClick={() => setRefresh(n => n + 1)} className="inline-flex min-h-11 items-center gap-2 rounded-lg border border-border px-3 text-xs font-semibold hover:bg-surface-subtle disabled:opacity-50"><RefreshCw size={14} className={loading ? 'animate-spin' : ''} />Aktualisieren</button>}
    </div>
    {!signedIn ? <p className="text-sm text-text-secondary">Melde dich mit deiner E-Mail an, um die Konto-Geräte zu sehen.</p> : loading ? <p role="status" className="text-sm text-text-secondary">Geräte werden geprüft …</p> : error ? <p role="alert" className="text-sm text-danger-text">{error}</p> : !devices.length ? <p className="text-sm text-text-secondary">Keine Sitzungen gemeldet.</p> : <ul className="divide-y divide-border rounded-xl border border-border">
      {devices.map((d, index) => {
        const trust = d.current ? { trustKnown: localTrust !== undefined, trustUntil: localTrust ?? null } : d;
        const trusted = trust.trustKnown && Boolean(trust.trustUntil && trust.trustUntil > Date.now());
        return <li key={index} className="space-y-1 px-3 py-3 text-sm">
          <div className="flex flex-wrap items-center justify-between gap-2"><strong>{d.device}</strong>{d.current && <span className="rounded-md bg-accent-soft px-2 py-1 text-xs font-semibold text-accent-ink">Dieses Gerät</span>}</div>
          <p className="text-xs text-text-secondary">Angemeldet seit: {dateLabel(d.signedInAt)}</p>
          <p className="text-xs text-text-secondary">Letzter bestätigter Geräte-Abgleich: {dateLabel(d.lastSyncAt)}</p>
          <p className="text-xs text-text-secondary">{d.current && trusted ? 'Lokales Tresor-Vertrauen gespeichert' : deviceTrustLabel(trust)}{trusted && ' · bis ' + dateLabel(trust.trustUntil)}</p>
          {!d.current && <p className="text-xs text-text-muted">Gerätestatus zuletzt gemeldet: {dateLabel(d.reportedAt)}</p>}
        </li>;
      })}
    </ul>}
    <p className="text-xs leading-relaxed text-text-secondary">Eine Sitzung ist kein Nachweis, dass ein Gerät gerade online ist. Pro Browserprofil können mehrere Sitzungen erscheinen. Abgleichzeiten werden bei bestätigten Konto-Versionen höchstens einmal pro Minute gemeldet. Sie zeigen nicht an, ob danach weitere ungesicherte Änderungen entstanden sind. Ältere Sitzungen melden ihren Abgleich erst mit der neuen Version. Das Tresor-Vertrauen bleibt lokal und kann aus der Ferne nur als zuletzt gemeldeter Zustand angezeigt werden. Die bestehende Funktion „Alle Geräte abmelden“ beendet Server-Sitzungen, löscht aber keine lokalen Daten.</p>
  </section>;
}
