import type { User } from '@supabase/supabase-js';
import type { UserProfile } from '../types/book';
import { supabase } from './supabase';

interface ProfileRow {
  id: string;
  username: string | null;
  is_guest: boolean;
  storage_bytes: number | null;
}

function mapProfileRow(row: ProfileRow): UserProfile {
  return {
    id: row.id,
    username: row.username ?? null,
    isGuest: Boolean(row.is_guest),
    storageBytes: Number(row.storage_bytes ?? 0),
  };
}

export function validateUsername(username: string): string | null {
  const trimmed = username.trim();
  if (trimmed.length < 3) {
    return 'Username must be at least 3 characters.';
  }
  if (trimmed.length > 24) {
    return 'Username must be 24 characters or fewer.';
  }
  if (!/^[a-zA-Z0-9_.-]+$/.test(trimmed)) {
    return 'Username can only contain letters, numbers, underscores, dots, and hyphens.';
  }
  return null;
}

export function usernameToInternalEmail(username: string): string {
  return `${username.trim().toLowerCase()}@quietvolume.local`;
}

async function ensureProfileRow(
  user: User,
  overrides?: { username?: string | null; is_guest?: boolean }
): Promise<UserProfile> {
  if (!supabase) {
    throw new Error('Supabase is not configured.');
  }

  if (!overrides) {
    const { data: existing, error: selectError } = await supabase
      .from('profiles')
      .select('id, username, is_guest, storage_bytes')
      .eq('id', user.id)
      .maybeSingle();

    if (selectError) {
      throw selectError;
    }
    if (existing) {
      return mapProfileRow(existing as ProfileRow);
    }
  }

  const payload: {
    id: string;
    is_guest: boolean;
    username?: string | null;
    updated_at: string;
  } = {
    id: user.id,
    is_guest: overrides?.is_guest ?? user.is_anonymous ?? true,
    updated_at: new Date().toISOString(),
  };

  if (overrides?.username !== undefined) {
    payload.username = overrides.username;
  }

  const { data: upserted, error: upsertError } = await supabase
    .from('profiles')
    .upsert(payload, { onConflict: 'id' })
    .select('id, username, is_guest, storage_bytes')
    .single();

  if (upsertError) {
    throw upsertError;
  }

  return mapProfileRow(upserted as ProfileRow);
}

export async function ensureSession(): Promise<UserProfile | null> {
  if (!supabase) return null;

  try {
    const { data: sessionData, error: sessionError } = await supabase.auth.getSession();
    if (sessionError) {
      return null;
    }

    let user = sessionData.session?.user ?? null;
    if (!user) {
      const { data: refreshed } = await supabase.auth.refreshSession();
      user = refreshed.session?.user ?? null;
    }
    if (!user) {
      const { data: anonData, error: anonError } = await supabase.auth.signInAnonymously();
      if (anonError || !anonData.user) {
        return null;
      }
      user = anonData.user;
    }

    return await ensureProfileRow(user);
  } catch {
    return null;
  }
}

export async function getCurrentProfile(): Promise<UserProfile | null> {
  if (!supabase) return null;

  try {
    const { data: sessionData, error: sessionError } = await supabase.auth.getSession();
    if (sessionError || !sessionData.session?.user) {
      return null;
    }

    return await ensureProfileRow(sessionData.session.user);
  } catch {
    return null;
  }
}

export async function signUpWithUsername(
  username: string,
  password: string
): Promise<UserProfile> {
  if (!supabase) {
    throw new Error('Cloud sync is not configured.');
  }

  const usernameError = validateUsername(username);
  if (usernameError) {
    throw new Error(usernameError);
  }
  if (password.length < 6) {
    throw new Error('Password must be at least 6 characters.');
  }

  const cleanUsername = username.trim();
  const email = usernameToInternalEmail(cleanUsername);

  const { data: sessionData } = await supabase.auth.getSession();
  const currentUser = sessionData.session?.user;

  let user: User | null = null;

  if (currentUser?.is_anonymous) {
    // Upgrade anonymous guest account in-place so existing user.id and volumes stay attached.
    const { data, error } = await supabase.auth.updateUser({ email, password });
    if (error) {
      throw error;
    }
    user = data.user;
  } else {
    const { data, error } = await supabase.auth.signUp({ email, password });
    if (error) {
      if (/confirm/i.test(error.message)) {
        throw new Error(
          'Email confirmation is enabled in Supabase. Please disable "Confirm email" in Supabase Auth settings for username-only accounts.'
        );
      }
      throw error;
    }
    if (data.user && !data.session) {
      throw new Error(
        'Email confirmation is enabled in Supabase. Please disable "Confirm email" in Supabase Auth settings for username-only accounts.'
      );
    }
    user = data.user;
  }

  if (!user) {
    throw new Error('Could not create account.');
  }

  return ensureProfileRow(user, { username: cleanUsername, is_guest: false });
}

export async function signInWithUsername(
  username: string,
  password: string
): Promise<UserProfile> {
  if (!supabase) {
    throw new Error('Cloud sync is not configured.');
  }

  const usernameError = validateUsername(username);
  if (usernameError) {
    throw new Error(usernameError);
  }
  if (!password) {
    throw new Error('Password is required.');
  }

  const cleanUsername = username.trim();
  const email = usernameToInternalEmail(cleanUsername);

  const { data, error } = await supabase.auth.signInWithPassword({ email, password });
  if (error) {
    if (/email not confirmed/i.test(error.message)) {
      throw new Error(
        'Email confirmation is enabled in Supabase. Please disable "Confirm email" in Supabase Auth settings for username-only accounts.'
      );
    }
    throw error;
  }
  if (!data.user) {
    throw new Error('Sign in failed.');
  }

  const { data: existingProfile } = await supabase
    .from('profiles')
    .select('id, username, is_guest, storage_bytes')
    .eq('id', data.user.id)
    .maybeSingle();

  if (existingProfile && (existingProfile as ProfileRow).username) {
    return mapProfileRow(existingProfile as ProfileRow);
  }

  return ensureProfileRow(data.user, { username: cleanUsername, is_guest: false });
}

export async function signOutAndResetGuest(): Promise<UserProfile | null> {
  if (!supabase) return null;

  await supabase.auth.signOut();
  return ensureSession();
}
