import type { BookVolume, ReaderSettings } from '../types/book';
import { removeVolume, sanitizeSettings } from './storage';
import { supabase } from './supabase';

const DEBOUNCE_MS = 1500;
const SETTINGS_UPDATED_AT_KEY = 'quiet_volume_settings_updated_at_v1';
const volumeTimers = new Map<string, ReturnType<typeof setTimeout>>();
const pendingVolumes = new Map<string, { userId: string; volume: BookVolume }>();
let settingsTimer: ReturnType<typeof setTimeout> | null = null;
let pendingSettings: { userId: string; settings: ReaderSettings; updatedAt: number } | null = null;
let flushListenersAttached = false;

function getLocalSettingsUpdatedAt(): number {
  try {
    if (typeof localStorage === 'undefined') return 0;
    return Number(localStorage.getItem(SETTINGS_UPDATED_AT_KEY) || 0) || 0;
  } catch {
    return 0;
  }
}

function setLocalSettingsUpdatedAt(ts: number): void {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(SETTINGS_UPDATED_AT_KEY, String(ts));
  } catch {
    // ignore
  }
}

function annotationCount(volume: BookVolume): number {
  return volume.notes.length + Object.keys(volume.highlights).length;
}

function volumeTimestamp(volume: BookVolume): number {
  return volume.updatedAt ?? volume.lastOpenedAt ?? 0;
}

function isStarterModified(volume: BookVolume): boolean {
  return volume.lastOpenedAt > volume.createdAt || annotationCount(volume) > 0;
}

function sanitizeStorageFileName(name: string): string {
  return (
    name
      .replace(/[/\\]+/g, '_')
      .replace(/[^a-zA-Z0-9._-]/g, '_')
      .replace(/^\.+/, '_') || 'file'
  );
}

function volumeToRow(userId: string, volume: BookVolume) {
  return {
    user_id: userId,
    id: volume.id,
    title: volume.title,
    author: volume.author ?? null,
    data: volume,
    last_opened_at: volume.lastOpenedAt,
    updated_at: volume.updatedAt ?? Date.now(),
    deleted: false,
  };
}

export function mergeVolumesLWW(
  local: BookVolume[],
  remote: BookVolume[],
  deletedAtById?: Map<string, number>
): { merged: BookVolume[]; toPush: BookVolume[]; deletedIds: string[] } {
  const localMap = new Map<string, BookVolume>();
  const remoteMap = new Map<string, BookVolume>();

  for (const v of local) localMap.set(v.id, v);
  for (const v of remote) remoteMap.set(v.id, v);

  const allIds = new Set([
    ...localMap.keys(),
    ...remoteMap.keys(),
    ...(deletedAtById ? deletedAtById.keys() : []),
  ]);
  const merged: BookVolume[] = [];
  const toPush: BookVolume[] = [];
  const deletedIds: string[] = [];

  for (const id of allIds) {
    const l = localMap.get(id);
    const r = remoteMap.get(id);
    const deletedAt = deletedAtById?.get(id);

    if (deletedAt !== undefined) {
      if (l && volumeTimestamp(l) > deletedAt) {
        merged.push(l);
        if (!l.isStarter || isStarterModified(l)) {
          toPush.push(l);
        }
      } else if (l) {
        deletedIds.push(id);
      }
      continue;
    }

    if (l && r) {
      const lTs = volumeTimestamp(l);
      const rTs = volumeTimestamp(r);
      if (lTs > rTs) {
        merged.push(l);
        toPush.push(l);
      } else if (rTs > lTs) {
        merged.push(r);
      } else if (annotationCount(l) > annotationCount(r)) {
        merged.push(l);
        toPush.push(l);
      } else {
        merged.push(r);
      }
    } else if (l) {
      merged.push(l);
      if (!l.isStarter) {
        toPush.push(l);
      }
    } else if (r) {
      merged.push(r);
    }
  }

  merged.sort((a, b) => b.lastOpenedAt - a.lastOpenedAt);
  return { merged, toPush, deletedIds };
}

export async function syncAll(
  userId: string,
  localVolumes: BookVolume[],
  localSettings: ReaderSettings
): Promise<{ volumes: BookVolume[]; settings: ReaderSettings }> {
  if (!supabase) {
    return { volumes: localVolumes, settings: localSettings };
  }

  const [volumesRes, settingsRes] = await Promise.all([
    supabase
      .from('volumes')
      .select('id, updated_at, deleted, data')
      .eq('user_id', userId),
    supabase
      .from('user_settings')
      .select('settings, updated_at')
      .eq('user_id', userId)
      .maybeSingle(),
  ]);

  if (volumesRes.error) {
    throw volumesRes.error;
  }
  if (settingsRes.error) {
    throw settingsRes.error;
  }

  const remoteVolumes: BookVolume[] = [];
  const deletedAtById = new Map<string, number>();

  for (const row of volumesRes.data ?? []) {
    if (row.deleted) {
      deletedAtById.set(row.id as string, Number(row.updated_at ?? 0));
    } else {
      const v = row.data as BookVolume | null;
      if (v && v.id) {
        remoteVolumes.push(v);
      }
    }
  }

  const { merged, toPush, deletedIds } = mergeVolumesLWW(
    localVolumes,
    remoteVolumes,
    deletedAtById
  );

  for (const id of deletedIds) {
    await removeVolume(id).catch(() => {});
  }

  if (toPush.length > 0) {
    const { error: pushError } = await supabase
      .from('volumes')
      .upsert(
        toPush.map((v) => volumeToRow(userId, v)),
        { onConflict: 'user_id,id' }
      );
    if (pushError) {
      throw pushError;
    }
  }

  const remoteSettings = settingsRes.data?.settings as Partial<ReaderSettings> | undefined;
  const remoteUpdatedAt = Number(settingsRes.data?.updated_at ?? 0);
  const localUpdatedAt = getLocalSettingsUpdatedAt();
  let resolvedSettings = localSettings;

  if (
    remoteSettings &&
    Object.keys(remoteSettings).length > 0 &&
    remoteUpdatedAt >= localUpdatedAt
  ) {
    resolvedSettings = sanitizeSettings({ ...localSettings, ...remoteSettings });
    setLocalSettingsUpdatedAt(remoteUpdatedAt);
  } else {
    const clean = sanitizeSettings(localSettings);
    const ts = localUpdatedAt || Date.now();
    const { error: upsertSettingsError } = await supabase
      .from('user_settings')
      .upsert(
        {
          user_id: userId,
          settings: clean,
          updated_at: ts,
        },
        { onConflict: 'user_id' }
      );
    if (upsertSettingsError) {
      throw upsertSettingsError;
    }
    setLocalSettingsUpdatedAt(ts);
  }

  return { volumes: merged, settings: resolvedSettings };
}

export function cancelPendingSyncs(): void {
  for (const timer of volumeTimers.values()) {
    clearTimeout(timer);
  }
  volumeTimers.clear();
  pendingVolumes.clear();
  if (settingsTimer) {
    clearTimeout(settingsTimer);
    settingsTimer = null;
  }
  pendingSettings = null;
}

export function flushPendingSyncs(): void {
  if (!supabase) return;

  for (const [volumeId, timer] of volumeTimers.entries()) {
    clearTimeout(timer);
    volumeTimers.delete(volumeId);
  }
  for (const [volumeId, entry] of pendingVolumes.entries()) {
    pendingVolumes.delete(volumeId);
    void supabase
      .from('volumes')
      .upsert(volumeToRow(entry.userId, entry.volume), { onConflict: 'user_id,id' });
  }

  if (settingsTimer) {
    clearTimeout(settingsTimer);
    settingsTimer = null;
  }
  if (pendingSettings) {
    const entry = pendingSettings;
    pendingSettings = null;
    void supabase
      .from('user_settings')
      .upsert(
        {
          user_id: entry.userId,
          settings: sanitizeSettings(entry.settings),
          updated_at: entry.updatedAt,
        },
        { onConflict: 'user_id' }
      );
  }
}

function ensureFlushListeners(): void {
  if (flushListenersAttached || typeof window === 'undefined') return;
  flushListenersAttached = true;
  window.addEventListener('pagehide', flushPendingSyncs);
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') {
        flushPendingSyncs();
      }
    });
  }
}

export function pushVolumeDebounced(
  userId: string,
  volume: BookVolume,
  onSyncError?: (error: unknown) => void
): void {
  if (!supabase) return;
  if (volume.isStarter && !isStarterModified(volume)) return;
  ensureFlushListeners();

  const existing = volumeTimers.get(volume.id);
  if (existing) clearTimeout(existing);
  pendingVolumes.set(volume.id, { userId, volume });

  const timer = setTimeout(async () => {
    volumeTimers.delete(volume.id);
    pendingVolumes.delete(volume.id);
    if (!supabase) return;
    const { error } = await supabase
      .from('volumes')
      .upsert(volumeToRow(userId, volume), { onConflict: 'user_id,id' });
    if (error) {
      onSyncError?.(error);
    }
  }, DEBOUNCE_MS);

  volumeTimers.set(volume.id, timer);
}

export function pushSettingsDebounced(
  userId: string,
  settings: ReaderSettings,
  onSyncError?: (error: unknown) => void
): void {
  if (!supabase) return;
  ensureFlushListeners();

  if (settingsTimer) clearTimeout(settingsTimer);

  const updatedAt = Date.now();
  setLocalSettingsUpdatedAt(updatedAt);
  pendingSettings = { userId, settings, updatedAt };

  settingsTimer = setTimeout(async () => {
    settingsTimer = null;
    pendingSettings = null;
    if (!supabase) return;
    const { error } = await supabase
      .from('user_settings')
      .upsert(
        {
          user_id: userId,
          settings: sanitizeSettings(settings),
          updated_at: updatedAt,
        },
        { onConflict: 'user_id' }
      );
    if (error) {
      onSyncError?.(error);
    }
  }, DEBOUNCE_MS);
}

export async function deleteCloudVolume(userId: string, volumeId: string): Promise<void> {
  const existing = volumeTimers.get(volumeId);
  if (existing) {
    clearTimeout(existing);
    volumeTimers.delete(volumeId);
  }
  pendingVolumes.delete(volumeId);

  if (!supabase) return;

  const { error } = await supabase
    .from('volumes')
    .update({ deleted: true, updated_at: Date.now() })
    .eq('user_id', userId)
    .eq('id', volumeId);

  if (error) {
    throw error;
  }

  try {
    const prefix = `${userId}/${volumeId}`;
    const { data: objects } = await supabase.storage.from('source-files').list(prefix);
    if (objects && objects.length > 0) {
      const removedBytes = objects.reduce(
        (sum, obj) => sum + Number((obj.metadata as { size?: number } | null)?.size ?? 0),
        0
      );
      const paths = objects.map((obj) => `${prefix}/${obj.name}`);
      await supabase.storage.from('source-files').remove(paths);

      if (removedBytes > 0) {
        const { data: profile } = await supabase
          .from('profiles')
          .select('storage_bytes')
          .eq('id', userId)
          .maybeSingle();

        const currentBytes = Number(profile?.storage_bytes ?? 0);
        await supabase
          .from('profiles')
          .update({
            storage_bytes: Math.max(0, currentBytes - removedBytes),
            updated_at: new Date().toISOString(),
          })
          .eq('id', userId);
      }
    }
  } catch {
    // Best-effort storage cleanup
  }
}

export async function uploadSourceFiles(
  userId: string,
  volumeId: string,
  files: File[]
): Promise<Record<string, string>> {
  if (!supabase || files.length === 0) return {};

  const prefix = `${userId}/${volumeId}`;
  const existingSizes = new Map<string, number>();
  try {
    const { data: existing } = await supabase.storage.from('source-files').list(prefix);
    for (const obj of existing ?? []) {
      existingSizes.set(
        obj.name,
        Number((obj.metadata as { size?: number } | null)?.size ?? 0)
      );
    }
  } catch {
    // Proceed with delta = file.size if list fails
  }

  const uploaded: Record<string, string> = {};
  let deltaBytes = 0;

  for (const file of files) {
    const safeName = sanitizeStorageFileName(file.name);
    const storagePath = `${prefix}/${safeName}`;
    const { error } = await supabase.storage
      .from('source-files')
      .upload(storagePath, file, { upsert: true });

    if (!error) {
      uploaded[file.name] = storagePath;
      const prevSize = existingSizes.get(safeName) ?? 0;
      deltaBytes += file.size - prevSize;
      existingSizes.set(safeName, file.size);
    }
  }

  if (deltaBytes !== 0) {
    try {
      const { data: profile } = await supabase
        .from('profiles')
        .select('storage_bytes')
        .eq('id', userId)
        .maybeSingle();

      const currentBytes = Number(profile?.storage_bytes ?? 0);
      await supabase
        .from('profiles')
        .update({
          storage_bytes: Math.max(0, currentBytes + deltaBytes),
          updated_at: new Date().toISOString(),
        })
        .eq('id', userId);
    } catch {
      // Best-effort storage accounting
    }
  }

  return uploaded;
}
