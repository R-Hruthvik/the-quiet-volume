import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { BindingAnimation } from './components/BindingAnimation';
import {
  ClosedTableView,
  type PendingCollectionPrompt,
} from './components/ClosedTableView';
import { OpenBookView } from './components/OpenBookView';
import { ProfileModal } from './components/ProfileModal';
import { ReadingEnvironment } from './components/ReadingEnvironment';
import { SettingsBookView } from './components/SettingsBookView';
import { ensureSession, getCurrentProfile, signOutAndResetGuest } from './lib/auth';
import {
  cancelPendingSyncs,
  deleteCloudVolume,
  mergeVolumesLWW,
  pushSettingsDebounced,
  pushVolumeDebounced,
  syncAll,
  uploadSourceFiles,
} from './lib/cloudSync';
import { isSupabaseConfigured, supabase } from './lib/supabase';
import {
  filterTextFiles,
  getFolderNameFromFiles,
  readDroppedFilesLocally,
} from './lib/fileImporter';
import { getEffectiveLighting } from './lib/lighting';
import {
  buildVolumeFromDocs,
  clampSpreadStart,
  findTargetCueIndex,
  getFirstReadablePageIndex,
  paginateBook,
  resolveCueToPageAndBlock,
  resolvePageIndexForVolume,
  shouldAskToBindTogether,
  type ParsedSourceDoc,
} from './lib/parser';
import { createSampleManuscriptDocs, createStarterVolumes } from './lib/sampleVolumes';
import {
  clearAllVolumes,
  loadLastActiveBookId,
  loadSettings,
  loadVolumes,
  removeVolume,
  sanitizeSettings,
  saveLastActiveBookId,
  saveSettings,
  saveVolume,
} from './lib/storage';
import {
  getPersistentAudio,
  pauseSpeaking,
  resumeSpeaking,
  setCurrentAudio,
  speakSentence,
  splitIntoSentences,
  stopSpeaking,
  syncMediaSessionMetadata,
  unlockAudioOnUserGesture,
} from './lib/tts';
import { getChapterAudioFile, listSavedChapterAudioFiles, type ChapterAudioCue } from './lib/fileSystemStorage';
import { recordChapterAudio } from './lib/chapterRecorder';
import type {
  BookIdentity,
  BookVolume,
  HighlightKind,
  ReaderSettings,
  SyncStatus,
  UserProfile,
} from './types/book';

type AppView = 'table' | 'binding' | 'reading' | 'settings-book';

interface BindingJob {
  volumes: BookVolume[];
  primary: BookVolume;
  fileCount: number;
  rawFiles?: File[];
}

export default function App() {
  const [volumes, setVolumes] = useState<BookVolume[]>([]);
  const [activeBookId, setActiveBookId] = useState<string | null>(null);
  const [hasOpenedAnyBook, setHasOpenedAnyBook] = useState(false);
  const [view, setView] = useState<AppView>('table');
  const [settingsReturnView, setSettingsReturnView] = useState<'reading' | 'table'>('table');
  const [settings, setSettings] = useState<ReaderSettings>(() => loadSettings());
  const [isDraggingFiles, setIsDraggingFiles] = useState(false);
  const [bindingJob, setBindingJob] = useState<BindingJob | null>(null);
  const [pendingPrompt, setPendingPrompt] = useState<PendingCollectionPrompt | null>(null);
  const [focusSearchInSettings, setFocusSearchInSettings] = useState(false);
  const [liveCameraBarOpen, setLiveCameraBarOpen] = useState(false);
  const [resumeBlockId, setResumeBlockId] = useState<string | null>(null);
  const [clockTick, setClockTick] = useState(() => Date.now());
  const [bindNotice, setBindNotice] = useState<string | null>(null);

  // Cloud sync & account state
  const [profile, setProfile] = useState<UserProfile | null>(null);
  const [syncStatus, setSyncStatus] = useState<SyncStatus>('idle');
  const [lastSyncedAt, setLastSyncedAt] = useState<number | null>(null);
  const [syncError, setSyncError] = useState<string | null>(null);
  const [profileModalOpen, setProfileModalOpen] = useState(false);
  const profileRef = useRef<UserProfile | null>(null);
  profileRef.current = profile;
  const volumesRef = useRef<BookVolume[]>(volumes);
  volumesRef.current = volumes;
  const settingsRef = useRef<ReaderSettings>(settings);
  settingsRef.current = settings;
  const viewRef = useRef<AppView>(view);
  viewRef.current = view;

  // Read-aloud state
  const [isReadingAloud, setIsReadingAloud] = useState(false);
  const [isSpeechPaused, setIsSpeechPaused] = useState(false);
  const [activeSpeechCue, setActiveSpeechCue] = useState<{
    blockId: string;
    sentenceIndex: number;
  } | null>(null);
  const [savedChapterIndices, setSavedChapterIndices] = useState<number[]>([]);
  const [recordingSectionIndex, setRecordingSectionIndex] = useState<number | null>(null);
  const [recordingProgressText, setRecordingProgressText] = useState<string | null>(null);

  const speechSessionRef = useRef(0);
  const recordedPlaybackRef = useRef<{
    audio: HTMLAudioElement;
    cues: ChapterAudioCue[];
    sectionIndex: number;
  } | null>(null);
  const queueCursorRef = useRef(0);
  const queueRef = useRef<{ blockId: string; sentenceIndex: number; text: string }[]>([]);
  const currentSpeakNextRef = useRef<(() => void) | null>(null);
  const pageTurnTimerRef = useRef<number | null>(null);
  const startSpeakingTimerRef = useRef<number | null>(null);
  const toggleReadAloudTimerRef = useRef<number | null>(null);
  const bindNoticeTimerRef = useRef<number | null>(null);
  const activeAudioUrlRef = useRef<string | null>(null);

  const revokeActiveAudioUrl = useCallback(() => {
    if (activeAudioUrlRef.current) {
      URL.revokeObjectURL(activeAudioUrlRef.current);
      activeAudioUrlRef.current = null;
    }
  }, []);

  const showBindNotice = useCallback((message: string, durationMs = 3500) => {
    if (bindNoticeTimerRef.current) {
      clearTimeout(bindNoticeTimerRef.current);
      bindNoticeTimerRef.current = null;
    }
    setBindNotice(message);
    bindNoticeTimerRef.current = window.setTimeout(() => {
      bindNoticeTimerRef.current = null;
      setBindNotice(null);
    }, durationMs);
  }, []);

  const handleSyncError = useCallback((err: unknown) => {
    setSyncStatus('error');
    setSyncError(err instanceof Error ? err.message : 'Cloud sync failed.');
  }, []);

  useEffect(() => {
    return () => {
      if (pageTurnTimerRef.current) clearTimeout(pageTurnTimerRef.current);
      if (startSpeakingTimerRef.current) clearTimeout(startSpeakingTimerRef.current);
      if (toggleReadAloudTimerRef.current) clearTimeout(toggleReadAloudTimerRef.current);
      if (bindNoticeTimerRef.current) clearTimeout(bindNoticeTimerRef.current);
      revokeActiveAudioUrl();
    };
  }, [revokeActiveAudioUrl]);

  const runCloudSync = useCallback(
    async (
      targetProfile: UserProfile,
      localVolumes: BookVolume[],
      localSettings: ReaderSettings
    ) => {
      if (!isSupabaseConfigured()) return;
      setSyncStatus('syncing');
      setSyncError(null);
      try {
        const merged = await syncAll(targetProfile.id, localVolumes, localSettings);
        const finalVolumes =
          volumesRef.current.length > 0
            ? mergeVolumesLWW(volumesRef.current, merged.volumes).merged
            : merged.volumes;
        for (const v of finalVolumes) {
          await saveVolume(v);
        }
        setVolumes(finalVolumes);
        setSettings(merged.settings);
        saveSettings(merged.settings);

        const freshProfile = await getCurrentProfile();
        if (freshProfile) {
          setProfile(freshProfile);
          profileRef.current = freshProfile;
        }
        setSyncStatus('synced');
        setLastSyncedAt(Date.now());
      } catch (err) {
        const offline = typeof navigator !== 'undefined' && !navigator.onLine;
        setSyncStatus(offline ? 'offline' : 'error');
        setSyncError(err instanceof Error ? err.message : 'Cloud sync failed.');
      }
    },
    []
  );

  // Load persisted volumes (or seed quiet starter volumes on first visit)
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const stored = await loadVolumes();
      if (cancelled) return;

      let initialVolumes = stored;
      if (initialVolumes.length === 0) {
        const starters = createStarterVolumes();
        initialVolumes = starters;
        for (const s of starters) {
          await saveVolume(s);
        }
      }

      const savedActiveId = loadLastActiveBookId();
      const matchedActive = initialVolumes.find((v) => v.id === savedActiveId) || null;
      const autostart =
        typeof window !== 'undefined' &&
        new URLSearchParams(window.location.search).get('autostart') === '1';

      setVolumes(initialVolumes);

      if (autostart && initialVolumes.length > 0) {
        const target = matchedActive || initialVolumes[0];
        setActiveBookId(target.id);
        setHasOpenedAnyBook(true);
        setView('reading');
      } else if (matchedActive) {
        setActiveBookId(matchedActive.id);
        setHasOpenedAnyBook(true);
      }

      if (isSupabaseConfigured()) {
        const sessionProfile = await ensureSession();
        if (cancelled) return;
        if (sessionProfile) {
          setProfile(sessionProfile);
          profileRef.current = sessionProfile;
          const latestVolumes =
            volumesRef.current.length > 0 ? volumesRef.current : initialVolumes;
          await runCloudSync(sessionProfile, latestVolumes, settingsRef.current);
        } else {
          setSyncStatus(
            typeof navigator !== 'undefined' && !navigator.onLine ? 'offline' : 'error'
          );
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [runCloudSync]);

  // Keep profile state aligned with Supabase token refreshes & auth events
  useEffect(() => {
    if (!isSupabaseConfigured() || !supabase) return;
    const { data } = supabase.auth.onAuthStateChange((event, session) => {
      if ((event === 'SIGNED_IN' || event === 'TOKEN_REFRESHED') && session?.user) {
        void getCurrentProfile().then((fresh) => {
          if (fresh) {
            setProfile(fresh);
            profileRef.current = fresh;
          }
        });
      }
    });
    return () => {
      data.subscription.unsubscribe();
    };
  }, []);

  // Gentle minute clock for Auto lighting ("Follow the time outside")
  useEffect(() => {
    if (!settings.autoLighting) return;
    const id = window.setInterval(() => setClockTick(Date.now()), 60000);
    return () => window.clearInterval(id);
  }, [settings.autoLighting]);

  // Persist settings whenever updated
  const updateSettings = useCallback((patch: Partial<ReaderSettings>) => {
    setSettings((prev) => {
      const next = sanitizeSettings({ ...prev, ...patch });
      saveSettings(next);
      if (profileRef.current && isSupabaseConfigured()) {
        pushSettingsDebounced(profileRef.current.id, next, handleSyncError);
      }
      return next;
    });
  }, [handleSyncError]);

  const activeVolume = useMemo(
    () => volumes.find((v) => v.id === activeBookId) || null,
    [volumes, activeBookId]
  );

  // Sync saved chapter audio files on disk / OPFS whenever active book changes
  useEffect(() => {
    if (!activeVolume) {
      setSavedChapterIndices([]);
      return;
    }
    let isCurrent = true;
    listSavedChapterAudioFiles(activeVolume.title, activeVolume.id).then((indices) => {
      if (isCurrent) {
        setSavedChapterIndices(indices);
      }
    });
    return () => {
      isCurrent = false;
    };
  }, [activeVolume?.id, activeVolume?.title]);

  const effectiveLighting = useMemo(
    () => getEffectiveLighting(settings.lighting, settings.autoLighting, new Date(clockTick)),
    [settings.lighting, settings.autoLighting, clockTick]
  );

  const paginationConfig = useMemo(
    () => ({
      pageMode: settings.pageMode,
      pageFormat: settings.pageFormat,
      bookSize: settings.bookSize,
      writingSize: settings.writingSize,
      writingHand: settings.writingHand,
      pageSpacing: settings.pageSpacing,
      fineLineHeight: settings.fineLineHeight,
      fineMarginScale: settings.fineMarginScale,
    }),
    [
      settings.pageMode,
      settings.pageFormat,
      settings.bookSize,
      settings.writingSize,
      settings.writingHand,
      settings.pageSpacing,
      settings.fineLineHeight,
      settings.fineMarginScale,
    ]
  );

  const paginatedPages = useMemo(() => {
    if (!activeVolume) return [];
    return paginateBook(activeVolume, paginationConfig);
    // Re-paginate only when book content or layout settings change, not on page turns/notes
  }, [
    activeVolume?.id,
    activeVolume?.title,
    activeVolume?.author,
    activeVolume?.sections,
    activeVolume?.blocks,
    activeVolume?.sourceFiles,
    activeVolume?.isCollection,
    activeVolume?.ocrNote,
    paginationConfig,
  ]);

  const resolvedPageIndex = useMemo(() => {
    if (!activeVolume) return 0;
    return resolvePageIndexForVolume(paginatedPages, activeVolume);
  }, [paginatedPages, activeVolume]);

  const persistActiveVolumeUpdate = useCallback(
    (updater: (vol: BookVolume) => BookVolume) => {
      if (!activeBookId) return;
      setVolumes((prev) =>
        prev.map((vol) => {
          if (vol.id !== activeBookId) return vol;
          const updated: BookVolume = { ...updater(vol), updatedAt: Date.now() };
          saveVolume(updated);
          if (profileRef.current && isSupabaseConfigured()) {
            pushVolumeDebounced(profileRef.current.id, updated, handleSyncError);
          }
          return updated;
        })
      );
    },
    [activeBookId, handleSyncError]
  );

  // Stop speech cleanly whenever closing book or leaving reading view
  const stopAllSpeech = useCallback(() => {
    speechSessionRef.current += 1;
    if (pageTurnTimerRef.current) {
      clearTimeout(pageTurnTimerRef.current);
      pageTurnTimerRef.current = null;
    }
    if (startSpeakingTimerRef.current) {
      clearTimeout(startSpeakingTimerRef.current);
      startSpeakingTimerRef.current = null;
    }
    if (toggleReadAloudTimerRef.current) {
      clearTimeout(toggleReadAloudTimerRef.current);
      toggleReadAloudTimerRef.current = null;
    }
    stopSpeaking();
    revokeActiveAudioUrl();
    recordedPlaybackRef.current = null;
    currentSpeakNextRef.current = null;
    queueCursorRef.current = 0;
    queueRef.current = [];
    setIsReadingAloud(false);
    setIsSpeechPaused(false);
    setActiveSpeechCue(null);
  }, [revokeActiveAudioUrl]);

  const openVolume = useCallback(
    (volumeId: string) => {
      const target = volumes.find((v) => v.id === volumeId);
      if (!target) return;
      stopAllSpeech();

      const updated: BookVolume = {
        ...target,
        lastOpenedAt: Date.now(),
        wearCount: target.wearCount + 1,
      };
      setVolumes((prev) => prev.map((v) => (v.id === volumeId ? updated : v)));
      saveVolume(updated);
      if (profileRef.current && isSupabaseConfigured()) {
        pushVolumeDebounced(profileRef.current.id, updated, handleSyncError);
      }
      saveLastActiveBookId(volumeId);

      setActiveBookId(volumeId);
      setHasOpenedAnyBook(true);
      setFocusSearchInSettings(false);
      setResumeBlockId(updated.lastBlockId || null);
      setView('reading');
    },
    [volumes, stopAllSpeech, handleSyncError]
  );

  const openSettingsBook = useCallback(
    (from: 'reading' | 'table', focusSearch = false) => {
      setSettingsReturnView(from);
      setFocusSearchInSettings(focusSearch);
      setLiveCameraBarOpen(false);
      setView('settings-book');
    },
    []
  );

  const closeBook = useCallback(() => {
    stopAllSpeech();
    setFocusSearchInSettings(false);
    setLiveCameraBarOpen(false);
    setView('table');
  }, [stopAllSpeech]);

  const startBindingDocs = useCallback(
    (
      docs: ParsedSourceDoc[],
      combineTogether: boolean,
      customTitle?: string,
      rawFiles?: File[]
    ) => {
      if (docs.length === 0) return;
      stopAllSpeech();

      const createdVolumes: BookVolume[] = combineTogether
        ? [buildVolumeFromDocs(docs, customTitle)]
        : docs.map((d) => buildVolumeFromDocs([d]));

      const primary = createdVolumes[0];
      setBindingJob({
        volumes: createdVolumes,
        primary,
        fileCount: docs.length,
        rawFiles,
      });
      setView('binding');
    },
    [stopAllSpeech]
  );

  const finishBindingAnimation = useCallback(async () => {
    if (!bindingJob) return;
    const { volumes: created, rawFiles } = bindingJob;

    // Position every freshly bound volume at its first readable content page
    const finalCreated: BookVolume[] = created.map((v) => {
      const pages = paginateBook(v, paginationConfig);
      const firstReadable = getFirstReadablePageIndex(pages);
      return {
        ...v,
        lastPageIndex: firstReadable,
        lastBlockId: pages[firstReadable]?.blocks?.[0]?.id,
      };
    });
    const readyPrimary = finalCreated[0];

    for (const v of finalCreated) {
      await saveVolume(v);
      if (profileRef.current && isSupabaseConfigured()) {
        const userId = profileRef.current.id;
        pushVolumeDebounced(userId, v, handleSyncError);

        if (rawFiles && rawFiles.length > 0) {
          const matchingFiles =
            finalCreated.length === 1
              ? rawFiles
              : rawFiles.filter((f) => v.sourceFiles.some((sf) => sf.name === f.name));

          if (matchingFiles.length > 0) {
            uploadSourceFiles(userId, v.id, matchingFiles)
              .then(async (uploaded) => {
                if (Object.keys(uploaded).length === 0) return;
                setVolumes((prev) =>
                  prev.map((item) => {
                    if (item.id !== v.id) return item;
                    const updatedVol: BookVolume = {
                      ...item,
                      sourceFiles: item.sourceFiles.map((sf) =>
                        uploaded[sf.name] ? { ...sf, storagePath: uploaded[sf.name] } : sf
                      ),
                    };
                    void saveVolume(updatedVol);
                    pushVolumeDebounced(userId, updatedVol, handleSyncError);
                    return updatedVol;
                  })
                );
                const refreshed = await getCurrentProfile();
                if (refreshed) {
                  setProfile(refreshed);
                  profileRef.current = refreshed;
                }
              })
              .catch((err) => {
                console.error('Failed to upload source files:', err);
              });
          }
        }
      }
    }

    setVolumes((prev) => [...finalCreated, ...prev]);
    setActiveBookId(readyPrimary.id);
    setHasOpenedAnyBook(true);
    saveLastActiveBookId(readyPrimary.id);
    setResumeBlockId(readyPrimary.lastBlockId || null);
    setBindingJob(null);
    setView('reading');
  }, [bindingJob, paginationConfig, handleSyncError]);

  const handleIncomingFiles = useCallback(
    async (rawFiles: File[], folderName?: string) => {
      setBindNotice(null);
      const inferredFolderName = folderName || getFolderNameFromFiles(rawFiles);
      const isFolderImport = Boolean(inferredFolderName);

      let filesToProcess = rawFiles;
      if (isFolderImport || rawFiles.length > 1) {
        const textOnly = filterTextFiles(rawFiles);
        if (textOnly.length > 0) {
          filesToProcess = textOnly;
        }
      }

      const docs = await readDroppedFilesLocally(filesToProcess);
      if (docs.length === 0) {
        showBindNotice(
          isFolderImport
            ? 'No readable text files (.txt, .md) found in that folder.'
            : 'Please drop a TXT, Markdown, PDF, EPUB, or ZIP file to bind.',
          4000
        );
        return;
      }

      if (isFolderImport) {
        // Automatically bind all text files in the folder together as chapters of the book
        const bookTitle = inferredFolderName === 'Selected Chapters' ? undefined : inferredFolderName;
        startBindingDocs(docs, true, bookTitle, filesToProcess);
        return;
      }

      const mode = shouldAskToBindTogether(docs.map((d) => ({ name: d.fileName })));
      if (mode === 'single') {
        startBindingDocs(docs, true, undefined, filesToProcess);
      } else if (mode === 'auto-collect') {
        startBindingDocs(docs, true, undefined, filesToProcess);
      } else {
        setView('table');
        setPendingPrompt({
          fileNames: docs.map((d) => d.fileName),
          onBindTogether: () => {
            setPendingPrompt(null);
            startBindingDocs(docs, true, undefined, filesToProcess);
          },
          onKeepSeparate: () => {
            setPendingPrompt(null);
            startBindingDocs(docs, false, undefined, filesToProcess);
          },
          onCancel: () => setPendingPrompt(null),
        });
      }
    },
    [startBindingDocs, showBindNotice]
  );

  const handleBindSampleManuscript = useCallback(() => {
    const sampleDocs = createSampleManuscriptDocs();
    // Show the signature loose pencil card so the user can experience choosing Bind together / Keep separate
    setPendingPrompt({
      fileNames: sampleDocs.map((d) => d.fileName),
      onBindTogether: () => {
        setPendingPrompt(null);
        startBindingDocs(sampleDocs, true);
      },
      onKeepSeparate: () => {
        setPendingPrompt(null);
        startBindingDocs(sampleDocs, false);
      },
      onCancel: () => setPendingPrompt(null),
    });
  }, [startBindingDocs]);

  const handleChangePageIndex = useCallback(
    (nextIndex: number) => {
      const clamped = Math.max(0, Math.min(nextIndex, Math.max(0, paginatedPages.length - 1)));
      const targetPage = paginatedPages[clamped];
      const firstBlockId = targetPage?.blocks?.[0]?.id;
      const reachedEndpaper = targetPage?.kind === 'endpaper';

      setResumeBlockId(null);
      persistActiveVolumeUpdate((vol) => ({
        ...vol,
        lastPageIndex: clamped,
        lastBlockId: firstBlockId,
        finishedAt: reachedEndpaper ? vol.finishedAt || Date.now() : vol.finishedAt,
      }));
    },
    [paginatedPages, persistActiveVolumeUpdate]
  );

  const handleToggleDogEar = useCallback(
    (pageIndex: number) => {
      persistActiveVolumeUpdate((vol) => {
        const exists = vol.dogEaredPages.includes(pageIndex);
        return {
          ...vol,
          dogEaredPages: exists
            ? vol.dogEaredPages.filter((p) => p !== pageIndex)
            : [...vol.dogEaredPages, pageIndex].sort((a, b) => a - b),
        };
      });
    },
    [persistActiveVolumeUpdate]
  );

  const handleAddOrUpdateNote = useCallback(
    (blockId: string, text: string, existingId?: string) => {
      persistActiveVolumeUpdate((vol) => {
        if (existingId) {
          return {
            ...vol,
            notes: vol.notes.map((n) => (n.id === existingId ? { ...n, text } : n)),
          };
        }
        return {
          ...vol,
          notes: [
            ...vol.notes,
            {
              id: `note-${Date.now().toString(36)}`,
              blockId,
              text,
              createdAt: Date.now(),
              folded: text.length > 90,
            },
          ],
        };
      });
    },
    [persistActiveVolumeUpdate]
  );

  const handleDeleteNote = useCallback(
    (noteId: string) => {
      persistActiveVolumeUpdate((vol) => ({
        ...vol,
        notes: vol.notes.filter((n) => n.id !== noteId),
      }));
    },
    [persistActiveVolumeUpdate]
  );

  const handleToggleNoteFold = useCallback(
    (noteId: string) => {
      persistActiveVolumeUpdate((vol) => ({
        ...vol,
        notes: vol.notes.map((n) => (n.id === noteId ? { ...n, folded: !n.folded } : n)),
      }));
    },
    [persistActiveVolumeUpdate]
  );

  const handleSetHighlight = useCallback(
    (blockId: string, kind: HighlightKind | null) => {
      persistActiveVolumeUpdate((vol) => {
        const nextHighlights = { ...vol.highlights };
        if (kind === null) {
          delete nextHighlights[blockId];
        } else {
          nextHighlights[blockId] = kind;
        }
        return { ...vol, highlights: nextHighlights };
      });
    },
    [persistActiveVolumeUpdate]
  );

  const handleUpdateVolumeIdentity = useCallback(
    (patch: Partial<BookIdentity>) => {
      persistActiveVolumeUpdate((vol) => ({
        ...vol,
        identity: { ...vol.identity, ...patch },
      }));
    },
    [persistActiveVolumeUpdate]
  );

  const handleSaveFinalThought = useCallback(
    (thought: string) => {
      persistActiveVolumeUpdate((vol) => ({
        ...vol,
        finalThought: thought,
        finishedAt: vol.finishedAt || Date.now(),
      }));
    },
    [persistActiveVolumeUpdate]
  );

  const handleRemoveVolume = useCallback(
    async (id: string) => {
      stopAllSpeech();
      await removeVolume(id);
      if (profileRef.current && isSupabaseConfigured()) {
        deleteCloudVolume(profileRef.current.id, id).catch((err) => {
          console.error('Failed to delete cloud volume:', err);
        });
      }
      setVolumes((prev) => {
        const next = prev.filter((v) => v.id !== id);
        if (activeBookId === id) {
          const fallback = next[0]?.id || null;
          setActiveBookId(fallback);
          saveLastActiveBookId(fallback);
          if (!fallback) setHasOpenedAnyBook(false);
          setView('table');
        }
        return next;
      });
    },
    [activeBookId, stopAllSpeech]
  );

  const handleEmptyReadingRoom = useCallback(async () => {
    stopAllSpeech();
    if (profileRef.current && isSupabaseConfigured()) {
      const userId = profileRef.current.id;
      await Promise.all(
        volumes.map((v) =>
          deleteCloudVolume(userId, v.id).catch((err) => {
            console.error('Failed to delete cloud volume:', err);
          })
        )
      );
    }
    await clearAllVolumes();
    setVolumes([]);
    setActiveBookId(null);
    setHasOpenedAnyBook(false);
    setView('table');
  }, [stopAllSpeech, volumes]);

  const handleAuthSuccess = useCallback(
    async (newProfile: UserProfile) => {
      cancelPendingSyncs();
      const isUpgradingFromGuest = !profileRef.current || profileRef.current.isGuest;
      let localVolumesForSync = volumesRef.current;
      if (!isUpgradingFromGuest) {
        await clearAllVolumes();
        localVolumesForSync = [];
        setVolumes([]);
        setActiveBookId(null);
        setHasOpenedAnyBook(false);
        saveLastActiveBookId(null);
        setView('table');
      }
      setProfile(newProfile);
      profileRef.current = newProfile;
      await runCloudSync(newProfile, localVolumesForSync, settingsRef.current);
    },
    [runCloudSync]
  );

  const handleSyncNow = useCallback(async () => {
    if (!profileRef.current) return;
    await runCloudSync(profileRef.current, volumesRef.current, settingsRef.current);
  }, [runCloudSync]);

  const handleSignOut = useCallback(async () => {
    stopAllSpeech();
    cancelPendingSyncs();
    await clearAllVolumes();
    setVolumes([]);
    setActiveBookId(null);
    setHasOpenedAnyBook(false);
    saveLastActiveBookId(null);
    setView('table');

    const guestProfile = await signOutAndResetGuest();
    setProfile(guestProfile);
    profileRef.current = guestProfile;
    if (guestProfile) {
      await runCloudSync(guestProfile, [], settingsRef.current);
    } else {
      setSyncStatus('idle');
      setLastSyncedAt(null);
    }
  }, [runCloudSync, stopAllSpeech]);

  // Read-aloud driver: speaks sentences on the current spread and turns pages automatically
  const startSpeakingFromPage = useCallback(
    (pageIndex: number) => {
      if (!activeVolume) return;
      unlockAudioOnUserGesture();
      if (pageTurnTimerRef.current) {
        clearTimeout(pageTurnTimerRef.current);
        pageTurnTimerRef.current = null;
      }
      const sessionId = ++speechSessionRef.current;

      const isSinglePage = settings.pageMode === 'single' || (typeof window !== 'undefined' && window.innerWidth < 768);
      const spreadPages =
        isSinglePage
          ? [paginatedPages[pageIndex]].filter(Boolean)
          : [paginatedPages[pageIndex], paginatedPages[pageIndex + 1]].filter(Boolean);

      const sectionTitle = spreadPages[0]?.sectionTitle || activeVolume.title;
      syncMediaSessionMetadata(
        activeVolume.title,
        activeVolume.author || 'The Quiet Volume',
        () => {
          resumeSpeaking();
          setIsSpeechPaused(false);
        },
        () => {
          pauseSpeaking();
          setIsSpeechPaused(true);
        }
      );

      const queue: { blockId: string; sentenceIndex: number; text: string; pageIndex: number }[] = [];
      for (const page of spreadPages) {
        if (!page || page.kind !== 'content' || !page.blocks) continue;
        for (const block of page.blocks) {
          if (block.kind === 'scene-break' || block.kind === 'code' || block.kind === 'chapter-title') continue;
          const sentences = splitIntoSentences(block.text);
          sentences.forEach((s, idx) => {
            queue.push({ blockId: block.id, sentenceIndex: idx, text: s, pageIndex: page.index });
          });
        }
      }

      queueRef.current = queue;
      queueCursorRef.current = 0;

      const step = isSinglePage ? 1 : 2;

      if (queue.length === 0) {
        if (pageIndex + step < paginatedPages.length - 1) {
          handleChangePageIndex(pageIndex + step);
          pageTurnTimerRef.current = window.setTimeout(() => {
            pageTurnTimerRef.current = null;
            if (speechSessionRef.current === sessionId) {
              startSpeakingFromPage(pageIndex + step);
            }
          }, 350);
        } else {
          stopAllSpeech();
        }
        return;
      }

      const speakNext = () => {
        if (speechSessionRef.current !== sessionId) return;
        if (queueCursorRef.current >= queue.length) {
          const nextIdx = pageIndex + step;
          if (nextIdx < paginatedPages.length - 1) {
            handleChangePageIndex(nextIdx);
            pageTurnTimerRef.current = window.setTimeout(() => {
              pageTurnTimerRef.current = null;
              if (speechSessionRef.current === sessionId) {
                startSpeakingFromPage(nextIdx);
              }
            }, 420);
          } else {
            stopAllSpeech();
          }
          return;
        }
        const cue = queue[queueCursorRef.current++];
        if (isSinglePage && cue.pageIndex !== undefined && cue.pageIndex !== pageIndex) {
          handleChangePageIndex(cue.pageIndex);
        }
        setActiveSpeechCue({ blockId: cue.blockId, sentenceIndex: cue.sentenceIndex });
        speakSentence(
          cue.text,
          {
            provider: settings.ttsProvider,
            voice: settings.ttsVoice,
            speed: settings.ttsSpeed,
            volumeId: activeVolume.id,
            audioMode: settings.ttsAudioMode || 'recorded',
          },
          speakNext,
          () => stopAllSpeech()
        );
      };

      currentSpeakNextRef.current = speakNext;
      setIsReadingAloud(true);
      setIsSpeechPaused(false);
      speakNext();
    },
    [
      activeVolume,
      paginatedPages,
      settings.pageMode,
      settings.ttsProvider,
      settings.ttsVoice,
      settings.ttsSpeed,
      settings.ttsAudioMode,
      handleChangePageIndex,
      stopAllSpeech,
    ]
  );

  const handleSkipSentence = useCallback(
    (direction: 'next' | 'prev') => {
      if (!isReadingAloud) return;

      // 1. If playing recorded chapter audio file
      if (recordedPlaybackRef.current) {
        const { audio, cues } = recordedPlaybackRef.current;
        if (!cues.length) {
          const step = direction === 'next' ? 10 : -10;
          const maxDur = isFinite(audio.duration) && audio.duration > 0 ? audio.duration : Infinity;
          audio.currentTime = Math.min(maxDur, Math.max(0, audio.currentTime + step));
          return;
        }

        const curTime = audio.currentTime;
        const targetIdx = findTargetCueIndex(cues, curTime, direction);
        if (targetIdx < 0 || targetIdx >= cues.length) return;

        const targetCue = cues[targetIdx];
        audio.currentTime = targetCue.startSec + 0.01;

        const resolved = resolveCueToPageAndBlock(paginatedPages, targetCue);
        if (resolved) {
          setActiveSpeechCue({ blockId: resolved.blockId, sentenceIndex: resolved.sentenceIndex });
          const curPage = resolvedPageIndex;
          const isVisible =
            settings.pageMode === 'two-page'
              ? resolved.pageIndex === curPage || resolved.pageIndex === curPage + 1
              : resolved.pageIndex === curPage;
          if (!isVisible) {
            handleChangePageIndex(resolved.pageIndex);
          }
        } else {
          setActiveSpeechCue({ blockId: targetCue.blockId, sentenceIndex: targetCue.sentenceIndex });
        }
        return;
      }

      // 2. If playing live sentence-by-sentence TTS
      if (!queueRef.current.length) return;
      if (pageTurnTimerRef.current) {
        clearTimeout(pageTurnTimerRef.current);
        pageTurnTimerRef.current = null;
      }
      stopSpeaking();
      if (direction === 'next') {
        if (queueCursorRef.current >= queueRef.current.length) {
          currentSpeakNextRef.current?.();
          return;
        }
        currentSpeakNextRef.current?.();
      } else {
        queueCursorRef.current = Math.max(0, queueCursorRef.current - 2);
        currentSpeakNextRef.current?.();
      }
    },
    [isReadingAloud, paginatedPages, settings.pageMode, activeVolume, handleChangePageIndex]
  );

  const handlePlayRecordedChapter = useCallback(
    async (
      sectionIndex: number,
      startFromPageIndex?: number,
      preloadedChapterFile?: NonNullable<Awaited<ReturnType<typeof getChapterAudioFile>>>
    ) => {
      if (!activeVolume) return;
      unlockAudioOnUserGesture();
      stopAllSpeech();

      const expectedSession = speechSessionRef.current;
      const chapterFile =
        preloadedChapterFile ??
        (await getChapterAudioFile(
          activeVolume.title,
          sectionIndex,
          undefined,
          activeVolume.id
        ));

      if (speechSessionRef.current !== expectedSession || viewRef.current !== 'reading') {
        if (chapterFile?.url) {
          URL.revokeObjectURL(chapterFile.url);
        }
        return;
      }

      if (!chapterFile) {
        showBindNotice('Audio file not found on disk. Please re-record chapter.', 3500);
        return;
      }

      if (pageTurnTimerRef.current) {
        clearTimeout(pageTurnTimerRef.current);
        pageTurnTimerRef.current = null;
      }
      const sessionId = ++speechSessionRef.current;
      revokeActiveAudioUrl();
      activeAudioUrlRef.current = chapterFile.url;
      const audio = getPersistentAudio() || new Audio();
      audio.src = chapterFile.url;
      audio.playbackRate = settings.ttsSpeed || 1.0;
      setCurrentAudio(audio);

      const section = activeVolume.sections.find((s) => s.index === sectionIndex);
      const chapterTitle = section?.title || `Chapter ${sectionIndex + 1}`;

      const cues = Array.isArray(chapterFile.metadata?.cues) ? chapterFile.metadata.cues : [];
      recordedPlaybackRef.current = { audio, cues, sectionIndex };

      // If starting from a specific page within this chapter, seek to the first cue on that page
      if (startFromPageIndex !== undefined && cues.length > 0) {
        const matchedStartCue = cues.find((c) => {
          const resolved = resolveCueToPageAndBlock(paginatedPages, c);
          return resolved?.pageIndex === startFromPageIndex;
        });
        if (matchedStartCue) {
          audio.currentTime = Math.max(0, matchedStartCue.startSec);
          const resolved = resolveCueToPageAndBlock(paginatedPages, matchedStartCue);
          if (resolved) {
            setActiveSpeechCue({ blockId: resolved.blockId, sentenceIndex: resolved.sentenceIndex });
          } else {
            setActiveSpeechCue({ blockId: matchedStartCue.blockId, sentenceIndex: matchedStartCue.sentenceIndex });
          }
        }
      }

      syncMediaSessionMetadata(
        `${activeVolume.title} - ${chapterTitle}`,
        activeVolume.author || 'The Quiet Volume',
        () => {
          audio.play().catch(() => {});
          setIsSpeechPaused(false);
        },
        () => {
          audio.pause();
          setIsSpeechPaused(true);
        },
        () => handleSkipSentence('prev'),
        () => handleSkipSentence('next')
      );

      audio.ontimeupdate = () => {
        if (speechSessionRef.current !== sessionId) return;
        const curTime = audio.currentTime;
        const matched = cues.find((c) => curTime >= c.startSec && curTime < c.endSec);
        if (matched) {
          const resolved = resolveCueToPageAndBlock(paginatedPages, matched);
          if (resolved) {
            setActiveSpeechCue({ blockId: resolved.blockId, sentenceIndex: resolved.sentenceIndex });

            // Auto-turn page if cue is on another page
            const curPage = resolvedPageIndex;
            const isVisible =
              settings.pageMode === 'two-page'
                ? resolved.pageIndex === curPage || resolved.pageIndex === curPage + 1
                : resolved.pageIndex === curPage;
            if (!isVisible) {
              handleChangePageIndex(resolved.pageIndex);
            }
          } else {
            setActiveSpeechCue({ blockId: matched.blockId, sentenceIndex: matched.sentenceIndex });
          }
        }
      };

      audio.onended = () => {
        if (activeAudioUrlRef.current === chapterFile.url) {
          revokeActiveAudioUrl();
        }
        if (speechSessionRef.current === sessionId) {
          recordedPlaybackRef.current = null;
          setActiveSpeechCue(null);
          setIsReadingAloud(false);
          setIsSpeechPaused(false);
        }
      };

      audio.onerror = () => {
        if (activeAudioUrlRef.current === chapterFile.url) {
          revokeActiveAudioUrl();
        }
        if (speechSessionRef.current === sessionId) {
          recordedPlaybackRef.current = null;
          setActiveSpeechCue(null);
          setIsReadingAloud(false);
          setIsSpeechPaused(false);
        }
      };

      await audio.play().catch(() => {});
      setIsReadingAloud(true);
      setIsSpeechPaused(false);
    },
    [activeVolume, paginatedPages, settings.pageMode, settings.ttsSpeed, handleChangePageIndex, stopAllSpeech, handleSkipSentence, revokeActiveAudioUrl, showBindNotice]
  );

  const handleRecordChapterToFile = useCallback(
    async (sectionIndex: number) => {
      if (!activeVolume) return;
      unlockAudioOnUserGesture();
      stopAllSpeech();
      setRecordingSectionIndex(sectionIndex);
      setRecordingProgressText('Preparing...');
      setBindNotice('Preparing chapter audio recording...');

      const result = await recordChapterAudio(
        activeVolume,
        sectionIndex,
        settings,
        (progress) => {
          if (progress.status === 'slicing') {
            setRecordingProgressText('Slicing...');
          } else if (progress.status === 'recording') {
            const txt = `${progress.percent}% (${progress.currentPart}/${progress.totalParts})`;
            setRecordingProgressText(txt);
            setBindNotice(
              `Recording "${progress.chapterTitle}": Part ${progress.currentPart}/${progress.totalParts} (${progress.percent}%)`
            );
          } else if (progress.status === 'stitching') {
            setRecordingProgressText('Stitching...');
            setBindNotice('Stitching audio parts into single chapter MP3...');
          } else if (progress.status === 'saving') {
            setRecordingProgressText('Saving...');
            setBindNotice('Saving single chapter MP3 to disk...');
          } else if (progress.status === 'done') {
            setRecordingSectionIndex(null);
            setRecordingProgressText(null);
            showBindNotice(`Saved ${progress.chapterTitle} MP3 to disk!`, 3500);
            listSavedChapterAudioFiles(activeVolume.title, activeVolume.id).then(setSavedChapterIndices);
          } else if (progress.status === 'error') {
            setRecordingSectionIndex(null);
            setRecordingProgressText(null);
            showBindNotice(`Error recording: ${progress.errorMessage}`, 6000);
          }
        }
      );

      if (result) {
        listSavedChapterAudioFiles(activeVolume.title, activeVolume.id).then(setSavedChapterIndices);
        await handlePlayRecordedChapter(sectionIndex);
      }
    },
    [activeVolume, settings, stopAllSpeech, handlePlayRecordedChapter, showBindNotice]
  );

  const handleStartSpeakingFromPage = useCallback(
    async (pageIndex: number) => {
      unlockAudioOnUserGesture();
      if (!activeVolume) return;
      const targetIdx = clampSpreadStart(pageIndex, paginatedPages.length, settings.pageMode);
      setView('reading');
      viewRef.current = 'reading';
      handleChangePageIndex(targetIdx);

      const targetPage = paginatedPages[pageIndex];
      const sectionIdx = targetPage?.sectionIndex ?? 0;
      const expectedSession = speechSessionRef.current;

      // Check if full single chapter MP3 file exists on disk
      const storedFile = await getChapterAudioFile(
        activeVolume.title,
        sectionIdx,
        undefined,
        activeVolume.id
      );

      if (speechSessionRef.current !== expectedSession || viewRef.current !== 'reading') {
        if (storedFile?.url) {
          URL.revokeObjectURL(storedFile.url);
        }
        return;
      }

      if (storedFile) {
        const audioName = 'name' in storedFile.file ? storedFile.file.name : 'chapter audio';
        showBindNotice(`Playing ${audioName} from disk`, 3000);
        await handlePlayRecordedChapter(sectionIdx, targetIdx, storedFile);
        return;
      }

      if (startSpeakingTimerRef.current) {
        clearTimeout(startSpeakingTimerRef.current);
      }
      startSpeakingTimerRef.current = window.setTimeout(() => {
        startSpeakingTimerRef.current = null;
        if (speechSessionRef.current === expectedSession && viewRef.current === 'reading') {
          startSpeakingFromPage(targetIdx);
        }
      }, 150);
    },
    [activeVolume, paginatedPages, settings.pageMode, handleChangePageIndex, handlePlayRecordedChapter, startSpeakingFromPage, showBindNotice]
  );

  const handleToggleReadAloud = useCallback(() => {
    unlockAudioOnUserGesture();
    if (isReadingAloud) {
      if (isSpeechPaused) {
        resumeSpeaking();
        setIsSpeechPaused(false);
      } else {
        pauseSpeaking();
        setIsSpeechPaused(true);
      }
      return;
    }
    if (!activeVolume) return;
    const startIdx = clampSpreadStart(
      resolvedPageIndex,
      paginatedPages.length,
      settings.pageMode
    );
    setView('reading');
    viewRef.current = 'reading';
    if (toggleReadAloudTimerRef.current) {
      clearTimeout(toggleReadAloudTimerRef.current);
    }
    toggleReadAloudTimerRef.current = window.setTimeout(() => {
      toggleReadAloudTimerRef.current = null;
      handleStartSpeakingFromPage(startIdx);
    }, 120);
  }, [
    isReadingAloud,
    isSpeechPaused,
    activeVolume,
    paginatedPages.length,
    settings.pageMode,
    handleStartSpeakingFromPage,
  ]);

  const handlePauseResumeSpeech = useCallback(() => {
    if (!isReadingAloud) return;
    if (isSpeechPaused) {
      resumeSpeaking();
      setIsSpeechPaused(false);
    } else {
      pauseSpeaking();
      setIsSpeechPaused(true);
    }
  }, [isReadingAloud, isSpeechPaused]);

  // Allow pressing S from the table view to open the separate Settings Book directly
  useEffect(() => {
    if (view !== 'table' || profileModalOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const isEditable =
        target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA');
      if (!isEditable && (e.key === 's' || e.key === 'S')) {
        e.preventDefault();
        openSettingsBook('table', false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [view, profileModalOpen, openSettingsBook]);

  return (
    <ReadingEnvironment
      environment={settings.environment}
      lighting={effectiveLighting}
      reducedTexture={settings.reducedTexture}
      isDraggingFiles={isDraggingFiles}
      onDragFilesChange={setIsDraggingFiles}
      onDropFiles={handleIncomingFiles}
    >
      {bindNotice && (
        <div
          role="status"
          aria-live="polite"
          className="fixed top-6 left-1/2 z-50 -translate-x-1/2 rounded-[2px] border border-[#C6BBA6] bg-[#F5EFE2] px-4 py-2 font-hand-kalam text-sm text-[#2A231C] shadow-md"
        >
          {bindNotice}
        </div>
      )}

      {view === 'binding' && bindingJob && (
        <BindingAnimation
          title={bindingJob.primary.title}
          fileCount={bindingJob.fileCount}
          identity={bindingJob.primary.identity}
          reducedMotion={settings.reducedMotion}
          onComplete={finishBindingAnimation}
        />
      )}

      {view === 'table' && (
        <ClosedTableView
          volumes={volumes}
          activeBookId={activeBookId}
          hasOpenedAnyBook={hasOpenedAnyBook}
          bookSize={settings.bookSize}
          cameraTilt={settings.cameraTilt}
          lighting={effectiveLighting}
          reducedTexture={settings.reducedTexture}
          isDraggingFiles={isDraggingFiles}
          pendingPrompt={pendingPrompt}
          onSelectFiles={handleIncomingFiles}
          onBindSampleManuscript={handleBindSampleManuscript}
          onOpenVolume={(id) => openVolume(id)}
          onOpenSettingsBook={() => openSettingsBook('table', false)}
          profile={profile}
          syncStatus={syncStatus}
          onOpenProfile={() => setProfileModalOpen(true)}
          shortcutsDisabled={profileModalOpen}
        />
      )}

      {view === 'reading' && activeVolume && (
        <OpenBookView
          volume={activeVolume}
          pages={paginatedPages}
          currentPageIndex={resolvedPageIndex}
          totalVolumesCount={volumes.length}
          settings={settings}
          effectiveLighting={effectiveLighting}
          resumeBlockId={resumeBlockId}
          isReadingAloud={isReadingAloud}
          isSpeechPaused={isSpeechPaused}
          activeSpeechCue={activeSpeechCue}
          liveCameraBarOpen={liveCameraBarOpen}
          onToggleLiveCameraBar={setLiveCameraBarOpen}
          onUpdateSettings={updateSettings}
          onChangePageIndex={handleChangePageIndex}
          onCloseBook={closeBook}
          onOpenBackCover={(focusSearch = false) => openSettingsBook('reading', focusSearch)}
          onToggleDogEar={handleToggleDogEar}
          onAddOrUpdateNote={handleAddOrUpdateNote}
          onDeleteNote={handleDeleteNote}
          onToggleNoteFold={handleToggleNoteFold}
          onSetHighlight={handleSetHighlight}
          onSaveFinalThought={handleSaveFinalThought}
          onRemoveVolume={handleRemoveVolume}
          onEmptyReadingRoom={handleEmptyReadingRoom}
          onToggleReadAloud={handleToggleReadAloud}
          onStartReadAloud={handleStartSpeakingFromPage}
          onRecordChapter={handleRecordChapterToFile}
          savedChapterIndices={savedChapterIndices}
          recordingSectionIndex={recordingSectionIndex}
          recordingProgressText={recordingProgressText}
          onPlayRecordedChapter={handlePlayRecordedChapter}
          onSkipSentence={handleSkipSentence}
          onPauseResumeSpeech={handlePauseResumeSpeech}
          onStopSpeech={stopAllSpeech}
          onDisableRestReminder={() => updateSettings({ restReminderEnabled: false })}
          profile={profile}
          syncStatus={syncStatus}
          onOpenProfile={() => setProfileModalOpen(true)}
          shortcutsDisabled={profileModalOpen}
        />
      )}

      {view === 'settings-book' && (
        <SettingsBookView
          volume={activeVolume}
          pages={paginatedPages}
          settings={settings}
          effectiveLighting={effectiveLighting}
          isReadingAloud={isReadingAloud}
          returnTarget={settingsReturnView === 'reading' && activeVolume ? 'reading' : 'table'}
          initialFocusSearch={focusSearchInSettings}
          onUpdateSettings={updateSettings}
          onUpdateVolumeIdentity={handleUpdateVolumeIdentity}
          onToggleReadAloud={handleToggleReadAloud}
          onAdjustCameraLive={() => {
            if (!activeVolume) return;
            setFocusSearchInSettings(false);
            setLiveCameraBarOpen(true);
            setView('reading');
          }}
          onJumpToPageIndex={(pageIdx, blockId) => {
            if (!activeVolume) return;
            handleChangePageIndex(pageIdx);
            if (blockId) setResumeBlockId(blockId);
            setFocusSearchInSettings(false);
            setView('reading');
          }}
          onReturn={() => {
            setFocusSearchInSettings(false);
            setView(settingsReturnView === 'reading' && activeVolume ? 'reading' : 'table');
          }}
          onCloseAllToTable={closeBook}
          shortcutsDisabled={profileModalOpen}
        />
      )}

      <ProfileModal
        isOpen={profileModalOpen}
        onClose={() => setProfileModalOpen(false)}
        profile={profile}
        syncStatus={syncStatus}
        lastSyncedAt={lastSyncedAt}
        syncError={syncError}
        onAuthSuccess={handleAuthSuccess}
        onSyncNow={handleSyncNow}
        onSignOut={handleSignOut}
      />
    </ReadingEnvironment>
  );
}
