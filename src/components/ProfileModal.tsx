import React, { useEffect, useRef, useState } from 'react';
import { signInWithUsername, signUpWithUsername } from '../lib/auth';
import { isSupabaseConfigured } from '../lib/supabase';
import type { SyncStatus, UserProfile } from '../types/book';

const ONE_GB_BYTES = 1024 * 1024 * 1024;

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function formatSyncTime(ts: number | null): string {
  if (!ts) return 'Not synced yet';
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 10) return 'Just now';
  if (diffSec < 60) return `${diffSec}s ago`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function getSyncBadge(status: SyncStatus): {
  label: string;
  dotClass: string;
  pillClass: string;
} {
  switch (status) {
    case 'synced':
      return {
        label: 'Synced',
        dotClass: 'bg-emerald-600',
        pillClass: 'border-emerald-800/20 bg-emerald-900/10 text-emerald-950',
      };
    case 'syncing':
      return {
        label: 'Syncing...',
        dotClass: 'bg-amber-500 animate-pulse',
        pillClass: 'border-amber-800/20 bg-amber-900/10 text-amber-950',
      };
    case 'offline':
      return {
        label: 'Offline',
        dotClass: 'bg-stone-400',
        pillClass: 'border-stone-500/25 bg-stone-500/10 text-stone-700',
      };
    case 'error':
      return {
        label: 'Error',
        dotClass: 'bg-rose-600',
        pillClass: 'border-rose-800/25 bg-rose-900/10 text-rose-950',
      };
    default:
      return {
        label: 'Local',
        dotClass: 'bg-stone-400',
        pillClass: 'border-stone-500/20 bg-stone-500/10 text-stone-700',
      };
  }
}

export interface ProfileModalProps {
  isOpen: boolean;
  onClose: () => void;
  profile: UserProfile | null;
  syncStatus: SyncStatus;
  lastSyncedAt: number | null;
  syncError: string | null;
  onAuthSuccess: (profile: UserProfile) => Promise<void>;
  onSyncNow: () => Promise<void>;
  onSignOut: () => Promise<void>;
}

export function ProfileModal({
  isOpen,
  onClose,
  profile,
  syncStatus,
  lastSyncedAt,
  syncError,
  onAuthSuccess,
  onSyncNow,
  onSignOut,
}: ProfileModalProps) {
  const [authTab, setAuthTab] = useState<'signup' | 'signin'>('signup');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [formError, setFormError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const dialogRef = useRef<HTMLDivElement | null>(null);
  const prevFocusRef = useRef<HTMLElement | null>(null);
  const onCloseRef = useRef(onClose);
  const submittingRef = useRef(submitting);

  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  useEffect(() => {
    submittingRef.current = submitting;
  }, [submitting]);

  useEffect(() => {
    if (!isOpen) return;
    setFormError(null);
    setPassword('');
    if (profile?.isGuest) {
      setAuthTab('signup');
    }
  }, [isOpen, profile?.isGuest]);

  useEffect(() => {
    if (!isOpen) return;
    prevFocusRef.current = document.activeElement as HTMLElement | null;
    const focusTimer = window.setTimeout(() => {
      dialogRef.current?.focus();
    }, 0);

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !submittingRef.current) {
        onCloseRef.current();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.clearTimeout(focusTimer);
      window.removeEventListener('keydown', onKeyDown);
      prevFocusRef.current?.focus();
    };
  }, [isOpen]);

  if (!isOpen) return null;

  const configured = isSupabaseConfigured();
  const badge = getSyncBadge(syncStatus);
  const storageBytes = profile?.storageBytes ?? 0;
  const storagePct = Math.min(100, (storageBytes / ONE_GB_BYTES) * 100);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);
    setSubmitting(true);
    try {
      const nextProfile =
        authTab === 'signup'
          ? await signUpWithUsername(username, password)
          : await signInWithUsername(username, password);
      await onAuthSuccess(nextProfile);
      setUsername('');
      setPassword('');
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Authentication failed.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleSyncClick = async () => {
    setFormError(null);
    setSubmitting(true);
    try {
      await onSyncNow();
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Sync failed.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleSignOutClick = async () => {
    setFormError(null);
    setSubmitting(true);
    try {
      await onSignOut();
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Could not sign out.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/35 px-4 backdrop-blur-[1px] overscroll-contain"
      role="dialog"
      aria-modal="true"
      aria-labelledby="profile-modal-title"
      onClick={(e) => {
        if (e.target === e.currentTarget && !submitting) {
          onClose();
        }
      }}
    >
      <div
        ref={dialogRef}
        tabIndex={-1}
        className="relative w-full max-w-md rounded-[3px] border border-[#C9BEA8] bg-[#F4EEE2] p-6 text-[#2A231C] shadow-2xl overscroll-contain focus:outline-none"
      >
        <div className="flex items-start justify-between gap-3 border-b border-[#D8CEBC] pb-3">
          <div>
            <p className="font-hand-patrick text-[11px] uppercase tracking-[0.2em] text-[#7A6B59]">
              Library Ledger
            </p>
            <h1 id="profile-modal-title" className="mt-0.5 font-serif text-xl font-semibold text-[#2A231C]">
              {profile && !profile.isGuest && profile.username
                ? `@${profile.username}`
                : 'Cloud Shelf'}
            </h1>
          </div>

          <div className="flex items-center gap-2">
            <span
              className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 font-hand-patrick text-xs ${badge.pillClass}`}
            >
              <span className={`h-2 w-2 rounded-full ${badge.dotClass}`} />
              {badge.label}
            </span>
            <button
              type="button"
              onClick={onClose}
              disabled={submitting}
              aria-label="Close library account modal"
              className="rounded-full px-2 py-1 font-hand-kalam text-sm text-[#6E604E] hover:bg-black/5 hover:text-[#2A231C] disabled:opacity-50"
            >
              ✕
            </button>
          </div>
        </div>

        {!configured ? (
          <div className="mt-4 rounded-[2px] border border-[#D8CEBC] bg-[#FAF6EC] p-4 text-sm text-[#5C5042]">
            Cloud sync is not configured in this environment. Your books, notes, and reading
            progress remain saved locally in this browser.
          </div>
        ) : (
          <>
            <div className="mt-3 flex items-center justify-between text-xs text-[#6E604E]">
              <span>Last synced: {formatSyncTime(lastSyncedAt)}</span>
              {profile?.isGuest && (
                <span className="rounded-[2px] border border-[#C9BEA8] bg-[#FAF6EC] px-2 py-0.5 font-hand-patrick text-[11px] text-[#5B4D3D]">
                  Guest (Synced)
                </span>
              )}
            </div>

            {syncError && (
              <p className="mt-3 rounded-[2px] border border-rose-800/25 bg-rose-900/10 px-3 py-2 text-xs text-rose-950">
                {syncError}
              </p>
            )}

            {formError && (
              <p
                role="alert"
                className="mt-3 rounded-[2px] border border-rose-800/25 bg-rose-900/10 px-3 py-2 text-xs text-rose-950"
              >
                {formError}
              </p>
            )}

            {profile && !profile.isGuest ? (
              <div className="mt-5 space-y-4">
                <div className="rounded-[2px] border border-[#D8CEBC] bg-[#FAF6EC] p-4">
                  <div className="flex items-center justify-between text-xs text-[#5C5042]">
                    <span>Source file storage</span>
                    <span className="font-medium text-[#2A231C]">
                      {formatBytes(storageBytes)} / 1 GB free tier
                    </span>
                  </div>
                  <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-[#E5DCCB]">
                    <div
                      className="h-full rounded-full bg-[#6B543B] transition-all duration-300"
                      style={{ width: `${Math.max(storageBytes > 0 ? 2 : 0, storagePct)}%` }}
                    />
                  </div>
                </div>

                <div className="flex items-center gap-3">
                  <button
                    type="button"
                    onClick={handleSyncClick}
                    disabled={submitting || syncStatus === 'syncing'}
                    className="flex-1 rounded-[2px] border border-[#5B4732] bg-[#5B4732] px-4 py-2 font-hand-kalam text-sm text-[#FAF6EC] transition-colors hover:bg-[#493826] disabled:opacity-50"
                  >
                    {syncStatus === 'syncing' ? 'Syncing...' : 'Sync Now'}
                  </button>
                  <button
                    type="button"
                    onClick={handleSignOutClick}
                    disabled={submitting}
                    className="rounded-[2px] border border-[#C9BEA8] bg-[#FAF6EC] px-4 py-2 font-hand-kalam text-sm text-[#4A3D2F] transition-colors hover:bg-[#EDE4D3] disabled:opacity-50"
                  >
                    Sign Out
                  </button>
                </div>
              </div>
            ) : (
              <div className="mt-4">
                <div className="flex border-b border-[#D8CEBC]">
                  <button
                    type="button"
                    onClick={() => {
                      setAuthTab('signup');
                      setFormError(null);
                    }}
                    className={`flex-1 pb-2 font-hand-kalam text-sm transition-colors ${
                      authTab === 'signup'
                        ? 'border-b-2 border-[#5B4732] font-semibold text-[#2A231C]'
                        : 'text-[#7A6B59] hover:text-[#2A231C]'
                    }`}
                  >
                    {profile?.isGuest ? 'Claim this library' : 'Create Account'}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setAuthTab('signin');
                      setFormError(null);
                    }}
                    className={`flex-1 pb-2 font-hand-kalam text-sm transition-colors ${
                      authTab === 'signin'
                        ? 'border-b-2 border-[#5B4732] font-semibold text-[#2A231C]'
                        : 'text-[#7A6B59] hover:text-[#2A231C]'
                    }`}
                  >
                    Sign In
                  </button>
                </div>

                <p className="mt-3 text-xs leading-relaxed text-[#5C5042]">
                  {authTab === 'signup'
                    ? profile?.isGuest
                      ? 'Choose a username and password to keep your current guest shelf across devices.'
                      : 'Create a quiet username and password to sync your shelf across devices.'
                    : 'Sign in with your username and password to merge and sync your cloud library.'}
                </p>

                <form onSubmit={handleSubmit} className="mt-3 space-y-3">
                  <div>
                    <label
                      htmlFor="quiet-username"
                      className="block font-hand-patrick text-xs uppercase tracking-wider text-[#6E604E]"
                    >
                      Username
                    </label>
                    <input
                      id="quiet-username"
                      name="username"
                      type="text"
                      required
                      autoComplete="username"
                      autoCorrect="off"
                      autoCapitalize="none"
                      spellCheck={false}
                      aria-invalid={Boolean(formError)}
                      value={username}
                      onChange={(e) => setUsername(e.target.value)}
                      placeholder="e.g. reader_01"
                      disabled={submitting}
                      className="mt-1 w-full rounded-[2px] border border-[#C9BEA8] bg-[#FAF6EC] px-3 py-2 text-sm text-[#2A231C] placeholder:text-[#A39582] focus:border-[#5B4732] focus-visible:outline-2 focus-visible:outline-offset-2"
                    />
                  </div>

                  <div>
                    <label
                      htmlFor="quiet-password"
                      className="block font-hand-patrick text-xs uppercase tracking-wider text-[#6E604E]"
                    >
                      Password
                    </label>
                    <input
                      id="quiet-password"
                      name="password"
                      type="password"
                      required
                      minLength={6}
                      autoComplete={authTab === 'signup' ? 'new-password' : 'current-password'}
                      aria-describedby="quiet-password-help"
                      aria-invalid={Boolean(formError)}
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      placeholder="At least 6 characters"
                      disabled={submitting}
                      className="mt-1 w-full rounded-[2px] border border-[#C9BEA8] bg-[#FAF6EC] px-3 py-2 text-sm text-[#2A231C] placeholder:text-[#A39582] focus:border-[#5B4732] focus-visible:outline-2 focus-visible:outline-offset-2"
                    />
                    <p id="quiet-password-help" className="mt-1 text-[11px] text-[#7A6B59]">
                      At least 6 characters.
                    </p>
                  </div>

                  <div className="flex items-center gap-2 pt-1">
                    <button
                      type="submit"
                      disabled={submitting}
                      className="flex-1 rounded-[2px] border border-[#5B4732] bg-[#5B4732] px-4 py-2 font-hand-kalam text-sm text-[#FAF6EC] transition-colors hover:bg-[#493826] disabled:opacity-50"
                    >
                      {submitting
                        ? 'Please wait...'
                        : authTab === 'signup'
                          ? profile?.isGuest
                            ? 'Claim Library'
                            : 'Create Account'
                          : 'Sign In'}
                    </button>
                    {profile && (
                      <button
                        type="button"
                        onClick={handleSyncClick}
                        disabled={submitting || syncStatus === 'syncing'}
                        className="rounded-[2px] border border-[#C9BEA8] bg-[#FAF6EC] px-3 py-2 font-hand-kalam text-sm text-[#4A3D2F] transition-colors hover:bg-[#EDE4D3] disabled:opacity-50"
                      >
                        Sync
                      </button>
                    )}
                  </div>
                </form>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}
