import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

// An allowlist, not only a signature: logout must invalidate a stolen session.
// Registry contains hashed session tokens, account IDs and limited session metadata, never raw tokens or student data.
// A single Node server owns the store; multi-instance deployments need a shared DB.
type DeviceKind = 'Windows' | 'macOS' | 'iPad/iPhone' | 'Android' | 'Linux' | 'Browser';
type SessionRecord = { expiresAt: number; userId?: string; device?: DeviceKind; signedInAt?: number; reportedAt?: number; lastSyncAt?: number; trustUntil?: number | null };
const DEVICE_KINDS: readonly DeviceKind[] = ['Windows', 'macOS', 'iPad/iPhone', 'Android', 'Linux', 'Browser'];
const validTime = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
export function coarseDeviceKind(userAgent: string): DeviceKind {
  if (/iPad|iPhone|iPod/i.test(userAgent)) return 'iPad/iPhone';
  if (/Android/i.test(userAgent)) return 'Android';
  if (/Windows/i.test(userAgent)) return 'Windows';
  if (/Macintosh|Mac OS/i.test(userAgent)) return 'macOS';
  if (/Linux/i.test(userAgent)) return 'Linux';
  return 'Browser';
}
export class AccessSessionStore {
  private readonly filename: string | null;
  private sessions: Record<string, SessionRecord> = Object.create(null);

  constructor(dataDir: string | null) {
    this.filename = dataDir ? path.join(dataDir, 'access-sessions.json') : null;
    if (!this.filename || !fs.existsSync(this.filename)) return;
    // Fail closed if the registry cannot be read, rather than re-enabling revoked sessions.
    const parsed: unknown = JSON.parse(fs.readFileSync(this.filename, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('INVALID_SESSION_REGISTRY');
    for (const [key, value] of Object.entries(parsed)) {
      const record = value as Partial<SessionRecord>;
      if (!/^[a-f0-9]{64}$/.test(key) || !Number.isSafeInteger(record?.expiresAt)) throw new Error('INVALID_SESSION_REGISTRY');
      if (record.expiresAt! > Date.now()) {
        this.sessions[key] = {
          expiresAt: record.expiresAt!,
          ...(typeof record.userId === 'string' ? { userId: record.userId } : {}),
          ...(record.device && DEVICE_KINDS.includes(record.device) ? { device: record.device } : {}),
          ...(validTime(record.signedInAt) ? { signedInAt: record.signedInAt } : {}),
          ...(validTime(record.reportedAt) ? { reportedAt: record.reportedAt } : {}),
          ...(validTime(record.lastSyncAt) ? { lastSyncAt: record.lastSyncAt } : {}),
          ...(record.trustUntil === null || validTime(record.trustUntil) ? { trustUntil: record.trustUntil } : {}),
        };
      }
    }
  }

  private tokenHash(token: string): string {
    return crypto.createHash('sha256').update(token).digest('hex');
  }

  private save(): void {
    if (!this.filename) return;
    fs.mkdirSync(path.dirname(this.filename), { recursive: true, mode: 0o700 });
    const temporary = this.filename + '.tmp-' + process.pid;
    fs.writeFileSync(temporary, JSON.stringify(this.sessions), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(temporary, this.filename);
  }

  issue(token: string, expiresAt: number, userId?: string, device?: DeviceKind): void {
    for (const [hash, entry] of Object.entries(this.sessions)) {
      if (entry.expiresAt <= Date.now()) delete this.sessions[hash];
    }
    this.sessions[this.tokenHash(token)] = { expiresAt, ...(userId ? { userId, signedInAt: Date.now(), device: device || 'Browser' } : {}) };
    this.save();
  }

  isActive(token: string): boolean {
    return (this.sessions[this.tokenHash(token)]?.expiresAt || 0) > Date.now();
  }

  owns(token: string | undefined, userId: string): boolean {
    if (!token || !userId) return false;
    const record = this.sessions[this.tokenHash(token)];
    return Boolean(record && record.expiresAt > Date.now() && record.userId === userId);
  }

  listDevices(token: string, userId: string) {
    if (!this.owns(token, userId)) return null;
    const currentHash = this.tokenHash(token);
    const now = Date.now();
    return Object.entries(this.sessions)
      .filter(([, record]) => record.userId === userId && record.expiresAt > now)
      .map(([hash, record]) => ({
        current: hash === currentHash,
        device: record.device || 'Browser',
        signedInAt: record.signedInAt ?? null,
        lastSyncAt: record.lastSyncAt ?? null,
        reportedAt: record.reportedAt ?? null,
        trustUntil: record.trustUntil ?? null,
        trustKnown: record.trustUntil !== undefined,
      }))
      .sort((a, b) => Number(b.current) - Number(a.current) || (b.reportedAt || b.signedInAt || 0) - (a.reportedAt || a.signedInAt || 0));
  }

  reportDevice(token: string, userId: string, device: DeviceKind, synced: boolean, trustUntil: number | null | undefined): boolean {
    if (!this.owns(token, userId)) return false;
    const record = this.sessions[this.tokenHash(token)];
    const now = Date.now();
    // Metadata only; keep it separate from authentication and encrypted data.
    // Avoid a synchronous disk write on every autosave.
    const normalizedTrust = trustUntil === undefined ? undefined
      : validTime(trustUntil) && trustUntil > now && trustUntil <= now + 30 * 86400000 ? trustUntil : null;
    const changed = record.device !== device || (normalizedTrust !== undefined && normalizedTrust !== record.trustUntil);
    if (!changed && record.reportedAt && now - record.reportedAt < 60000
      && (!synced || (record.lastSyncAt && now - record.lastSyncAt < 60000))) return true;
    record.device = device;
    record.reportedAt = now;
    if (synced) record.lastSyncAt = now;
    if (normalizedTrust !== undefined) record.trustUntil = normalizedTrust;
    this.save();
    return true;
  }

  revoke(token: string | undefined): void {
    if (!token) return;
    delete this.sessions[this.tokenHash(token)];
    this.save();
  }

  revokeUser(userId: string): void {
    for (const [hash, record] of Object.entries(this.sessions)) {
      if (record.userId === userId) delete this.sessions[hash];
    }
    this.save();
  }
}
