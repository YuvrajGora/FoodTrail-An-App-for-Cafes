import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { AppState, Platform } from 'react-native';
import placesData from '../data/places.json';
import type { Place, Visit } from '../types';
import {
  getSavedPlaceIds,
  getSavedPlacesMeta,
  getVisitClientId,
  getVisitPhotosMeta,
  getVisits,
  getVisitsMeta,
  setSavedPlaceIds,
  setSavedPlacesMeta,
  setVisitPhotosMeta,
  setVisits,
  setVisitsMeta,
  type SavedPlacesMetaMap,
  type VisitPhotosMetaMap,
  type VisitsMetaMap,
} from '../lib/storage';
import {
  computeSavedSyncSummary,
  syncSavedPlacesForUser,
  syncSingleSavedPlace,
  type SavedSyncSummary,
} from '../lib/savedPlacesSync';
import {
  computeVisitsSyncSummary,
  syncSingleVisit,
  syncVisitsForUser,
  type VisitsSyncSummary,
} from '../lib/visitsSync';
import {
  clearSignedPhotoUrlCache,
  computeVisitPhotosSyncSummary,
  syncVisitPhotosForUser,
  type VisitPhotosSyncSummary,
} from '../lib/visitPhotosSync';
import { isSupabaseConfigured } from '../lib/supabase';
import { useAuth } from './AuthContext';

type FoodTrailContextValue = {
  places: Place[];
  savedIds: string[];
  savedMeta: SavedPlacesMetaMap;
  savedSyncStatus: SavedSyncSummary;
  visits: Visit[];
  visitsMeta: VisitsMetaMap;
  visitsSyncStatus: VisitsSyncSummary;
  photosSyncStatus: VisitPhotosSyncSummary;
  ready: boolean;
  toggleSaved: (placeId: string) => Promise<void>;
  removeSaved: (placeId: string) => Promise<void>;
  isSaved: (placeId: string) => boolean;
  retrySavedSync: () => Promise<void>;
  retryVisitsSync: () => Promise<void>;
  retryPhotosSync: () => Promise<void>;
  addVisit: (visit: Visit) => Promise<void>;
  updateVisit: (visit: Visit) => Promise<void>;
  deleteVisit: (visitId: string) => Promise<void>;
};

const FoodTrailContext = createContext<FoodTrailContextValue | null>(null);
const seedPlaces = placesData as Place[];
const validPlaceIdSet = new Set<string>(seedPlaces.map((p) => p.id));

export function FoodTrailProvider({ children }: { children: React.ReactNode }) {
  const { user, loading: authLoading } = useAuth();
  const currentUserId = user?.id ?? null;

  const [savedIds, setSavedIds] = useState<string[]>([]);
  const [savedMeta, setSavedMeta] = useState<SavedPlacesMetaMap>({});
  const [isSyncingSaved, setIsSyncingSaved] = useState(false);
  const [lastSyncedAt, setLastSyncedAt] = useState<string | null>(null);
  const [lastSyncError, setLastSyncError] = useState<string | null>(null);

  const [visits, setVisitsState] = useState<Visit[]>([]);
  const [visitsMeta, setVisitsMetaState] = useState<VisitsMetaMap>({});
  const [visitPhotosMeta, setVisitPhotosMetaState] = useState<VisitPhotosMetaMap>({});
  const [isSyncingVisits, setIsSyncingVisits] = useState(false);
  const [lastVisitsSyncedAt, setLastVisitsSyncedAt] = useState<string | null>(null);
  const [lastVisitsSyncError, setLastVisitsSyncError] = useState<string | null>(null);
  const [isSyncingPhotos, setIsSyncingPhotos] = useState(false);
  const [lastPhotosSyncedAt, setLastPhotosSyncedAt] = useState<string | null>(null);
  const [lastPhotosSyncError, setLastPhotosSyncError] = useState<string | null>(null);

  const [ready, setReady] = useState(false);

  // Refs prevent race conditions across concurrent taps, network latency, and account switches
  const activeUserIdRef = useRef<string | null>(currentUserId);
  const savedIdsRef = useRef<string[]>([]);
  const savedMetaRef = useRef<SavedPlacesMetaMap>({});
  const visitsRef = useRef<Visit[]>([]);
  const visitsMetaRef = useRef<VisitsMetaMap>({});
  const visitPhotosMetaRef = useRef<VisitPhotosMetaMap>({});
  const mutationSeqRef = useRef<number>(0);
  const visitMutationSeqRef = useRef<number>(0);
  const syncInFlightRef = useRef<boolean>(false);
  const visitsSyncInFlightRef = useRef<boolean>(false);
  const photosSyncInFlightRef = useRef<boolean>(false);

  const runSavedSync = useCallback(async (targetUserId: string) => {
    if (!targetUserId || !isSupabaseConfigured || syncInFlightRef.current) return;
    if (activeUserIdRef.current !== targetUserId) return;

    syncInFlightRef.current = true;
    setIsSyncingSaved(true);
    setLastSyncError(null);

    try {
      while (activeUserIdRef.current === targetUserId) {
        const startSeq = mutationSeqRef.current;
        const result = await syncSavedPlacesForUser(targetUserId, validPlaceIdSet, {
          isStale: () => activeUserIdRef.current !== targetUserId || mutationSeqRef.current !== startSeq,
        });

        if (activeUserIdRef.current !== targetUserId) {
          return;
        }

        if (result.stale) {
          // A bookmark was modified locally while sync was in flight; loop and re-sync cleanly
          continue;
        }

        savedIdsRef.current = result.savedIds;
        savedMetaRef.current = result.meta;
        setSavedIds(result.savedIds);
        setSavedMeta(result.meta);

        if (result.ok) {
          setLastSyncedAt(result.syncedAt ?? new Date().toISOString());
          setLastSyncError(null);
        } else if (result.error) {
          setLastSyncError(result.error);
        }
        return;
      }
    } finally {
      syncInFlightRef.current = false;
      setIsSyncingSaved(false);
    }
  }, []);

  const runVisitPhotosSync = useCallback(async (targetUserId: string) => {
    if (!targetUserId || !isSupabaseConfigured || photosSyncInFlightRef.current) return;
    if (activeUserIdRef.current !== targetUserId) return;

    photosSyncInFlightRef.current = true;
    setIsSyncingPhotos(true);
    setLastPhotosSyncError(null);

    try {
      while (activeUserIdRef.current === targetUserId) {
        const startSeq = visitMutationSeqRef.current;
        const result = await syncVisitPhotosForUser(targetUserId, {
          isStale: () => activeUserIdRef.current !== targetUserId || visitMutationSeqRef.current !== startSeq,
        });

        if (activeUserIdRef.current !== targetUserId) {
          return;
        }

        if (result.stale) {
          continue;
        }

        visitsRef.current = result.visits;
        visitPhotosMetaRef.current = result.tombstones;
        setVisitsState(result.visits);
        setVisitPhotosMetaState(result.tombstones);

        if (result.ok) {
          setLastPhotosSyncedAt(result.syncedAt ?? new Date().toISOString());
          setLastPhotosSyncError(null);
        } else if (result.error) {
          setLastPhotosSyncError(result.error);
        }
        return;
      }
    } finally {
      photosSyncInFlightRef.current = false;
      setIsSyncingPhotos(false);
    }
  }, []);

  const runVisitsSync = useCallback(async (targetUserId: string) => {
    if (!targetUserId || !isSupabaseConfigured || visitsSyncInFlightRef.current) return;
    if (activeUserIdRef.current !== targetUserId) return;

    visitsSyncInFlightRef.current = true;
    setIsSyncingVisits(true);
    setLastVisitsSyncError(null);

    try {
      while (activeUserIdRef.current === targetUserId) {
        const startSeq = visitMutationSeqRef.current;
        const result = await syncVisitsForUser(targetUserId, validPlaceIdSet, {
          isStale: () => activeUserIdRef.current !== targetUserId || visitMutationSeqRef.current !== startSeq,
        });

        if (activeUserIdRef.current !== targetUserId) {
          return;
        }

        if (result.stale) {
          // A visit was created, edited, or deleted locally while sync was in flight; loop cleanly
          continue;
        }

        visitsRef.current = result.visits;
        visitsMetaRef.current = result.meta;
        setVisitsState(result.visits);
        setVisitsMetaState(result.meta);

        if (result.ok) {
          setLastVisitsSyncedAt(result.syncedAt ?? new Date().toISOString());
          setLastVisitsSyncError(null);
        } else if (result.error) {
          setLastVisitsSyncError(result.error);
        }

        // Sync visit_photos after parent visits confirm their remote UUIDs
        if (activeUserIdRef.current === targetUserId) {
          void runVisitPhotosSync(targetUserId);
        }
        return;
      }
    } finally {
      visitsSyncInFlightRef.current = false;
      setIsSyncingVisits(false);
    }
  }, [runVisitPhotosSync]);

  // Reload partitioned storage and trigger saved_places + visits + photo sync whenever active user changes
  useEffect(() => {
    let active = true;
    activeUserIdRef.current = currentUserId;
    mutationSeqRef.current += 1;
    visitMutationSeqRef.current += 1;
    clearSignedPhotoUrlCache();

    Promise.all([
      getSavedPlaceIds(currentUserId),
      currentUserId ? getSavedPlacesMeta(currentUserId) : Promise.resolve({} as SavedPlacesMetaMap),
      getVisits(currentUserId),
      currentUserId ? getVisitsMeta(currentUserId) : Promise.resolve({} as VisitsMetaMap),
      currentUserId ? getVisitPhotosMeta(currentUserId) : Promise.resolve({} as VisitPhotosMetaMap),
    ])
      .then(([saved, meta, recentVisits, vMeta, pMeta]) => {
        if (!active || activeUserIdRef.current !== currentUserId) return;

        savedIdsRef.current = saved;
        savedMetaRef.current = meta;
        visitsRef.current = recentVisits;
        visitsMetaRef.current = vMeta;
        visitPhotosMetaRef.current = pMeta;

        setSavedIds(saved);
        setSavedMeta(meta);
        setLastSyncedAt(null);
        setLastSyncError(null);

        setVisitsState(recentVisits);
        setVisitsMetaState(vMeta);
        setVisitPhotosMetaState(pMeta);
        setLastVisitsSyncedAt(null);
        setLastVisitsSyncError(null);
        setLastPhotosSyncedAt(null);
        setLastPhotosSyncError(null);

        setReady(true);

        if (currentUserId && !authLoading && isSupabaseConfigured) {
          void runSavedSync(currentUserId);
          void runVisitsSync(currentUserId);
        }
      })
      .catch(() => {
        if (active) setReady(true);
      });

    return () => {
      active = false;
    };
  }, [currentUserId, authLoading, runSavedSync, runVisitsSync]);

  // Retry pending/failed bookmarks, visits, and visit photos when the app returns to foreground
  useEffect(() => {
    if (Platform.OS === 'web' || !currentUserId || !isSupabaseConfigured) return;

    const subscription = AppState.addEventListener('change', (state) => {
      if (state === 'active' && activeUserIdRef.current === currentUserId) {
        const hasUnsyncedSaved = Object.values(savedMetaRef.current).some((m) => m.syncStatus !== 'synced');
        if (hasUnsyncedSaved) {
          void runSavedSync(currentUserId);
        }
        const hasUnsyncedVisits = Object.values(visitsMetaRef.current).some((m) => m.syncStatus !== 'synced');
        const hasUnsyncedPhotos =
          visitsRef.current.some((v) =>
            (v.photoItems ?? []).some((p) => p.kind === 'local' && p.syncStatus !== 'synced')
          ) || Object.values(visitPhotosMetaRef.current).some((t) => t.syncStatus !== 'synced');

        if (hasUnsyncedVisits) {
          void runVisitsSync(currentUserId);
        } else if (hasUnsyncedPhotos) {
          void runVisitPhotosSync(currentUserId);
        }
      }
    });

    return () => subscription.remove();
  }, [currentUserId, runSavedSync, runVisitsSync, runVisitPhotosSync]);

  const applyBookmarkChange = useCallback(
    async (placeId: string, shouldBeSaved: boolean) => {
      const targetUserId = activeUserIdRef.current;
      mutationSeqRef.current += 1;

      const prev = savedIdsRef.current;
      const alreadySaved = prev.includes(placeId);
      if (shouldBeSaved === alreadySaved) return;

      const next = shouldBeSaved ? [...prev, placeId] : prev.filter((id) => id !== placeId);
      savedIdsRef.current = next;
      setSavedIds(next);

      await setSavedPlaceIds(next, targetUserId);

      // Guest mode remains purely local
      if (!targetUserId || !isSupabaseConfigured) {
        return;
      }

      const actionIso = new Date().toISOString();
      const pendingMeta: SavedPlacesMetaMap = {
        ...savedMetaRef.current,
        [placeId]: {
          placeId,
          active: shouldBeSaved,
          updatedAt: actionIso,
          deletedAt: shouldBeSaved ? null : actionIso,
          syncStatus: 'pending',
          fromInitialMigration: false,
        },
      };

      savedMetaRef.current = pendingMeta;
      setSavedMeta(pendingMeta);
      await setSavedPlacesMeta(targetUserId, pendingMeta);

      // Push single change in the background without blocking UI
      const syncResult = await syncSingleSavedPlace({
        userId: targetUserId,
        placeId,
        active: shouldBeSaved,
        actionIso,
        validPlaceIds: validPlaceIdSet,
      });

      // Ignore stale result if user logged out, switched accounts, or mutated this same item more recently
      if (activeUserIdRef.current !== targetUserId) return;
      const currentMetaEntry = savedMetaRef.current[placeId];
      if (currentMetaEntry && currentMetaEntry.updatedAt !== actionIso) {
        return;
      }

      if (syncResult.record) {
        const updatedMeta: SavedPlacesMetaMap = {
          ...savedMetaRef.current,
          [placeId]: syncResult.record,
        };
        savedMetaRef.current = updatedMeta;
        setSavedMeta(updatedMeta);
        await setSavedPlacesMeta(targetUserId, updatedMeta);
      }

      if (syncResult.ok) {
        setLastSyncedAt(new Date().toISOString());
        setLastSyncError(null);
      } else if (syncResult.error) {
        setLastSyncError(syncResult.error);
      }
    },
    []
  );

  const toggleSaved = useCallback(
    async (placeId: string) => {
      const currentlySaved = savedIdsRef.current.includes(placeId);
      await applyBookmarkChange(placeId, !currentlySaved);
    },
    [applyBookmarkChange]
  );

  const removeSaved = useCallback(
    async (placeId: string) => {
      await applyBookmarkChange(placeId, false);
    },
    [applyBookmarkChange]
  );

  const retrySavedSync = useCallback(async () => {
    const uid = activeUserIdRef.current;
    if (!uid) return;
    await runSavedSync(uid);
  }, [runSavedSync]);

  const retryVisitsSync = useCallback(async () => {
    const uid = activeUserIdRef.current;
    if (!uid) return;
    await runVisitsSync(uid);
  }, [runVisitsSync]);

  const retryPhotosSync = useCallback(async () => {
    const uid = activeUserIdRef.current;
    if (!uid) return;
    const hasPendingVisit = Object.values(visitsMetaRef.current).some((m) => m.syncStatus !== 'synced');
    if (hasPendingVisit) {
      await runVisitsSync(uid);
    } else {
      await runVisitPhotosSync(uid);
    }
  }, [runVisitsSync, runVisitPhotosSync]);

  const isSaved = useCallback(
    (placeId: string) => {
      return savedIds.includes(placeId);
    },
    [savedIds]
  );

  const syncVisitMutationInBackground = useCallback(
    async (targetUserId: string, visit: Visit, active: boolean, actionIso: string) => {
      const clientId = getVisitClientId(visit);
      const syncResult = await syncSingleVisit({
        userId: targetUserId,
        visit,
        active,
        actionIso,
        validPlaceIds: validPlaceIdSet,
      });

      // Guard against account switch, logout, or newer local mutation on this same visit
      if (activeUserIdRef.current !== targetUserId) return;
      const currentMetaEntry = visitsMetaRef.current[clientId];
      if (currentMetaEntry && currentMetaEntry.updatedAt !== actionIso) {
        return;
      }

      const nextMeta: VisitsMetaMap = {
        ...visitsMetaRef.current,
        [clientId]: syncResult.record,
      };
      visitsMetaRef.current = nextMeta;
      setVisitsMetaState(nextMeta);
      await setVisitsMeta(targetUserId, nextMeta);

      // Update local active visit record with confirmed remote UUID & server timestamps
      if (syncResult.ok && active && syncResult.syncedVisit) {
        const synced = syncResult.syncedVisit;
        const nextVisits = visitsRef.current.map((v) =>
          getVisitClientId(v) === clientId ? synced : v
        );
        visitsRef.current = nextVisits;
        setVisitsState(nextVisits);
        await setVisits(nextVisits, targetUserId);
      }

      if (syncResult.ok) {
        setLastVisitsSyncedAt(new Date().toISOString());
        setLastVisitsSyncError(null);

        if (active && activeUserIdRef.current === targetUserId) {
          const hasPhotosToUpload = (syncResult.syncedVisit?.photoItems ?? []).some(
            (p) => p.kind === 'local' && p.syncStatus !== 'synced'
          );
          const hasPendingDeletions = Object.values(visitPhotosMetaRef.current).some(
            (t) => t.syncStatus !== 'synced'
          );
          if (hasPhotosToUpload || hasPendingDeletions) {
            void runVisitPhotosSync(targetUserId);
          }
        }
      } else if (syncResult.error) {
        setLastVisitsSyncError(syncResult.error);
      }
    },
    [runVisitPhotosSync]
  );

  const addVisit = useCallback(
    async (visit: Visit) => {
      const targetUserId = activeUserIdRef.current;
      visitMutationSeqRef.current += 1;

      const actionIso = visit.updatedAt ?? visit.createdAt ?? new Date().toISOString();
      const clientId = getVisitClientId(visit);
      const normalizedVisit: Visit = {
        ...visit,
        clientId,
        remoteId: visit.remoteId ?? null,
        updatedAt: actionIso,
      };

      const next = [normalizedVisit, ...visitsRef.current];
      visitsRef.current = next;
      setVisitsState(next);
      await setVisits(next, targetUserId);

      // Guest mode stays purely local
      if (!targetUserId || !isSupabaseConfigured) {
        return;
      }

      const pendingMeta: VisitsMetaMap = {
        ...visitsMetaRef.current,
        [clientId]: {
          clientId,
          remoteId: normalizedVisit.remoteId ?? null,
          active: true,
          updatedAt: actionIso,
          deletedAt: null,
          syncStatus: 'pending',
          fromInitialMigration: false,
          snapshot: normalizedVisit,
        },
      };

      visitsMetaRef.current = pendingMeta;
      setVisitsMetaState(pendingMeta);
      await setVisitsMeta(targetUserId, pendingMeta);

      void syncVisitMutationInBackground(targetUserId, normalizedVisit, true, actionIso);
    },
    [syncVisitMutationInBackground]
  );

  const updateVisit = useCallback(
    async (updatedVisit: Visit) => {
      const targetUserId = activeUserIdRef.current;
      visitMutationSeqRef.current += 1;

      const actionIso = new Date().toISOString();
      const clientId = getVisitClientId(updatedVisit);
      const existingMeta = visitsMetaRef.current[clientId];
      const existingVisit = visitsRef.current.find((v) => v.id === updatedVisit.id);

      const normalizedVisit: Visit = {
        ...updatedVisit,
        clientId,
        remoteId: updatedVisit.remoteId ?? existingVisit?.remoteId ?? existingMeta?.remoteId ?? null,
        updatedAt: actionIso,
      };

      const next = visitsRef.current.map((v) =>
        v.id === updatedVisit.id ? normalizedVisit : v
      );
      visitsRef.current = next;
      setVisitsState(next);
      await setVisits(next, targetUserId);

      if (!targetUserId || !isSupabaseConfigured) {
        return;
      }

      // Record tombstones for any synced/remote photos removed while editing
      const prevItems = existingVisit?.photoItems ?? [];
      const nextClientIds = new Set((normalizedVisit.photoItems ?? []).map((p) => p.clientId));
      const removedCloudPhotos = prevItems.filter(
        (p) =>
          p.kind !== 'external' &&
          !nextClientIds.has(p.clientId) &&
          (Boolean(p.remoteId) || Boolean(p.storagePath))
      );

      if (removedCloudPhotos.length > 0) {
        const nextPhotoTombstones: VisitPhotosMetaMap = { ...visitPhotosMetaRef.current };
        for (const removed of removedCloudPhotos) {
          nextPhotoTombstones[removed.clientId] = {
            clientId: removed.clientId,
            remoteId: removed.remoteId ?? null,
            visitClientId: clientId,
            remoteVisitId: normalizedVisit.remoteId ?? null,
            storagePath: removed.storagePath ?? null,
            deletedAt: actionIso,
            syncStatus: 'pending',
          };
        }
        visitPhotosMetaRef.current = nextPhotoTombstones;
        setVisitPhotosMetaState(nextPhotoTombstones);
        await setVisitPhotosMeta(targetUserId, nextPhotoTombstones);
      }

      const pendingMeta: VisitsMetaMap = {
        ...visitsMetaRef.current,
        [clientId]: {
          clientId,
          remoteId: normalizedVisit.remoteId ?? null,
          active: true,
          updatedAt: actionIso,
          deletedAt: null,
          syncStatus: 'pending',
          fromInitialMigration: false,
          snapshot: normalizedVisit,
        },
      };

      visitsMetaRef.current = pendingMeta;
      setVisitsMetaState(pendingMeta);
      await setVisitsMeta(targetUserId, pendingMeta);

      void syncVisitMutationInBackground(targetUserId, normalizedVisit, true, actionIso);
    },
    [syncVisitMutationInBackground]
  );

  const deleteVisit = useCallback(
    async (visitId: string) => {
      const targetUserId = activeUserIdRef.current;
      visitMutationSeqRef.current += 1;

      const targetVisit = visitsRef.current.find(
        (v) => v.id === visitId || getVisitClientId(v) === visitId
      );
      const next = visitsRef.current.filter((v) => v.id !== visitId);
      visitsRef.current = next;
      setVisitsState(next);
      await setVisits(next, targetUserId);

      if (!targetUserId || !isSupabaseConfigured || !targetVisit) {
        return;
      }

      const actionIso = new Date().toISOString();
      const clientId = getVisitClientId(targetVisit);
      const existingMeta = visitsMetaRef.current[clientId];
      const tombstoneSnapshot: Visit = {
        ...targetVisit,
        clientId,
        remoteId: targetVisit.remoteId ?? existingMeta?.remoteId ?? null,
        updatedAt: actionIso,
      };

      const pendingTombstone: VisitsMetaMap = {
        ...visitsMetaRef.current,
        [clientId]: {
          clientId,
          remoteId: tombstoneSnapshot.remoteId ?? null,
          active: false,
          updatedAt: actionIso,
          deletedAt: actionIso,
          syncStatus: 'pending',
          fromInitialMigration: false,
          snapshot: tombstoneSnapshot,
        },
      };

      visitsMetaRef.current = pendingTombstone;
      setVisitsMetaState(pendingTombstone);
      await setVisitsMeta(targetUserId, pendingTombstone);

      void syncVisitMutationInBackground(targetUserId, tombstoneSnapshot, false, actionIso);
    },
    [syncVisitMutationInBackground]
  );

  const savedSyncStatus = useMemo(
    () =>
      computeSavedSyncSummary(
        currentUserId,
        savedMeta,
        isSyncingSaved,
        lastSyncedAt,
        lastSyncError
      ),
    [currentUserId, savedMeta, isSyncingSaved, lastSyncedAt, lastSyncError]
  );

  const visitsSyncStatus = useMemo(
    () =>
      computeVisitsSyncSummary(
        currentUserId,
        visitsMeta,
        isSyncingVisits,
        lastVisitsSyncedAt,
        lastVisitsSyncError
      ),
    [currentUserId, visitsMeta, isSyncingVisits, lastVisitsSyncedAt, lastVisitsSyncError]
  );

  const photosSyncStatus = useMemo(
    () =>
      computeVisitPhotosSyncSummary(
        currentUserId,
        visits,
        visitPhotosMeta,
        isSyncingPhotos,
        lastPhotosSyncedAt,
        lastPhotosSyncError
      ),
    [currentUserId, visits, visitPhotosMeta, isSyncingPhotos, lastPhotosSyncedAt, lastPhotosSyncError]
  );

  const value = useMemo(
    () => ({
      places: seedPlaces,
      savedIds,
      savedMeta,
      savedSyncStatus,
      visits,
      visitsMeta,
      visitsSyncStatus,
      photosSyncStatus,
      ready,
      toggleSaved,
      removeSaved,
      isSaved,
      retrySavedSync,
      retryVisitsSync,
      retryPhotosSync,
      addVisit,
      updateVisit,
      deleteVisit,
    }),
    [
      savedIds,
      savedMeta,
      savedSyncStatus,
      visits,
      visitsMeta,
      visitsSyncStatus,
      photosSyncStatus,
      ready,
      toggleSaved,
      removeSaved,
      isSaved,
      retrySavedSync,
      retryVisitsSync,
      retryPhotosSync,
      addVisit,
      updateVisit,
      deleteVisit,
    ]
  );

  return <FoodTrailContext.Provider value={value}>{children}</FoodTrailContext.Provider>;
}

export function useFoodTrail() {
  const value = useContext(FoodTrailContext);
  if (!value) throw new Error('useFoodTrail must be used within FoodTrailProvider');
  return value;
}
