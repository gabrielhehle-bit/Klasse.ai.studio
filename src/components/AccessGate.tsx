import React, { useEffect, useState } from 'react';
import {
  AlertCircle,
  ArrowLeft,
  ArrowRight,
  CheckCircle2,
  GraduationCap,
  KeyRound,
  Loader2,
  Lock,
  Mail,
  RefreshCw,
  ShieldCheck,
} from 'lucide-react';
import { motion } from 'motion/react';
import EntrySupport from './EntrySupport';
import { ENTRY_STAGES, type EntryStage } from '../lib/entryDiagnostics';
import { notifyAccountSessionChanged } from '../lib/accountSyncService';

interface AccessGateProps {
  onSuccess: () => void;
}

type LoginMode = 'email' | 'access-code';
type EmailStep = 'email' | 'code';

export default function AccessGate({ onSuccess }: AccessGateProps) {
  const [mode, setMode] = useState<LoginMode>('email');
  const [emailStep, setEmailStep] = useState<EmailStep>('email');
  const [emailLoginEnabled, setEmailLoginEnabled] = useState<boolean | null>(null);
  const [email, setEmail] = useState('');
  const [maskedEmail, setMaskedEmail] = useState('');
  const [emailCode, setEmailCode] = useState('');
  const [accessCode, setAccessCode] = useState('');
  const [loading, setLoading] = useState(false);
  const [checkingAvailability, setCheckingAvailability] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [statusCheckFailed, setStatusCheckFailed] = useState(false);
  const entryStage: EntryStage = checkingAvailability || (statusCheckFailed && !loading && !error) ? 'login-status' : mode === 'access-code' ? 'login-access' : emailStep === 'code' ? 'login-verify' : 'login-email';

  useEffect(() => {
    let cancelled = false;

    fetch('/api/access/status', { cache: 'no-store' })
      .then(async response => {
        if (!response.ok) throw new Error('Status konnte nicht geladen werden.');
        return response.json();
      })
      .then(data => {
        if (cancelled) return;
        const enabled = data?.emailLoginEnabled === true;
        setEmailLoginEnabled(enabled);
        if (!enabled) setMode('access-code');
      })
      .catch(() => {
        if (cancelled) return;
        setStatusCheckFailed(true);
        setEmailLoginEnabled(false);
        setMode('access-code');
      })
      .finally(() => {
        if (!cancelled) setCheckingAvailability(false);
      });

    return () => {
      cancelled = true;
    };
  }, []);

  const clearFeedback = () => {
    setError(null);
    setNotice(null);
  };

  const requestEmailCode = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!email.trim() || loading) return;

    setLoading(true);
    clearFeedback();

    try {
      const response = await fetch('/api/access/email/request', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: email.trim() }),
      });
      const data = await response.json();

      if (!response.ok || data?.success !== true) {
        setError(data?.error || 'Der Anmeldecode konnte nicht gesendet werden.');
        return;
      }

      setMaskedEmail(data.maskedEmail || email.trim());
      setEmailCode('');
      setEmailStep('code');
      setNotice('Der 6-stellige Code ist 10 Minuten gültig.');
    } catch {
      setError('Verbindungsfehler. Bitte versuche es erneut.');
    } finally {
      setLoading(false);
    }
  };

  const verifyEmailCode = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!/^\d{6}$/.test(emailCode) || loading) return;

    setLoading(true);
    clearFeedback();

    try {
      const response = await fetch('/api/access/email/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: email.trim(),
          code: emailCode,
        }),
      });
      const data = await response.json();

      if (response.ok && data?.success === true) {
        notifyAccountSessionChanged();
        onSuccess();
        return;
      }

      setError(data?.error || 'Der Anmeldecode ist nicht gültig.');
    } catch {
      setError('Verbindungsfehler. Bitte versuche es erneut.');
    } finally {
      setLoading(false);
    }
  };

  const verifyAccessCode = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!accessCode.trim() || loading) return;

    setLoading(true);
    clearFeedback();

    try {
      const response = await fetch('/api/access/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: accessCode.trim() }),
      });
      const data = await response.json();

      if (response.ok && data?.success === true) {
        onSuccess();
        return;
      }

      setError(data?.error || 'Der Zugangscode ist nicht gültig.');
    } catch {
      setError('Verbindungsfehler. Bitte versuche es erneut.');
    } finally {
      setLoading(false);
    }
  };

  const switchMode = (nextMode: LoginMode) => {
    clearFeedback();
    setMode(nextMode);
    setEmailStep('email');
    setEmailCode('');
  };

  const resendEmailCode = async () => {
    if (!email.trim() || loading) return;
    setEmailStep('email');
    setNotice('Du kannst für dieselbe Adresse frühestens nach 60 Sekunden einen neuen Code anfordern.');
  };

  return (
    <div data-klassio-login data-atlas-entry="login" className="min-h-screen w-full bg-app-bg flex items-start sm:items-center justify-center px-4 pt-8 pb-16 sm:px-6 sm:py-12 relative font-sans text-text-primary">
      <div className="grid w-full max-w-[1060px] min-w-0 items-center gap-8 lg:grid-cols-[minmax(0,1fr)_minmax(0,440px)]">
        <aside className="hidden lg:block min-w-0 rounded-lg border border-[#dce4e6] bg-[#e7f2f1] p-10 text-[#1e2d34]" aria-label="KLASSIO Arbeitsbereich">
          <div className="flex items-center gap-3 text-[#116971]"><GraduationCap size={32} aria-hidden="true"/><span className="text-xl font-bold tracking-tight">KLASSIO</span></div>
          <p className="mt-12 text-4xl font-bold leading-tight tracking-tight">Dein Arbeitsbereich.<br/>Deine Klassendaten.</p>
          <p className="mt-4 max-w-sm text-base leading-7 text-slate-700">Plane deinen Unterricht und begleite die Entwicklung deiner Klasse an einem Ort.</p>
          <div className="mt-10 border-t border-[#bad4d4] pt-5 space-y-4 text-sm">
            <div className="flex gap-3"><KeyRound size={20} className="shrink-0 text-[#116971]" aria-hidden="true"/><div><p className="font-semibold">Anmeldung</p><p className="mt-1 text-slate-600">Öffne KLASSIO mit deinem Konto oder Zugangscode.</p></div></div>
            <div className="flex gap-3"><ShieldCheck size={20} className="shrink-0 text-[#116971]" aria-hidden="true"/><div><p className="font-semibold">Persönlicher Datentresor</p><p className="mt-1 text-slate-600">Dein separates Tresor-Passwort schützt deine Klassendaten.</p></div></div>
          </div>
        </aside>
      <motion.div
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        transition={{ duration: 0.18 }}
        className="w-full max-w-md mx-auto bg-surface-card rounded-lg p-5 sm:p-8 shadow-sm border border-border relative space-y-6"
      >
        <div className="space-y-3">
          <div className="flex items-center justify-between gap-3 flex-wrap">
            <div className="flex items-center gap-2.5">
              <span className="flex size-10 shrink-0 items-center justify-center rounded-md bg-accent text-accent-text"><GraduationCap size={22} aria-hidden="true" /></span>
              <span className="text-lg font-bold tracking-tight">KLASSIO</span>
            </div>
            <span className="inline-flex items-center gap-1.5 text-xs font-medium text-text-secondary"><ShieldCheck size={15} className="text-accent" aria-hidden="true" />Geschützter Zugang</span>
          </div>
          <p className="pt-2 text-xs font-semibold text-accent-ink">Schritt 1: Anmeldung</p>
          <h1 className="text-2xl font-bold tracking-tight">Bei KLASSIO anmelden</h1>

          <p className="text-sm leading-relaxed text-text-secondary">
            {checkingAvailability
              ? 'Anmeldemöglichkeiten werden geprüft …'
              : mode === 'email'
                ? emailStep === 'email'
                  ? 'Mit deiner E-Mail anmelden und deine verschlüsselten KLASSIO-Daten auf diesem Gerät laden.'
                  : 'Gib den Code aus deiner E-Mail ein. Ein separates KLASSIO-Kontopasswort brauchst du nicht.'
                : 'Nur mit Zugangscode öffnen – ohne persönlichen Konto-Sync.'}
          </p>
        </div>

        {statusCheckFailed && <p role="alert" className="rounded-md border border-border bg-warning-soft p-3 text-xs text-warning-text">Die Anmeldemöglichkeiten konnten nicht geprüft werden. Prüfe deine Verbindung und lade die Seite erneut, wenn du dein E-Mail-Konto verwenden möchtest.</p>}
        {loading && <p role="status" aria-live="polite" className="rounded-md bg-surface-subtle p-3 text-sm text-text-secondary">{ENTRY_STAGES[entryStage]}</p>}
        {checkingAvailability ? (
          <div className="py-12 flex flex-col items-center gap-3 text-text-secondary">
            <Loader2 size={24} className="animate-spin text-accent" />
            <span className="text-sm font-medium">Prüfe Zugang</span>
          </div>
        ) : (
          <>
            {mode === 'email' && emailLoginEnabled ? (
              emailStep === 'email' ? (
                <form onSubmit={requestEmailCode} className="space-y-5">
                  <div className="space-y-2">
                    <label htmlFor="klassio-login-email" className="block text-sm font-semibold text-text-primary">
                      E-Mail
                    </label>
                    <div className="relative">
                      <div className="absolute inset-y-0 left-0 pl-4 flex items-center pointer-events-none text-text-muted">
                        <Mail size={18} />
                      </div>
                      <input
                        id="klassio-login-email"
                        type="email"
                        value={email}
                        onChange={event => {
                          setEmail(event.target.value);
                          clearFeedback();
                        }}
                        placeholder="name@beispiel.at"
                        autoComplete="email"
                        autoFocus
                        required
                        className="w-full min-h-11 pl-11 pr-4 py-3 bg-surface-subtle border border-border-default rounded-md text-text-primary text-sm placeholder:text-text-muted focus:outline-none focus:ring-2 focus:ring-focus-ring focus:bg-surface-card transition-colors"
                      />
                    </div>
                    <div className="rounded-md border border-border bg-surface-subtle px-3.5 py-3 text-xs leading-relaxed text-text-secondary">
                      <strong>Deine E-Mail ist dein KLASSIO-Konto.</strong> Du brauchst kein eigenes Kontopasswort. Nach dem 6-stelligen Code findet KLASSIO auf einem neuen PC automatisch deinen verschlüsselten Datenstand. Zum Entschlüsseln gibst du dort einmal dein bestehendes Tresor-Passwort ein.
                    </div>
                    <p className="text-xs leading-relaxed text-text-secondary">
                      Auch private E-Mail-Adressen funktionieren für deinen persönlichen Geräte-Sync. Eine verifizierte Schul-E-Mail schaltet zusätzlich schulinterne Funktionen wie das Lehrerzimmer frei.
                    </p>
                  </div>

                  <button
                    type="submit"
                    disabled={loading || !email.trim()}
                    className="w-full min-h-11 py-3 bg-accent hover:bg-accent-hover disabled:opacity-50 disabled:pointer-events-none text-accent-text rounded-md text-sm font-semibold flex items-center justify-center gap-2 transition-colors cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring"
                  >
                    {loading ? <Loader2 size={16} className="animate-spin" /> : <Mail size={16} />}
                    <span>{loading ? 'Code wird gesendet …' : 'Anmeldecode senden'}</span>
                    {!loading && <ArrowRight size={16} />}
                  </button>
                </form>
              ) : (
                <form onSubmit={verifyEmailCode} className="space-y-5">
                  <div className="p-3.5 bg-success-soft border border-border rounded-md flex items-start gap-3">
                    <CheckCircle2 size={18} className="text-success shrink-0 mt-0.5" />
                    <div>
                      <p className="text-sm font-semibold text-success-text">Code versendet</p>
                      <p className="text-xs text-success-text mt-0.5">{maskedEmail}</p>
                    </div>
                  </div>

                  <div className="space-y-2">
                    <label htmlFor="klassio-login-code" className="block text-sm font-semibold text-text-primary">
                      6-stelliger Anmeldecode
                    </label>
                    <input
                      id="klassio-login-code"
                      type="text"
                      inputMode="numeric"
                      pattern="[0-9]{6}"
                      maxLength={6}
                      value={emailCode}
                      onChange={event => {
                        setEmailCode(event.target.value.replace(/\D/g, '').slice(0, 6));
                        clearFeedback();
                      }}
                      placeholder="000000"
                      autoComplete="one-time-code"
                      autoFocus
                      required
                      className="w-full min-h-11 py-3 px-4 bg-surface-subtle border border-border-default rounded-md text-center text-2xl tracking-[0.35em] font-semibold tabular-nums text-text-primary placeholder:text-text-muted focus:outline-none focus:ring-2 focus:ring-focus-ring focus:bg-surface-card transition-colors"
                    />
                  </div>

                  <button
                    type="submit"
                    disabled={loading || !/^\d{6}$/.test(emailCode)}
                    className="w-full min-h-11 py-3 bg-accent hover:bg-accent-hover disabled:opacity-50 disabled:pointer-events-none text-accent-text rounded-md text-sm font-semibold flex items-center justify-center gap-2 transition-colors cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring"
                  >
                    {loading ? <Loader2 size={16} className="animate-spin" /> : <KeyRound size={16} />}
                    <span>{loading ? 'Code wird geprüft …' : 'Anmelden & Daten laden'}</span>
                    {!loading && <ArrowRight size={16} />}
                  </button>

                  <div className="flex items-center justify-between gap-3">
                    <button
                      type="button"
                      onClick={() => {
                        clearFeedback();
                        setEmailStep('email');
                        setEmailCode('');
                      }}
                      className="min-h-11 text-xs font-semibold text-text-secondary hover:text-text-primary flex items-center gap-1"
                    >
                      <ArrowLeft size={13} /> E-Mail ändern
                    </button>
                    <button
                      type="button"
                      onClick={resendEmailCode}
                      className="min-h-11 text-xs font-semibold text-accent-ink hover:underline flex items-center gap-1"
                    >
                      <RefreshCw size={13} /> Neuen Code
                    </button>
                  </div>
                </form>
              )
            ) : (
              <form onSubmit={verifyAccessCode} className="space-y-5">
                <div className="rounded-md border border-amber-200 bg-warning-soft px-3.5 py-3 text-xs leading-relaxed text-warning-text">
                  Der Zugangscode öffnet KLASSIO ohne persönliches E-Mail-Konto. Daten von anderen PCs werden damit nicht automatisch geladen oder synchronisiert.
                </div>
                <div className="space-y-2">
                  <label htmlFor="klassio-login-access" className="block text-sm font-semibold text-text-primary">
                    Zugangscode
                  </label>
                  <div className="relative">
                    <div className="absolute inset-y-0 left-0 pl-4 flex items-center pointer-events-none text-text-muted">
                      <Lock size={18} />
                    </div>
                    <input
                      id="klassio-login-access"
                      type="password"
                      value={accessCode}
                      onChange={event => {
                        setAccessCode(event.target.value);
                        clearFeedback();
                      }}
                      placeholder="Zugangscode eingeben …"
                      autoComplete="current-password"
                      autoFocus
                      required
                      className="w-full min-h-11 pl-11 pr-4 py-3 bg-surface-subtle border border-border-default rounded-md text-text-primary text-sm placeholder:text-text-muted focus:outline-none focus:ring-2 focus:ring-focus-ring focus:bg-surface-card transition-colors"
                    />
                  </div>
                </div>

                <button
                  type="submit"
                  disabled={loading || !accessCode.trim()}
                  className="w-full min-h-11 py-3 bg-accent hover:bg-accent-hover disabled:opacity-50 disabled:pointer-events-none text-accent-text rounded-md text-sm font-semibold flex items-center justify-center gap-2 transition-colors cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring"
                >
                  {loading ? <Loader2 size={16} className="animate-spin" /> : <KeyRound size={16} />}
                  <span>{loading ? 'Prüfe Zugang …' : 'Klassio öffnen'}</span>
                  {!loading && <ArrowRight size={16} />}
                </button>
              </form>
            )}

            {error && (
              <motion.div
                initial={{ opacity: 0, y: -6 }}
                animate={{ opacity: 1, y: 0 }}
                role="alert"
                className="p-3.5 bg-danger-soft border border-border rounded-md text-danger-text text-sm font-medium flex items-start gap-2.5"
              >
                <AlertCircle size={16} className="shrink-0 text-danger mt-0.5" />
                <span>{error}</span>
              </motion.div>
            )}

            {notice && !error && (
              <div className="p-3 bg-surface-subtle border border-border rounded-md text-text-secondary text-xs font-medium">
                {notice}
              </div>
            )}

            <div className="pt-4 border-t border-border space-y-2">
              {emailLoginEnabled && (
                <button
                  type="button"
                  onClick={() => switchMode(mode === 'email' ? 'access-code' : 'email')}
                  className="min-h-11 text-xs font-semibold text-accent-ink hover:underline text-left"
                >
                  {mode === 'email' ? 'Nur Zugangscode verwenden (ohne Geräte-Sync)' : 'Mit E-Mail & Geräte-Sync anmelden'}
                </button>
              )}
              <p className="text-xs leading-relaxed text-text-secondary">
                Die E-Mail-Anmeldung bestätigt dein Konto und bleibt auf diesem Gerät bis zu 30 Tage aktiv.
                Dein Tresor-Passwort wird nicht an den Server übertragen und schützt weiterhin die verschlüsselten Klassendaten.
              </p>
            </div>
          </>
        )}
        <EntrySupport stage={entryStage} failed={Boolean(error) || statusCheckFailed} />
      </motion.div>
      </div>
    </div>
  );
}
