import { createClient, type SupabaseClient } from '@supabase/supabase-js';

const CHUNK_SIZE = 3500;
const COOKIE_MAX_AGE_SEC = 60 * 60 * 24 * 365; // 1 year
export const AUTH_STORAGE_KEY = 'qv-auth-token';

export interface CookieStore {
  getAll(): Record<string, string>;
  set(name: string, value: string, maxAgeSec: number): void;
  remove(name: string): void;
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

function getBrowserCookieStore(): CookieStore | null {
  if (typeof document === 'undefined') return null;
  const isHttps =
    typeof window !== 'undefined' && window.location?.protocol === 'https:';
  const secureFlag = isHttps ? '; Secure' : '';

  return {
    getAll() {
      const result: Record<string, string> = {};
      const raw = document.cookie || '';
      if (!raw) return result;
      for (const part of raw.split(';')) {
        const eq = part.indexOf('=');
        if (eq <= 0) continue;
        const name = part.slice(0, eq).trim();
        const val = part.slice(eq + 1).trim();
        try {
          result[name] = decodeURIComponent(val);
        } catch {
          result[name] = val;
        }
      }
      return result;
    },
    set(name: string, value: string, maxAgeSec: number) {
      document.cookie = `${name}=${encodeURIComponent(value)}; path=/; max-age=${maxAgeSec}; SameSite=Lax${secureFlag}`;
    },
    remove(name: string) {
      document.cookie = `${name}=; path=/; max-age=0; SameSite=Lax${secureFlag}`;
    },
  };
}

function getBrowserLocalStorage(): StorageLike | null {
  try {
    if (typeof localStorage === 'undefined') return null;
    return localStorage;
  } catch {
    return null;
  }
}

/**
 * First-party cookie-backed storage adapter (with chunking for >3.5KB payloads
 * and localStorage fallback) so Supabase auth sessions persist reliably across reloads.
 */
export function createCookieBackedStorage(
  cookieStore: CookieStore | null = getBrowserCookieStore(),
  fallbackStorage: StorageLike | null = getBrowserLocalStorage()
): StorageLike {
  const clearChunks = (key: string) => {
    if (!cookieStore) return;
    cookieStore.remove(key);
    const all = cookieStore.getAll();
    for (let i = 0; `${key}.${i}` in all; i++) {
      cookieStore.remove(`${key}.${i}`);
    }
  };

  return {
    getItem(key: string): string | null {
      if (cookieStore) {
        const all = cookieStore.getAll();
        if (key in all) {
          return all[key];
        }
        if (`${key}.0` in all) {
          let combined = '';
          for (let i = 0; `${key}.${i}` in all; i++) {
            combined += all[`${key}.${i}`];
          }
          return combined;
        }
      }
      const direct = fallbackStorage?.getItem(key) ?? null;
      if (direct !== null) return direct;

      // Migrate legacy Supabase default localStorage key (`sb-<ref>-auth-token`) on first load
      if (key === AUTH_STORAGE_KEY && typeof localStorage !== 'undefined') {
        try {
          for (let i = 0; i < localStorage.length; i++) {
            const legacyKey = localStorage.key(i);
            if (legacyKey && /^sb-.*-auth-token$/.test(legacyKey)) {
              const legacyVal = localStorage.getItem(legacyKey);
              if (legacyVal) {
                this.setItem(key, legacyVal);
                return legacyVal;
              }
            }
          }
        } catch {
          // ignore
        }
      }
      return null;
    },
    setItem(key: string, value: string): void {
      if (cookieStore) {
        clearChunks(key);
        if (value.length <= CHUNK_SIZE) {
          cookieStore.set(key, value, COOKIE_MAX_AGE_SEC);
        } else {
          for (let i = 0, offset = 0; offset < value.length; i++, offset += CHUNK_SIZE) {
            cookieStore.set(`${key}.${i}`, value.slice(offset, offset + CHUNK_SIZE), COOKIE_MAX_AGE_SEC);
          }
        }
      }
      try {
        fallbackStorage?.setItem(key, value);
      } catch {
        // ignore storage quota errors
      }
    },
    removeItem(key: string): void {
      clearChunks(key);
      try {
        fallbackStorage?.removeItem(key);
      } catch {
        // ignore
      }
    },
  };
}

const supabaseUrl =
  typeof import.meta !== 'undefined' && import.meta.env
    ? import.meta.env.VITE_SUPABASE_URL
    : undefined;
const supabaseAnonKey =
  typeof import.meta !== 'undefined' && import.meta.env
    ? import.meta.env.VITE_SUPABASE_ANON_KEY
    : undefined;

export function isSupabaseConfigured(): boolean {
  return Boolean(supabaseUrl && supabaseAnonKey);
}

export const supabase: SupabaseClient | null =
  supabaseUrl && supabaseAnonKey
    ? createClient(supabaseUrl, supabaseAnonKey, {
        auth: {
          storage: createCookieBackedStorage(),
          storageKey: AUTH_STORAGE_KEY,
          persistSession: true,
          autoRefreshToken: true,
          detectSessionInUrl: false,
        },
      })
    : null;
