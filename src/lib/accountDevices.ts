import { getActiveVaultRecord } from './vaultStorage';
import { readLocalDeviceTrust } from './trustedDeviceVault';

export interface AccountDevice {
  current: boolean;
  device: string;
  signedInAt: number | null;
  lastSyncAt: number | null;
  reportedAt: number | null;
  trustUntil: number | null;
  trustKnown: boolean;
}
let lastReport = '';
let lastReportAt = 0;

/** Best effort metadata. A reporting error must never interrupt saving, unlocking or synchronization. */
export async function reportAccountDevice(vaultId: string, revision?: number): Promise<void> {
  try {
    if (getActiveVaultRecord()?.id !== vaultId) return;
    const trustUntil = await readLocalDeviceTrust(vaultId);
    if (getActiveVaultRecord()?.id !== vaultId) return;
    const signature = JSON.stringify([vaultId, revision, trustUntil]);
    if (signature === lastReport && Date.now() - lastReportAt < 60000) return;
    const response = await fetch('/api/access/devices/report', {
      method: 'POST', credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ vaultId, revision, trustUntil }),
    });
    if (response.ok) { lastReport = signature; lastReportAt = Date.now(); }
  } catch { /* Optional metadata; never change sync state. */ }
}

export async function fetchAccountDevices(): Promise<AccountDevice[]> {
  const response = await fetch('/api/access/devices', { cache: 'no-store', credentials: 'same-origin' });
  if (!response.ok) throw new Error('Die Geräteübersicht ist gerade nicht verfügbar. Bitte Verbindung und Anmeldung prüfen.');
  const result = await response.json() as { devices?: AccountDevice[] };
  if (!Array.isArray(result.devices)) throw new Error('Die Geräteübersicht konnte nicht gelesen werden.');
  return result.devices;
}

export function deviceTrustLabel(device: Pick<AccountDevice, 'trustKnown' | 'trustUntil'>, now = Date.now()): string {
  if (!device.trustKnown) return 'Nicht gemeldet';
  if (device.trustUntil && device.trustUntil > now) return 'Vertrauen zuletzt gemeldet';
  return device.trustUntil ? 'Vertrauensfrist abgelaufen' : 'Nicht als vertrauenswürdig gemeldet';
}
