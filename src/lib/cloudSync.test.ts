import test from 'node:test';
import assert from 'node:assert/strict';
import type { BookVolume } from '../types/book';
import { usernameToInternalEmail, validateUsername } from './auth';
import { mergeVolumesLWW } from './cloudSync';
import { createCookieBackedStorage, type CookieStore, type StorageLike } from './supabase';

function makeVolume(overrides: Partial<BookVolume> & { id: string }): BookVolume {
  return {
    title: `Book ${overrides.id}`,
    isCollection: false,
    sourceFiles: [],
    sections: [],
    blocks: [],
    identity: {
      coverColor: '#2c3e50',
      spineColor: '#1a252f',
      ribbonColor: '#c0392b',
      coverMaterial: 'linen',
      endpaperPattern: 'botanical-grid',
      titleTreatment: 'paper-label',
      symbol: 'leaf',
      inkOnCover: '#f5f0e6',
    },
    createdAt: 1000,
    lastOpenedAt: 1000,
    lastPageIndex: 0,
    dogEaredPages: [],
    notes: [],
    highlights: {},
    wearCount: 0,
    ...overrides,
  };
}

test('validateUsername enforces length and character rules', () => {
  assert.equal(validateUsername('alice'), null);
  assert.equal(validateUsername('  bob_1.2-3  '), null);
  assert.ok(validateUsername('ab') !== null);
  assert.ok(validateUsername('a'.repeat(25)) !== null);
  assert.ok(validateUsername('bad user') !== null);
  assert.ok(validateUsername('bad@user') !== null);
});

test('usernameToInternalEmail normalizes case and whitespace', () => {
  assert.equal(
    usernameToInternalEmail('  Reader_One  '),
    'reader_one@quietvolume.local'
  );
});

test('mergeVolumesLWW keeps newer timestamp and queues local updates toPush', () => {
  const localNewer = makeVolume({ id: 'v1', lastOpenedAt: 3000, title: 'Local v1' });
  const remoteOlder = makeVolume({ id: 'v1', lastOpenedAt: 2000, title: 'Remote v1' });

  const localOlder = makeVolume({ id: 'v2', lastOpenedAt: 1500, title: 'Local v2' });
  const remoteNewer = makeVolume({ id: 'v2', lastOpenedAt: 4000, title: 'Remote v2' });

  const { merged, toPush } = mergeVolumesLWW(
    [localNewer, localOlder],
    [remoteOlder, remoteNewer]
  );

  assert.deepEqual(
    merged.map((v) => ({ id: v.id, title: v.title })),
    [
      { id: 'v2', title: 'Remote v2' },
      { id: 'v1', title: 'Local v1' },
    ]
  );
  assert.deepEqual(
    toPush.map((v) => v.id),
    ['v1']
  );
});

test('mergeVolumesLWW breaks timestamp ties using annotation count', () => {
  const localAnnotated = makeVolume({
    id: 'tie-local',
    lastOpenedAt: 5000,
    notes: [{ id: 'n1', blockId: 'b1', text: 'Note', createdAt: 5000 }],
    highlights: { b1: 'pencil' },
  });
  const remotePlain = makeVolume({ id: 'tie-local', lastOpenedAt: 5000 });

  const localEqual = makeVolume({ id: 'tie-remote', lastOpenedAt: 5000, title: 'Local' });
  const remoteEqual = makeVolume({ id: 'tie-remote', lastOpenedAt: 5000, title: 'Remote' });

  const { merged, toPush } = mergeVolumesLWW(
    [localAnnotated, localEqual],
    [remotePlain, remoteEqual]
  );

  const byId = new Map(merged.map((v) => [v.id, v]));
  assert.equal(byId.get('tie-local')?.notes.length, 1);
  assert.equal(byId.get('tie-remote')?.title, 'Remote');
  assert.deepEqual(
    toPush.map((v) => v.id),
    ['tie-local']
  );
});

test('mergeVolumesLWW pushes local-only non-starter volumes but skips local-only starters', () => {
  const localCustom = makeVolume({ id: 'custom', lastOpenedAt: 2000 });
  const localStarter = makeVolume({ id: 'starter', lastOpenedAt: 1000, isStarter: true });
  const remoteOnly = makeVolume({ id: 'remote', lastOpenedAt: 3000 });

  const { merged, toPush } = mergeVolumesLWW(
    [localCustom, localStarter],
    [remoteOnly]
  );

  assert.deepEqual(
    merged.map((v) => v.id),
    ['remote', 'custom', 'starter']
  );
  assert.deepEqual(
    toPush.map((v) => v.id),
    ['custom']
  );
});

test('mergeVolumesLWW uses updatedAt over lastOpenedAt when resolving conflicts', () => {
  const localEdited = makeVolume({
    id: 'v1',
    lastOpenedAt: 2000,
    updatedAt: 6000,
    title: 'Local Edited',
  });
  const remoteOpenedLater = makeVolume({
    id: 'v1',
    lastOpenedAt: 4000,
    title: 'Remote Opened',
  });

  const { merged, toPush } = mergeVolumesLWW([localEdited], [remoteOpenedLater]);
  assert.equal(merged[0]?.title, 'Local Edited');
  assert.deepEqual(
    toPush.map((v) => v.id),
    ['v1']
  );
});

test('mergeVolumesLWW applies remote tombstones and excludes deleted volumes', () => {
  const localDeleted = makeVolume({ id: 'del-1', lastOpenedAt: 2000, updatedAt: 2000 });
  const localRecreated = makeVolume({ id: 'del-2', lastOpenedAt: 2000, updatedAt: 5000 });
  const localKept = makeVolume({ id: 'keep-1', lastOpenedAt: 3000 });

  const deletedAtById = new Map<string, number>([
    ['del-1', 4000],
    ['del-2', 3000],
    ['del-remote-only', 4000],
  ]);

  const { merged, toPush, deletedIds } = mergeVolumesLWW(
    [localDeleted, localRecreated, localKept],
    [],
    deletedAtById
  );

  assert.deepEqual(deletedIds, ['del-1']);
  assert.deepEqual(
    merged.map((v) => v.id),
    ['keep-1', 'del-2']
  );
  assert.deepEqual(
    toPush.map((v) => v.id),
    ['del-2', 'keep-1']
  );
});

test('createCookieBackedStorage chunks large sessions and cleans up on remove', () => {
  const cookies = new Map<string, string>();
  const cookieStore: CookieStore = {
    getAll: () => Object.fromEntries(cookies.entries()),
    set: (name, value) => {
      cookies.set(name, value);
    },
    remove: (name) => {
      cookies.delete(name);
    },
  };
  const fallbackMap = new Map<string, string>();
  const fallback: StorageLike = {
    getItem: (k) => fallbackMap.get(k) ?? null,
    setItem: (k, v) => {
      fallbackMap.set(k, v);
    },
    removeItem: (k) => {
      fallbackMap.delete(k);
    },
  };

  const storage = createCookieBackedStorage(cookieStore, fallback);
  const bigPayload = 'x'.repeat(8000);
  storage.setItem('qv-auth-token', bigPayload);

  assert.equal(cookies.has('qv-auth-token.0'), true);
  assert.equal(cookies.has('qv-auth-token.1'), true);
  assert.equal(cookies.has('qv-auth-token.2'), true);
  assert.equal(storage.getItem('qv-auth-token'), bigPayload);

  // Shrinking value clears stale trailing chunks
  storage.setItem('qv-auth-token', 'small');
  assert.equal(cookies.get('qv-auth-token'), 'small');
  assert.equal(cookies.has('qv-auth-token.0'), false);

  storage.removeItem('qv-auth-token');
  assert.equal(storage.getItem('qv-auth-token'), null);
  assert.equal(cookies.size, 0);
  assert.equal(fallbackMap.size, 0);
});
