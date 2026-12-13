import React, { useState, useEffect } from 'react';
import { useApp } from '../context/AppContext';
import { useToast } from '../context/ToastContext';
import {
  createVault,
  unlockVault,
  unlockVerifiedAccountVault,
  VaultAccountRepairBlocked,
  unlockVaultWithRecoveryCode,
  MIN_PASSWORD_LENGTH,
  type VaultRecordV1,
} from '../lib/vaultService';
import {
  saveVaultRecord,
  loadVaultRecord,
  replaceVerifiedVaultRecord,
  setActiveVaultSession,
  getActiveVaultKey,
  clearActiveVaultSession,
} from '../lib/vaultStorage';
import {
  rememberTrustedDevice,
  tryUnlockTrustedDevice,
} from '../lib/trustedDeviceVault';
import {
  hasLegacyPlaintextData,
  verifyLocalGenerationsForVaultRepair,
  migrateLegacyStorageToEncrypted,
  isEncryptedLocalState,
} from '../lib/secureStorageService';
import { decryptAccountSyncSnapshot, fetchAccountSyncSnapshot, hasEmailAccountSession } from '../lib/accountSyncService';
import { assertRestorableAppState } from '../lib/backupRestore';
import { buildRecoveryMailto } from '../lib/emailRecoveryService';
import EntrySupport from './EntrySupport';
import { ENTRY_STAGES, type EntryStage } from '../lib/entryDiagnostics';
import { motion, AnimatePresence } from 'motion/react';
import {
  Shield,
  ShieldCheck,
  Lock,
  Unlock,
  KeyRound,
  AlertTriangle,
  Copy,
  Check,
  Eye,
  EyeOff,
  ArrowRight,
  Info,
  RefreshCw,
  FileCheck2,
  Mail,
} from 'lucide-react';

function repairBlockedMessage(error: VaultAccountRepairBlocked): string {
  const prefix = 'Deine Zugangsdaten passen zum Konto-Tresor. ';
  switch (error.reason) {
    case 'different-vault': return prefix + 'Auf diesem Browser liegt jedoch ein anderer Tresor. KLASSIO überschreibt ihn nicht. Nutze vorerst ein separates Browserprofil (oder Inkognito) mit demselben Konto und sichere dort deine Daten. Bitte keine Browserdaten löschen.';
    case 'older-record': return prefix + 'Dieses Gerät hat neuere oder nicht eindeutig datierbare Tresor-Metadaten. Sie werden nicht automatisch ersetzt. Bitte ein anderes Browserprofil verwenden und die Daten sichern.';
    case 'local-data': return prefix + 'Mindestens eine lokale Sicherung konnte nicht mit diesem Schlüssel gelesen werden. Sie bleibt unverändert. Öffne das Konto vorerst in einem separaten Browserprofil und sichere deine Daten. Bitte nichts zurücksetzen.';
    case 'server-data': return prefix + 'Die verschlüsselten Kontodaten konnten aber nicht vollständig geprüft werden. Es wurde nichts überschrieben.';
  }
}

interface VaultGateProps {
  children: React.ReactNode;
}

export default function VaultGate({ children }: VaultGateProps) {
  const { isVaultUnlocked, isAppHydrated, unlockAppVault } = useApp();
  const { showToast } = useToast();

  // A key already in RAM is not sufficient to show any teacher-facing data.
  const [gateState, setGateState] = useState<'checking' | 'needs_setup' | 'locked' | 'unlocked'>('checking');
  const [hasLegacyData, setHasLegacyData] = useState<boolean>(false);
  const [loadedVaultFromAccount, setLoadedVaultFromAccount] = useState(false);

  // Setup Form State
  const [setupStep, setSetupStep] = useState<'password' | 'recovery_code'>('password');
  const [password, setPassword] = useState('');
  const [passwordConfirm, setPasswordConfirm] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [generatedRecoveryCode, setGeneratedRecoveryCode] = useState('');
  const [tempVaultRecord, setTempVaultRecord] = useState<VaultRecordV1 | null>(null);
  const [tempVaultKey, setTempVaultKey] = useState<CryptoKey | null>(null);
  const [codeConfirmed, setCodeConfirmed] = useState(false);
  const [codeCopied, setCodeCopied] = useState(false);

  // Unlock Form State
  const [unlockPassword, setUnlockPassword] = useState('');
  const [showUnlockPassword, setShowUnlockPassword] = useState(false);
  const [useRecoveryMode, setUseRecoveryMode] = useState(false);
  const [recoveryCodeInput, setRecoveryCodeInput] = useState('');
  const [trustThisDevice, setTrustThisDevice] = useState(false);
  const [isProcessing, setIsProcessing] = useState(false);
  const [returningToLogin, setReturningToLogin] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [shake, setShake] = useState(false);
  const [checkingTimedOut, setCheckingTimedOut] = useState(false);
  const [stage, setStage] = useState<EntryStage>('vault-record');

  // A slow network or a blocked local storage request must never look like a
  // frozen app. Keep the secure fail-closed behavior, but give the teacher a
  // clear recovery action after a short, bounded wait.
  useEffect(() => {
    if (gateState !== 'checking') {
      setCheckingTimedOut(false);
      return;
    }

    const timeoutId = window.setTimeout(() => setCheckingTimedOut(true), 8000);
    return () => window.clearTimeout(timeoutId);
  }, [gateState]);

  // Status-Check bei App-Start & Statusänderungen
  useEffect(() => {
    let isMounted = true;
    async function checkVaultStatus() {
      try {
        if (isMounted) setStage('vault-record');
        const activeKey = getActiveVaultKey();
        if (activeKey) {
          if (!isVaultUnlocked || !isAppHydrated) {
            if (isMounted) setStage('vault-data');
            const loaded = await unlockAppVault(activeKey);
            if (!loaded) {
              // A valid RAM key is NOT proof that the encrypted local/cloud
              // state was loaded. Never show an empty initialAppState as if the
              // teacher's actual planning disappeared.
              if (isMounted) {
                setErrorMessage(
                  'Dein verschlüsselter Datenstand konnte nicht geladen werden. ' +
                  'Zur Sicherheit zeigt KLASSIO keinen leeren Ersatzstand an und richtet nichts neu ein. ' +
                  'Bitte Internetverbindung und E-Mail-Anmeldung prüfen und erneut versuchen.'
                );
                setGateState('checking');
              }
              return;
            }
          }
          if (isMounted) {
            setErrorMessage(null);
            setGateState('unlocked');
          }
          return;
        }

        const record = await loadVaultRecord();
        const legacyExists = await hasLegacyPlaintextData();

        if (!isMounted) return;
        setHasLegacyData(legacyExists);

        if (!record) {
          // Auf einem neuen Gerät zuerst prüfen, ob zum angemeldeten E-Mail-Konto
          // bereits ein verschlüsselter Tresor auf dem Klassio-Server liegt.
          if (isMounted) setStage('vault-account');
          const hasAccount = await hasEmailAccountSession();
          if (hasAccount) {
            try {
              const remote = await fetchAccountSyncSnapshot();
              if (remote?.vaultRecord) {
                await saveVaultRecord(remote.vaultRecord);
                if (isMounted) {
                  setLoadedVaultFromAccount(true);
                  setErrorMessage(null);
                  setGateState('locked');
                }
                return;
              }
            } catch (cloudError) {
              console.error('[AccountSync] Remote-Tresor konnte nicht geprüft werden:', cloudError);
              if (isMounted) {
                setErrorMessage(
                  'Dein verschlüsselter Kontostand konnte gerade nicht vom Server geladen werden. ' +
                  'Zur Sicherheit wird kein neuer Tresor angelegt. Bitte Verbindung prüfen und erneut versuchen.'
                );
                setGateState('checking');
              }
              return;
            }
          }

          setGateState('needs_setup');
          return;
        }

        if (isVaultUnlocked && isAppHydrated) {
          setGateState('unlocked');
          return;
        }

        if (isMounted) setStage('vault-trusted');
        const trustedKey = await tryUnlockTrustedDevice(record);
        if (trustedKey) {
          setActiveVaultSession(trustedKey, record);
          if (isMounted) setStage('vault-data');
          const success = await unlockAppVault(trustedKey);
          if (success) {
            if (isMounted) setGateState('unlocked');
            return;
          }
        }

        if (isMounted) setGateState('locked');
      } catch (err: any) {
        console.error('Fehler bei Vault-Status-Prüfung:', err);
        if (!isMounted) return;
        if (err?.code === 'SESSION_STATUS_UNAVAILABLE' || err?.code === 'SESSION_STATUS_INVALID') {
          setErrorMessage(
            'Klassio kann dein Konto gerade nicht erreichen. Zur Sicherheit wird auf diesem Gerät nichts neu eingerichtet. Bitte Verbindung prüfen und erneut versuchen.'
          );
          setGateState('checking');
          return;
        }
        setGateState('locked');
      }
    }

    checkVaultStatus();
    return () => {
      isMounted = false;
    };
  }, [isVaultUnlocked, isAppHydrated, unlockAppVault]);

  const triggerShake = () => {
    setShake(true);
    setTimeout(() => setShake(false), 500);
  };

  // 1. SETUP: Tresor erstellen (Schritt 1: Passwort prüfen & Schlüssel generieren)
  const handleGenerateVault = async (e: React.FormEvent) => {
    e.preventDefault();
    setStage('vault-create');
    setErrorMessage(null);

    if (password.trim().length < MIN_PASSWORD_LENGTH) {
      setErrorMessage(`Das Passwort muss mindestens ${MIN_PASSWORD_LENGTH} Zeichen lang sein.`);
      triggerShake();
      return;
    }

    if (password !== passwordConfirm) {
      setErrorMessage('Die Passwörter stimmen nicht überein.');
      triggerShake();
      return;
    }

    setIsProcessing(true);
    try {
      // Erzeugt den VaultRecord, den VaultKey (CryptoKey) und den 128-Bit Recovery-Code
      const result = await createVault(password, trustThisDevice);
      setTempVaultRecord(result.vaultRecord);
      setTempVaultKey(result.vaultKey);
      setGeneratedRecoveryCode(result.recoveryCode);
      setSetupStep('recovery_code');
    } catch (err: any) {
      setErrorMessage(err?.message || 'Fehler beim Erstellen des Datentresors.');
      triggerShake();
    } finally {
      setIsProcessing(false);
    }
  };

  // 1b. SETUP: Recovery-Code bestätigen & Daten atomar migrieren/speichern
  const handleFinalizeSetup = async () => {
    if (!tempVaultRecord || !tempVaultKey) return;
    setStage('vault-save');
    if (!codeConfirmed) {
      setErrorMessage('Bitte bestätige, dass du den Wiederherstellungscode gesichert hast.');
      triggerShake();
      return;
    }

    setIsProcessing(true);
    setErrorMessage(null);
    try {
      // 1. VaultRecord persistent in IndexedDB speichern
      await saveVaultRecord(tempVaultRecord);

      // 2. Optional: VaultKey auf diesem persönlichen Gerät verschlüsselt merken.
      // Der aktive Sitzungsschlüssel wird danach wieder nicht exportierbar gehalten.
      let activeVaultKey = tempVaultKey;
      if (trustThisDevice) {
        try {
          activeVaultKey = await rememberTrustedDevice(tempVaultRecord, tempVaultKey);
        } catch (error) {
          console.warn('[Datenschutz] Gerätevertrauen konnte nicht gespeichert werden:', error);
          activeVaultKey = await unlockVault(tempVaultRecord, password, false);
          showToast('Tresor eingerichtet, aber dieses Gerät konnte nicht als vertrauenswürdig gespeichert werden.', 'info');
        }
      }
      setActiveVaultSession(activeVaultKey, tempVaultRecord);

      // 3. Wenn Altdaten vorhanden sind: Atomare Migration durchführen
      if (hasLegacyData) {
        const migrationResult = await migrateLegacyStorageToEncrypted(tempVaultKey);
        if (!migrationResult.success) {
          throw new Error(migrationResult.error || 'Migration der Altdaten fehlgeschlagen.');
        }
        showToast('Bestehende Daten wurden erfolgreich verschlüsselt!', 'success');
      }

      // 4. AppState im React-Kontext entsperren und laden
      // Only the explicitly confirmed first-time vault setup may start
      // without a previous classroom. Ordinary re-login must fail closed.
      setStage('vault-data');
      const loaded = await unlockAppVault(activeVaultKey, true);
      if (!loaded) {
        throw new Error('Der Datentresor wurde eingerichtet, aber die vorhandenen Daten konnten nicht geladen werden. Bitte nicht neu einrichten; Verbindung prüfen und erneut versuchen.');
      }
      setGateState('unlocked');
      showToast('Datentresor erfolgreich eingerichtet! 🔐', 'success');
    } catch (err: any) {
      console.error('Setup Finalisierung fehlgeschlagen:', err);
      setErrorMessage(err?.message || 'Fehler beim Abschließen der Einrichtung.');
      triggerShake();
    } finally {
      setIsProcessing(false);
    }
  };

  // 2. UNLOCK: Tresor mit Passwort entsperren
  const handleUnlockWithPassword = async (e: React.FormEvent) => {
    e.preventDefault();
    setStage('vault-password');
    setErrorMessage(null);

    if (!unlockPassword) {
      setErrorMessage('Bitte gib dein Tresor-Passwort ein.');
      triggerShake();
      return;
    }

    setIsProcessing(true);
    let passwordAccepted = false;
    try {
      const localRecord = await loadVaultRecord();
      if (!localRecord) {
        throw new Error('Kein gespeicherter Datentresor gefunden.');
      }

      const unlocked = await unlockVerifiedAccountVault(
        localRecord,
        unlockPassword,
        'password',
        trustThisDevice,
        async () => {
          setStage('vault-account');
          return (await hasEmailAccountSession()) ? fetchAccountSyncSnapshot() : null;
        },
        async (snapshot, key) => {
          setStage('vault-data');
          assertRestorableAppState(await decryptAccountSyncSnapshot(snapshot, key));
        },
        verifyLocalGenerationsForVaultRepair,
      );
      passwordAccepted = true;
      const record = unlocked.record;
      let vaultKey = unlocked.key;
      if (record !== localRecord) {
        // A verified, same-vault account wrapping; no local class data changed.
        await replaceVerifiedVaultRecord(localRecord, record);
      }
      if (trustThisDevice) {
        try {
          vaultKey = await rememberTrustedDevice(record, vaultKey);
        } catch (error) {
          console.warn('[Datenschutz] Gerätevertrauen konnte nicht gespeichert werden:', error);
          vaultKey = await unlockVault(record, unlockPassword, false);
          showToast('Entsperrt, aber dieses Gerät konnte nicht dauerhaft als vertrauenswürdig gespeichert werden.', 'info');
        }
      }

      // Session im flüchtigen RAM aktivieren
      setActiveVaultSession(vaultKey, record);

      // Lokalen verschlüsselten AppState laden & entschlüsseln
      setStage('vault-data');
      const success = await unlockAppVault(vaultKey);
      if (!success) {
        throw new Error('Die lokalen Daten konnten nicht entschlüsselt werden.');
      }

      setGateState('unlocked');
      showToast('Datentresor entsperrt.', 'info');
    } catch (err: any) {
      console.warn('Unlock fehlgeschlagen:', err);
      if (err instanceof VaultAccountRepairBlocked) {
        setErrorMessage(repairBlockedMessage(err));
      } else if (passwordAccepted) {
        clearActiveVaultSession();
        setErrorMessage(
          'Dein Tresor-Passwort wurde akzeptiert, aber die verschlüsselten Klassendaten konnten nicht geladen werden. ' +
          'Bitte Internetverbindung und Anmeldung mit derselben E-Mail-Adresse prüfen und erneut versuchen. ' +
          'Bitte keinen neuen Tresor einrichten.'
        );
      } else if (err?.code === 'DECRYPTION_FAILED') {
        setErrorMessage(
          'Das Tresor-Passwort passt nicht zum geladenen Datentresor oder dessen verschlüsselte Schlüsseldaten sind beschädigt. ' +
          'Bitte das richtige E-Mail-Konto prüfen und gegebenenfalls den Wiederherstellungscode verwenden.'
        );
      } else if (err?.message === 'Kein gespeicherter Datentresor gefunden.') {
        setErrorMessage('Auf diesem Gerät wurde kein Datentresor gefunden. Bitte mit deinem bestehenden KLASSIO-E-Mail-Konto anmelden. Keinen neuen Tresor anlegen.');
      } else {
        setErrorMessage(
          'Das Tresor-Passwort konnte wegen eines technischen Fehlers nicht geprüft werden. ' +
          'Bitte Verbindung, Browser und E-Mail-Anmeldung prüfen und erneut versuchen.'
        );
      }
      triggerShake();
    } finally {
      setIsProcessing(false);
    }
  };

  // 3. RECOVERY: Tresor mit 128-Bit Recovery-Code entsperren
  const handleUnlockWithRecoveryCode = async (e: React.FormEvent) => {
    e.preventDefault();
    setStage('vault-recovery');
    setErrorMessage(null);

    if (!recoveryCodeInput.trim()) {
      setErrorMessage('Bitte gib deinen 128-Bit Wiederherstellungscode ein.');
      triggerShake();
      return;
    }

    setIsProcessing(true);
    let codeAccepted = false;
    try {
      const record = await loadVaultRecord();
      if (!record) {
        throw new Error('Kein gespeicherter Datentresor gefunden.');
      }

      // Schlüsselprüfung und Datenladen sind zwei unterschiedliche Schritte:
      // Ein gültiger Code darf bei einem Netzwerk-/Sync-Fehler nicht als falsch
      // gemeldet werden. Das ist wichtig beim Wiederherstellen auf neuen Geräten.
      const unlocked = await unlockVerifiedAccountVault(
        record, recoveryCodeInput.trim(), 'recovery', trustThisDevice,
        async () => {
          setStage('vault-account');
          return (await hasEmailAccountSession()) ? fetchAccountSyncSnapshot() : null;
        },
        async (snapshot, key) => {
          setStage('vault-data');
          assertRestorableAppState(await decryptAccountSyncSnapshot(snapshot, key));
        },
        verifyLocalGenerationsForVaultRepair,
      );
      codeAccepted = true;
      if (unlocked.record !== record) await replaceVerifiedVaultRecord(record, unlocked.record);
      let vaultKey = unlocked.key;
      if (trustThisDevice) {
        try {
          vaultKey = await rememberTrustedDevice(unlocked.record, vaultKey);
        } catch (error) {
          console.warn('[Datenschutz] Gerätevertrauen konnte nicht gespeichert werden:', error);
          vaultKey = await unlockVaultWithRecoveryCode(unlocked.record, recoveryCodeInput.trim(), false);
          showToast('Wiederhergestellt, aber dieses Gerät konnte nicht dauerhaft als vertrauenswürdig gespeichert werden.', 'info');
        }
      }
      setActiveVaultSession(vaultKey, unlocked.record);

      setStage('vault-data');
      const success = await unlockAppVault(vaultKey);
      if (!success) {
        throw new Error('Der verschlüsselte Klassenstand konnte nicht geladen werden.');
      }

      setGateState('unlocked');
      showToast('Tresor mit Wiederherstellungscode entsperrt.', 'success');
    } catch (err: any) {
      console.warn('Recovery fehlgeschlagen:', err);
      if (err instanceof VaultAccountRepairBlocked) {
        setErrorMessage(repairBlockedMessage(err));
      } else if (codeAccepted) {
        // Kein halb entsperrter Zustand, wenn die Daten nicht geladen werden konnten.
        clearActiveVaultSession();
        setErrorMessage(
          'Dein Wiederherstellungscode wurde akzeptiert, aber die verschlüsselten Klassendaten konnten nicht geladen werden. ' +
          'Bitte Internetverbindung und Anmeldung mit derselben E-Mail-Adresse prüfen und erneut versuchen. ' +
          'Zur Sicherheit wurden keine Daten überschrieben.'
        );
      } else if (err?.message === 'Kein gespeicherter Datentresor gefunden.') {
        setErrorMessage(
          'Auf diesem Gerät wurde kein Datentresor gefunden. Bitte zuerst mit deinem bestehenden KLASSIO-E-Mail-Konto anmelden, damit der verschlüsselte Tresor geladen wird. Keinen neuen Tresor anlegen.'
        );
      } else if (err?.code === 'DECRYPTION_FAILED') {
        setErrorMessage(
          'Dieser Wiederherstellungscode passt nicht zum geladenen Datentresor. ' +
          'Prüfe alle acht Viererblöcke, das richtige E-Mail-Konto und ob inzwischen ein neuer Code aktiviert wurde.'
        );
      } else {
        setErrorMessage('Der Wiederherstellungscode konnte nicht geprüft werden. Prüfe das Format (acht Viererblöcke), die E-Mail-Anmeldung und die Verbindung. Es wurde nichts zurückgesetzt.');
      }
      triggerShake();
    } finally {
      setIsProcessing(false);
    }
  };

  // Return to the E-Mail sign-in without changing any encrypted records, local
  // emergency copies or cloud snapshots. Revoke only the current login cookie.
  const handleReturnToLogin = async () => {
    if (isProcessing || returningToLogin) return;
    setReturningToLogin(true);
    setStage('login-status');
    setErrorMessage(null);
    try {
      const response = await fetch('/api/access/logout', {
        method: 'POST',
        credentials: 'same-origin',
      });
      if (!response.ok) {
        throw new Error('Abmelden fehlgeschlagen.');
      }
      clearActiveVaultSession();
      // A full reload is intentional: AccessGuard must re-read the revoked
      // session cookie instead of reopening this locked vault in memory.
      window.location.replace('/login');
    } catch {
      setErrorMessage(
        'Zurück zur Anmeldung ist gerade nicht möglich. Bitte Internetverbindung prüfen und erneut versuchen. Deine verschlüsselten Daten bleiben erhalten.'
      );
      setReturningToLogin(false);
    }
  };

  const copyRecoveryCode = async () => {
    if (!generatedRecoveryCode) return;
    try {
      await navigator.clipboard.writeText(generatedRecoveryCode);
      setCodeCopied(true);
      setTimeout(() => setCodeCopied(false), 2500);
      showToast('Wiederherstellungscode in die Zwischenablage kopiert.', 'info');
    } catch {
      showToast('Kopieren fehlgeschlagen. Bitte manuell notieren.', 'error');
    }
  };

  // Wenn der Tresor entsperrt ist, rendern wir die App normal
  if (gateState === 'unlocked' && isVaultUnlocked && isAppHydrated) {
    return <>{children}</>;
  }

  // Ladezustand
  if (gateState === 'checking') {
    return (
      <div data-style="classic_light" className="min-h-screen w-full bg-app-bg flex flex-col items-center justify-center gap-4 px-6 py-12 text-center text-text-primary font-sans">
        <div role="status" aria-live="polite" className="flex flex-col items-center gap-4">
        {!errorMessage && !checkingTimedOut && <div className="w-10 h-10 border-4 border-[var(--accent)] border-t-transparent rounded-full animate-spin" />}
        <div className="flex items-center gap-2 text-[var(--text-primary)] font-semibold">
          <ShieldCheck className="w-5 h-5 text-[var(--accent)]" />
          <span>{errorMessage ? 'Datenstand konnte nicht geladen werden' : checkingTimedOut ? 'Der Start dauert länger als erwartet' : ENTRY_STAGES[stage]}</span>
        </div>
        <p className="max-w-md text-sm leading-relaxed text-[var(--text-secondary)]">
          {errorMessage || 'KLASSIO prüft den Zugang zu deinen verschlüsselten Daten.'}
        </p>
        </div>
        {(errorMessage || checkingTimedOut) && (
          <button
            type="button"
            onClick={() => window.location.reload()}
            className="min-h-11 rounded-md bg-accent px-4 py-2.5 text-sm font-semibold text-accent-text hover:bg-accent-hover"
          >
            Erneut versuchen
          </button>
        )}
        <div className="w-full max-w-md text-left"><EntrySupport stage={stage} failed={Boolean(errorMessage) || checkingTimedOut} /></div>
      </div>
    );
  }

  const flowStepLabel = gateState === 'needs_setup'
    ? setupStep === 'password' ? 'Schritt 1 von 2' : 'Schritt 2 von 2'
    : useRecoveryMode ? 'Wiederherstellung' : 'Schritt 2: Datentresor';

  return (
    <div data-style="classic_light" data-atlas-entry="vault" className="min-h-screen w-full bg-app-bg flex items-start sm:items-center justify-center px-4 py-8 sm:py-12 font-sans">
      <div className="grid w-full max-w-[1060px] min-w-0 items-center gap-8 lg:grid-cols-[minmax(0,1fr)_minmax(0,440px)]">
        <aside aria-label="KLASSIO Datenschutz" className="hidden lg:block min-w-0 rounded-lg border border-[#dce4e6] bg-[#e7f2f1] p-10 text-[#1e2d34]">
          <div className="flex items-center gap-3 text-[#116971]"><ShieldCheck size={32} aria-hidden="true"/><span className="text-xl font-bold tracking-tight">KLASSIO</span></div>
          <p className="mt-12 text-4xl font-bold leading-tight tracking-tight">Deine Klassendaten.<br/>Dein Schlüssel.</p>
          <p className="mt-4 max-w-sm text-base leading-7 text-slate-700">Anmeldung und Datentresor haben unterschiedliche Aufgaben.</p>
          <div className="mt-10 border-t border-[#bad4d4] pt-5 space-y-4 text-sm">
            <div className="flex gap-3"><KeyRound size={20} className="shrink-0 text-[#116971]" aria-hidden="true"/><div><p className="font-semibold">Anmeldung</p><p className="mt-1 text-slate-600">Der Zugang zu KLASSIO wurde bestätigt.</p></div></div>
            <div className="flex gap-3"><Lock size={20} className="shrink-0 text-[#116971]" aria-hidden="true"/><div><p className="font-semibold">Datentresor</p><p className="mt-1 text-slate-600">Das eigene Tresor-Passwort schützt deine verschlüsselten Klassendaten.</p></div></div>
          </div>
        </aside>
      <motion.div
        animate={shake ? { x: [-10, 10, -8, 8, -4, 4, 0] } : {}}
        transition={{ duration: 0.4 }}
        className="w-full max-w-md mx-auto min-w-0 bg-surface-card border border-border rounded-lg shadow-sm p-5 sm:p-8 text-text-primary"
      >
        <div className="mb-5 flex items-center justify-between gap-3 rounded-md border border-[var(--border)] bg-[var(--surface-subtle,var(--surface))] px-3.5 py-2.5 text-[11px]">
          <span className="font-semibold text-text-secondary">KLASSIO</span>
          <span className="font-semibold text-[var(--accent)]">{flowStepLabel}</span>
        </div>

        {/* Header-Bereich */}
        <div className="flex flex-col items-start mb-6">
          <div className="size-10 rounded-md bg-accent-soft flex items-center justify-center text-accent mb-3">
            {gateState === 'needs_setup' ? (
              <ShieldCheck className="size-5 text-accent" />
            ) : (
              <Lock className="size-5 text-accent" />
            )}
          </div>
          <h1 className="text-2xl font-bold tracking-tight text-text-primary">
            {gateState === 'needs_setup'
              ? 'Tresor auf diesem Gerät einrichten'
              : useRecoveryMode ? 'Tresor wiederherstellen'
                : loadedVaultFromAccount ? 'Willkommen zurück' : 'Tresor entsperren'}
          </h1>
          <p className="text-sm text-text-secondary mt-2 leading-relaxed">
            {gateState === 'needs_setup'
              ? 'Lege jetzt das Passwort fest, mit dem deine Klassendaten auf diesem Gerät geschützt werden.'
              : useRecoveryMode ? 'Nutze deinen zuvor gesicherten Wiederherstellungscode, um deinen Tresor zu öffnen.'
                : loadedVaultFromAccount ? 'Dein verschlüsselter Tresor wurde gefunden. Gib dein bisheriges Tresor-Passwort ein.'
                  : 'Deine Klassendaten sind verschlüsselt. Öffne sie mit deinem selbst gewählten Tresor-Passwort.'}
          </p>
        </div>

        {gateState === 'locked' && (
          <div className="mb-4 rounded-md border border-border bg-surface-subtle p-3 text-xs leading-relaxed text-text-secondary">
            <strong className="text-text-primary">Welcher Code gehört wohin?</strong>
            <p className="mt-1">Der E-Mail-Anmeldecode (6 Ziffern) bestätigt dein Konto. Dein selbst gewähltes Tresor-Passwort öffnet deine Klassendaten. Der lange Wiederherstellungscode ist nur für den Fall gedacht, dass du das Tresor-Passwort vergessen hast.</p>
          </div>
        )}
        {isProcessing && <p role="status" aria-live="polite" className="mb-4 rounded-md bg-surface-subtle p-3 text-sm text-text-secondary">{ENTRY_STAGES[stage]}</p>}
        {/* Fehlermeldung */}
        {errorMessage && (
          <div className="mb-5 p-3.5 bg-danger-soft border border-border rounded-md flex items-start gap-3 text-danger-text text-sm" role="alert">
            <AlertTriangle className="w-4 h-4 flex-shrink-0 mt-0.5 text-danger" />
            <div className="flex-1 leading-snug">{errorMessage}</div>
          </div>
        )}

        {/* ==================================================== */}
        {/* SETUP FLOW: Erstmalige Einrichtung */}
        {/* ==================================================== */}
        {gateState === 'needs_setup' && setupStep === 'password' && (
          <form onSubmit={handleGenerateVault} className="space-y-4">
            {hasLegacyData && (
              <div className="p-3 bg-[var(--accent-soft)] border border-[var(--accent)]/25 rounded-md flex items-start gap-2.5 text-[var(--text-primary)] text-xs">
                <FileCheck2 className="w-4 h-4 flex-shrink-0 mt-0.5 text-[var(--accent)]" />
                <p className="leading-snug">
                  Bestehende lokale Daten gefunden. Sie werden nach der Tresor-Erstellung atomar verschlüsselt.
                </p>
              </div>
            )}

            <div>
              <label htmlFor="vault-new-password" className="block text-xs font-medium text-[var(--text-secondary)] mb-1.5">
                Eigenes Tresor-Passwort
              </label>
              <div className="relative">
                <input
                  type={showPassword ? 'text' : 'password'}
                  id="vault-new-password"
                  value={password}
                  autoComplete="new-password"
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder={`Mindestens ${MIN_PASSWORD_LENGTH} Zeichen`}
                  required
                  className="w-full bg-[var(--surface-subtle,var(--surface))] border border-[var(--border)] rounded-md px-3.5 py-2.5 text-sm text-[var(--text-primary)] placeholder-[var(--text-muted)] focus:outline-none focus:border-[var(--accent)] focus:ring-1 focus:ring-[var(--accent)]"
                />
                <button
                  type="button"
                  onClick={() => setShowPassword(!showPassword)}
                  aria-label={showPassword ? 'Passwort verbergen' : 'Passwort anzeigen'}
                  className="absolute right-3 top-1/2 -translate-y-1/2 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                >
                  {showPassword ? <EyeOff size={16} /> : <Eye size={16} />}
                </button>
              </div>
            </div>

            <div>
              <label htmlFor="vault-confirm-password" className="block text-xs font-medium text-[var(--text-secondary)] mb-1.5">
                Passwort bestätigen
              </label>
              <input
                type={showPassword ? 'text' : 'password'}
                id="vault-confirm-password"
                  value={passwordConfirm}
                  autoComplete="new-password"
                onChange={(e) => setPasswordConfirm(e.target.value)}
                placeholder="Passwort wiederholen"
                required
                className="w-full bg-[var(--surface-subtle,var(--surface))] border border-[var(--border)] rounded-md px-3.5 py-2.5 text-sm text-[var(--text-primary)] placeholder-[var(--text-muted)] focus:outline-none focus:border-[var(--accent)] focus:ring-1 focus:ring-[var(--accent)]"
              />
            </div>

            <label className="flex items-start gap-2.5 p-3 rounded-md bg-[var(--surface-subtle,var(--surface))] border border-[var(--border)] cursor-pointer select-none">
              <input
                type="checkbox"
                checked={trustThisDevice}
                onChange={(e) => setTrustThisDevice(e.target.checked)}
                className="mt-0.5 rounded border-[var(--border)] bg-[var(--surface-subtle)] text-[var(--accent)] focus:ring-[var(--accent)] cursor-pointer"
              />
              <span className="text-xs leading-snug text-[var(--text-secondary)]">
                <strong className="text-[var(--text-primary)]">Diesem persönlichen Gerät 30 Tage vertrauen.</strong>
                {' '}Dann wird der Tresor nach einem Neuladen automatisch entsperrt. Nur auf einem geschützten eigenen Dienstgerät verwenden.
              </span>
            </label>

            <button
              type="submit"
              disabled={isProcessing}
              className="w-full mt-2 bg-[var(--accent)] hover:bg-accent-hover text-accent-text font-semibold min-h-11 py-2.5 px-4 rounded-md text-sm transition-colors flex items-center justify-center gap-2 cursor-pointer disabled:opacity-50"
            >
              {isProcessing ? (
                <div className="w-5 h-5 border-2 border-white/30 border-t-white rounded-full animate-spin" />
              ) : (
                <>
                  <span>Weiter zum Wiederherstellungscode</span>
                  <ArrowRight size={16} />
                </>
              )}
            </button>
          </form>
        )}

        {/* SETUP: Schritt 2 - Recovery Code anzeigen & bestätigen */}
        {gateState === 'needs_setup' && setupStep === 'recovery_code' && (
          <div className="space-y-4">
            <div className="p-3 bg-amber-500/10 border border-amber-500/30 rounded-md flex items-start gap-2.5 text-amber-600 dark:text-amber-200 text-xs">
              <KeyRound className="w-4 h-4 flex-shrink-0 mt-0.5 text-amber-500" />
              <p className="leading-snug">
                Sichere diesen 128-Bit Wiederherstellungscode sorgfältig. Wenn du dein Passwort vergisst, kannst du damit deinen Tresor wiederherstellen. Optional kannst du den Code jetzt mit deinem eigenen Mailprogramm an dich selbst senden.
              </p>
            </div>

            <div>
              <label className="block text-xs font-medium text-[var(--text-secondary)] mb-1.5">
                Dein einmaliger Wiederherstellungscode
              </label>
              <div className="bg-[var(--surface-subtle,var(--surface))] border border-[var(--border)] rounded-md p-3 font-mono text-center text-sm font-semibold tracking-wider text-emerald-600 dark:text-emerald-400 select-all break-all">
                {generatedRecoveryCode}
              </div>
              <button
                type="button"
                onClick={copyRecoveryCode}
                className="mt-2 w-full py-1.5 px-3 bg-[var(--surface-muted)] hover:bg-[var(--surface-subtle)] text-[var(--text-primary)] border border-[var(--border)] rounded-lg text-xs font-medium flex items-center justify-center gap-1.5 transition-colors cursor-pointer"
              >
                {codeCopied ? <Check size={14} className="text-emerald-500" /> : <Copy size={14} />}
                <span>{codeCopied ? 'Code kopiert!' : 'In Zwischenablage kopieren'}</span>
              </button>
              <a
                href={buildRecoveryMailto('', generatedRecoveryCode)}
                className="mt-2 w-full py-1.5 px-3 bg-[var(--surface-muted)] hover:bg-[var(--surface-subtle)] text-[var(--text-primary)] border border-[var(--border)] rounded-lg text-xs font-medium flex items-center justify-center gap-1.5 transition-colors cursor-pointer"
              >
                <Mail size={14} />
                <span>Per E-Mail sichern</span>
              </a>
              <p className="mt-2 text-[11px] leading-relaxed text-[var(--text-muted)]">
                Die E-Mail wird in deinem eigenen Mailprogramm vorbereitet. KLASSIO überträgt den Wiederherstellungscode nicht an den Server. Beachte: Wer Zugriff auf diese E-Mail hat, besitzt damit auch deinen Wiederherstellungscode.
              </p>
            </div>

            <div className="pt-2">
              <label className="flex items-start gap-2.5 cursor-pointer text-xs text-[var(--text-secondary)] select-none">
                <input
                  type="checkbox"
                  checked={codeConfirmed}
                  onChange={(e) => setCodeConfirmed(e.target.checked)}
                  className="mt-0.5 rounded border-[var(--border)] bg-[var(--surface-subtle)] text-[var(--accent)] focus:ring-[var(--accent)] cursor-pointer"
                />
                <span className="leading-snug">
                  Ich habe den Wiederherstellungscode sicher notiert oder an einem sicheren Ort gespeichert.
                </span>
              </label>
            </div>

            <div className="pt-2 flex gap-2">
              <button
                type="button"
                onClick={() => setSetupStep('password')}
                className="w-1/3 py-2.5 px-3 bg-[var(--surface-muted)] hover:bg-[var(--surface-subtle)] text-[var(--text-primary)] border border-[var(--border)] rounded-md text-xs font-medium transition-colors cursor-pointer"
              >
                Zurück
              </button>
              <button
                type="button"
                onClick={handleFinalizeSetup}
                disabled={!codeConfirmed || isProcessing}
                className="w-2/3 bg-accent hover:bg-accent-hover disabled:opacity-40 text-accent-text font-semibold min-h-11 py-2.5 px-4 rounded-md text-sm transition-colors flex items-center justify-center gap-2 cursor-pointer"
              >
                {isProcessing ? (
                  <div className="w-4 h-4 border-2 border-white/30 border-t-white rounded-full animate-spin" />
                ) : (
                  <>
                    <ShieldCheck size={16} />
                    <span>Einrichtung abschließen</span>
                  </>
                )}
              </button>
            </div>
          </div>
        )}

        {/* ==================================================== */}
        {/* UNLOCK FLOW: Tresor entsperren */}
        {/* ==================================================== */}
        {gateState === 'locked' && !useRecoveryMode && (
          <form onSubmit={handleUnlockWithPassword} className="space-y-4">
            {loadedVaultFromAccount && (
              <div data-testid="vault-account-record-found" className="rounded-md border border-border bg-success-soft p-3.5 text-xs leading-relaxed text-success-text">
                <strong>Dein Tresor wurde gefunden.</strong> Gib auf diesem neuen Gerät dein bestehendes Tresor-Passwort ein. Erst danach kann KLASSIO deinen verschlüsselten Datenstand prüfen und laden. Eine Backup-Datei ist dafür nicht nötig, sofern dein Konto-Datenstand vollständig verfügbar ist.
              </div>
            )}
            <div>
              <label htmlFor="vault-unlock-password" className="block text-xs font-medium text-[var(--text-secondary)] mb-1.5">
                Tresor-Passwort
              </label>
              <div className="relative">
                <input
                  type={showUnlockPassword ? 'text' : 'password'}
                  id="vault-unlock-password"
                  value={unlockPassword}
                  autoComplete="current-password"
                  onChange={(e) => setUnlockPassword(e.target.value)}
                  placeholder="Passwort eingeben"
                  autoFocus
                  required
                  className="w-full bg-[var(--surface-subtle,var(--surface))] border border-[var(--border)] rounded-md px-3.5 py-2.5 text-sm text-[var(--text-primary)] placeholder-[var(--text-muted)] focus:outline-none focus:border-[var(--accent)] focus:ring-1 focus:ring-[var(--accent)]"
                />
                <button
                  type="button"
                  onClick={() => setShowUnlockPassword(!showUnlockPassword)}
                  aria-label={showUnlockPassword ? 'Passwort verbergen' : 'Passwort anzeigen'}
                  className="absolute right-3 top-1/2 -translate-y-1/2 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                >
                  {showUnlockPassword ? <EyeOff size={16} /> : <Eye size={16} />}
                </button>
              </div>
            </div>

            <label className="flex items-start gap-2.5 p-3 rounded-md bg-[var(--surface-subtle,var(--surface))] border border-[var(--border)] cursor-pointer select-none">
              <input
                type="checkbox"
                checked={trustThisDevice}
                onChange={(e) => setTrustThisDevice(e.target.checked)}
                className="mt-0.5 rounded border-[var(--border)] bg-[var(--surface-subtle)] text-[var(--accent)] focus:ring-[var(--accent)] cursor-pointer"
              />
              <span className="text-xs leading-snug text-[var(--text-secondary)]">
                <strong className="text-[var(--text-primary)]">Diesem persönlichen Gerät 30 Tage vertrauen.</strong>
                {' '}Dann musst du dein Tresor-Passwort hier nicht bei jedem Neustart erneut eingeben. Der Schlüssel bleibt verschlüsselt an dieses Gerät gebunden.
              </span>
            </label>

            <button
              type="submit"
              disabled={isProcessing}
              className="w-full bg-[var(--accent)] hover:bg-accent-hover text-accent-text font-semibold min-h-11 py-2.5 px-4 rounded-md text-sm transition-colors flex items-center justify-center gap-2 cursor-pointer disabled:opacity-50"
            >
              {isProcessing ? (
                <div className="w-5 h-5 border-2 border-white/30 border-t-white rounded-full animate-spin" />
              ) : (
                <>
                  <Unlock size={16} />
                  <span>{loadedVaultFromAccount ? 'Daten laden & KLASSIO öffnen' : 'Tresor entsperren'}</span>
                </>
              )}
            </button>

            <div className="pt-2 text-center">
              <button
                type="button"
                onClick={() => {
                  setUseRecoveryMode(true);
                  setErrorMessage(null);
                }}
                className="text-xs text-[var(--accent)] hover:underline underline-offset-4 cursor-pointer"
              >
                Tresor-Passwort vergessen? Wiederherstellungscode verwenden
              </button>
            </div>
          </form>
        )}

        {/* UNLOCK: Recovery Code Modus */}
        {gateState === 'locked' && useRecoveryMode && (
          <form onSubmit={handleUnlockWithRecoveryCode} className="space-y-4">
            <div>
              <label htmlFor="vault-recovery-code" className="block text-xs font-medium text-[var(--text-secondary)] mb-1.5">
                Wiederherstellungscode
              </label>
              <p className="mb-2 text-[11px] leading-relaxed text-[var(--text-muted)]">
                Der Code besteht aus acht Viererblöcken. Falls du ihn per E-Mail gesichert hast, suche nach „KLASSIO – Wiederherstellungscode“.
              </p>
              <input
                type="text"
                id="vault-recovery-code"
                  value={recoveryCodeInput}
                onChange={(e) => setRecoveryCodeInput(e.target.value)}
                placeholder="XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX"
                autoComplete="off"
                spellCheck={false}
                autoFocus
                required
                className="w-full bg-[var(--surface-subtle,var(--surface))] border border-[var(--border)] rounded-md px-3.5 py-2.5 text-sm font-mono text-[var(--text-primary)] placeholder-[var(--text-muted)] focus:outline-none focus:border-[var(--accent)] focus:ring-1 focus:ring-[var(--accent)]"
              />
            </div>

            <label className="flex items-start gap-2.5 p-3 rounded-md bg-[var(--surface-subtle,var(--surface))] border border-[var(--border)] cursor-pointer select-none">
              <input
                type="checkbox"
                checked={trustThisDevice}
                onChange={(e) => setTrustThisDevice(e.target.checked)}
                className="mt-0.5 rounded border-[var(--border)] bg-[var(--surface-subtle)] text-[var(--accent)] focus:ring-[var(--accent)] cursor-pointer"
              />
              <span className="text-xs leading-snug text-[var(--text-secondary)]">
                Diesem persönlichen Gerät nach der Wiederherstellung 30 Tage vertrauen.
              </span>
            </label>

            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => {
                  setUseRecoveryMode(false);
                  setErrorMessage(null);
                }}
                className="w-1/3 py-2.5 px-3 bg-[var(--surface-muted)] hover:bg-[var(--surface-subtle)] text-[var(--text-primary)] border border-[var(--border)] rounded-md text-xs font-medium transition-colors cursor-pointer"
              >
                Zurück
              </button>
              <button
                type="submit"
                disabled={isProcessing}
                className="w-2/3 bg-accent hover:bg-accent-hover text-accent-text font-semibold min-h-11 py-2.5 px-4 rounded-md text-sm transition-colors flex items-center justify-center gap-2 cursor-pointer disabled:opacity-50"
              >
                {isProcessing ? (
                  <div className="w-4 h-4 border-2 border-white/30 border-t-white rounded-full animate-spin" />
                ) : (
                  <>
                    <KeyRound size={15} />
                    <span>Mit Code entsperren</span>
                  </>
                )}
              </button>
            </div>
          </form>
        )}
        {/* Always offer a way back after e-mail authentication, whether the
            teacher selected a password or recovery code. */}
        {gateState === 'locked' && (
          <div className="mt-5 pt-4 border-t border-[var(--border)] text-center">
            <button
              type="button"
              onClick={() => void handleReturnToLogin()}
              disabled={isProcessing || returningToLogin}
              data-testid="vault-return-to-login"
              className="inline-flex items-center justify-center gap-2 rounded-lg px-3 py-2 text-xs font-semibold text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--surface-muted)] disabled:opacity-50"
            >
              {returningToLogin ? 'Zur Anmeldung wechseln …' : '← Zurück zur Anmeldung / E-Mail ändern'}
            </button>
            <p className="mt-1 text-[11px] leading-relaxed text-[var(--text-muted)]">
              Meldet nur dieses Gerät ab. Deine Klassen, Backups und verschlüsselten Daten bleiben gespeichert.
            </p>
          </div>
        )}

        <div className="mt-5"><EntrySupport stage={errorMessage || isProcessing || returningToLogin ? stage : gateState === 'needs_setup' ? setupStep === 'password' ? 'vault-create' : 'vault-save' : useRecoveryMode ? 'vault-recovery' : 'vault-password'} failed={Boolean(errorMessage)} /></div>
        {/* Footer-Info */}
        <div className="mt-6 pt-4 border-t border-[var(--border)] text-center">
          <span className="inline-flex items-center gap-1.5 text-[11px] text-[var(--text-muted)] font-medium" title="AES-GCM-256 · Das Passwort verlässt dieses Gerät nicht">
            <Shield size={12} className="text-[var(--text-muted)]" />
            Ende-zu-Ende verschlüsselt · kein Klartext auf dem Server
          </span>
        </div>
      </motion.div>
      </div>
    </div>
  );
}
