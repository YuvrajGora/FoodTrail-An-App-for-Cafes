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
  getVisits,
  setSavedPlaceIds,
  setSavedPlacesMeta,
  setVisits,
  type SavedPlacesMetaMap,
} from '../lib/storage';
import {
  computeSavedSyncSummary,
  syncSavedPlacesForUser,
  syncSingleSavedPlace,
  type SavedSyncSummary,
} from '../lib/savedPlacesSync';
import { isSupabaseConfigured } from '../lib/supabase';
import { useAuth } from './AuthContext';

type FoodTrailContextValue = {
  places: Place[];
  savedIds: string[];
  savedMeta: SavedPlacesMetaMap;
  savedSyncStatus: SavedSyncSummary;
  visits: Visit[];
  ready: boolean;
  toggleSaved: (placeId: string) => Promise<void>;
  removeSaved: (placeId: string) => Promise<void>;
  isSaved: (placeId: string) => boolean;
  retrySavedSync: () => Promise<void>;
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
  const [ready, setReady] = useState(false);

  // Refs prevent race conditions across concurrent taps, network latency, and account switches
  const activeUserIdRef = useRef<string | null>(currentUserId);
  const savedIdsRef = useRef<string[]>([]);
  const savedMetaRef = useRef<SavedPlacesMetaMap>({});
  const visitsRef = useRef<Visit[]>([]);
  const mutationSeqRef = useRef<number>(0);
  const syncInFlightRef = useRef<boolean>(false);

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

  // Reload partitioned storage and trigger saved_places sync whenever active user changes
  useEffect(() => {
    let active = true;
    activeUserIdRef.current = currentUserId;
    mutationSeqRef.current += 1;

    Promise.all([
      getSavedPlaceIds(currentUserId),
      currentUserId ? getSavedPlacesMeta(currentUserId) : Promise.resolve({} as SavedPlacesMetaMap),
      getVisits(currentUserId),
    ])
      .then(([saved, meta, recentVisits]) => {
        if (!active || activeUserIdRef.current !== currentUserId) return;

        savedIdsRef.current = saved;
        savedMetaRef.current = meta;
        visitsRef.current = recentVisits;

        setSavedIds(saved);
        setSavedMeta(meta);
        setVisitsState(recentVisits);
        setLastSyncedAt(null);
        setLastSyncError(null);
        setReady(true);

        if (currentUserId && !authLoading && isSupabaseConfigured) {
          void runSavedSync(currentUserId);
        }
      })
      .catch(() => {
        if (active) setReady(true);
      });

    return () => {
      active = false;
    };
  }, [currentUserId, authLoading, runSavedSync]);

  // Retry pending/failed saved_places when the app returns to foreground
  useEffect(() => {
    if (Platform.OS === 'web' || !currentUserId || !isSupabaseConfigured) return;

    const subscription = AppState.addEventListener('change', (state) => {
      if (state === 'active' && activeUserIdRef.current === currentUserId) {
        const hasUnsynced = Object.values(savedMetaRef.current).some((m) => m.syncStatus !== 'synced');
        if (hasUnsynced) {
          void runSavedSync(currentUserId);
        }
      }
    });

    return () => subscription.remove();
  }, [currentUserId, runSavedSync]);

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

  const isSaved = useCallback(
    (placeId: string) => {
      return savedIds.includes(placeId);
    },
    [savedIds]
  );

  const addVisit = useCallback(
    async (visit: Visit) => {
      const next = [visit, ...visitsRef.current];
      visitsRef.current = next;
      setVisitsState(next);
      await setVisits(next, currentUserId);
    },
    [currentUserId]
  );

  const updateVisit = useCallback(
    async (updatedVisit: Visit) => {
      const next = visitsRef.current.map((v) =>
        v.id === updatedVisit.id ? { ...updatedVisit, updatedAt: new Date().toISOString() } : v
      );
      visitsRef.current = next;
      setVisitsState(next);
      await setVisits(next, currentUserId);
    },
    [currentUserId]
  );

  const deleteVisit = useCallback(
    async (visitId: string) => {
      const next = visitsRef.current.filter((v) => v.id !== visitId);
      visitsRef.current = next;
      setVisitsState(next);
      await setVisits(next, currentUserId);
    },
    [currentUserId]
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

  const value = useMemo(
    () => ({
      places: seedPlaces,
      savedIds,
      savedMeta,
      savedSyncStatus,
      visits,
      ready,
      toggleSaved,
      removeSaved,
      isSaved,
      retrySavedSync,
      addVisit,
      updateVisit,
      deleteVisit,
    }),
    [
      savedIds,
      savedMeta,
      savedSyncStatus,
      visits,
      ready,
      toggleSaved,
      removeSaved,
      isSaved,
      retrySavedSync,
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
