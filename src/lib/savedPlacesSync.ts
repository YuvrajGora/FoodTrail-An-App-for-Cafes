import { isSupabaseConfigured, supabase } from './supabase';
import {
  getSavedPlaceIds,
  getSavedPlacesMeta,
  setSavedPlaceIds,
  setSavedPlacesMeta,
  type SavedPlaceMetaRecord,
  type SavedPlacesMetaMap,
} from './storage';

export type RemoteSavedPlaceRow = {
  id: string;
  place_id: string;
  deleted_at: string | null;
  created_at: string;
  updated_at: string;
};

export type SyncLifecycleState = 'guest' | 'idle' | 'syncing' | 'synced' | 'pending' | 'error';

export type SavedSyncSummary = {
  state: SyncLifecycleState;
  pendingCount: number;
  lastSyncedAt: string | null;
  error: string | null;
};

export type MergeSavedPlacesResult = {
  mergedIds: string[];
  mergedMeta: SavedPlacesMetaMap;
  toPush: SavedPlaceMetaRecord[];
};

function parseTimestampMs(iso?: string | null): number {
  if (!iso) return 0;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? 0 : ms;
}

/**
 * Pure deterministic LWW + tombstone conflict resolver for saved_places.
 * Exported directly so unit tests can exercise all conflict combinations without network dependencies.
 */
export function mergeSavedPlacesState(params: {
  localIds: string[];
  localMeta: SavedPlacesMetaMap;
  remoteRows: RemoteSavedPlaceRow[];
  validPlaceIds: Set<string>;
  nowIso?: string;
}): MergeSavedPlacesResult {
  const nowIso = params.nowIso ?? new Date().toISOString();
  const nextMeta: SavedPlacesMetaMap = { ...params.localMeta };
  const toPush: SavedPlaceMetaRecord[] = [];

  // Ensure any pre-existing local active savedIds missing metadata get a baseline pending entry
  for (const placeId of params.localIds) {
    if (!nextMeta[placeId]) {
      nextMeta[placeId] = {
        placeId,
        active: true,
        updatedAt: nowIso,
        deletedAt: null,
        syncStatus: 'pending',
        fromInitialMigration: true,
      };
    }
  }

  const remoteByPlaceId = new Map<string, RemoteSavedPlaceRow>();
  for (const row of params.remoteRows) {
    remoteByPlaceId.set(row.place_id, row);
  }

  const allPlaceIds = new Set<string>([
    ...Object.keys(nextMeta),
    ...remoteByPlaceId.keys(),
  ]);

  const activePlaceSet = new Set<string>();

  for (const placeId of allPlaceIds) {
    const local = nextMeta[placeId];
    const remote = remoteByPlaceId.get(placeId);
    const isEligibleForCloud = params.validPlaceIds.has(placeId);

    // Case 1: Only exists remotely
    if (!local && remote) {
      const isRemoteActive = remote.deleted_at === null;
      nextMeta[placeId] = {
        placeId,
        active: isRemoteActive,
        updatedAt: remote.updated_at,
        deletedAt: remote.deleted_at,
        syncStatus: 'synced',
      };
      if (isRemoteActive) {
        activePlaceSet.add(placeId);
      }
      continue;
    }

    // Case 2: Only exists locally
    if (local && !remote) {
      if (!isEligibleForCloud) {
        // Keep local data untouched, do not attempt invalid FK push
        if (local.active) activePlaceSet.add(placeId);
        continue;
      }

      if (local.active) {
        activePlaceSet.add(placeId);
        const pendingRecord: SavedPlaceMetaRecord = {
          ...local,
          syncStatus: 'pending',
        };
        nextMeta[placeId] = pendingRecord;
        toPush.push(pendingRecord);
      } else if (local.syncStatus !== 'synced') {
        // Local tombstone not yet persisted remotely: push tombstone so other devices stay consistent
        const pendingTombstone: SavedPlaceMetaRecord = {
          ...local,
          syncStatus: 'pending',
        };
        nextMeta[placeId] = pendingTombstone;
        toPush.push(pendingTombstone);
      }
      continue;
    }

    // Case 3: Exists both locally and remotely -> deterministic LWW + Tombstone rules
    if (local && remote) {
      const isRemoteActive = remote.deleted_at === null;
      const remoteEffectiveTime = isRemoteActive
        ? parseTimestampMs(remote.updated_at)
        : Math.max(parseTimestampMs(remote.deleted_at), parseTimestampMs(remote.updated_at));
      const localEffectiveTime = local.active
        ? parseTimestampMs(local.updatedAt)
        : Math.max(parseTimestampMs(local.deletedAt), parseTimestampMs(local.updatedAt));

      // 3A. Local record was already synced previously -> remote authoritative state wins if changed or newer
      if (local.syncStatus === 'synced') {
        if (remoteEffectiveTime >= localEffectiveTime || isRemoteActive !== local.active) {
          nextMeta[placeId] = {
            placeId,
            active: isRemoteActive,
            updatedAt: remote.updated_at,
            deletedAt: remote.deleted_at,
            syncStatus: 'synced',
          };
          if (isRemoteActive) activePlaceSet.add(placeId);
        } else if (local.active) {
          activePlaceSet.add(placeId);
        }
        continue;
      }

      // 3B. Local change is pending/failed (offline edit or initial guest migration)
      // Initial guest migration must NEVER overwrite an existing remote deletion tombstone!
      if (local.fromInitialMigration) {
        nextMeta[placeId] = {
          placeId,
          active: isRemoteActive,
          updatedAt: remote.updated_at,
          deletedAt: remote.deleted_at,
          syncStatus: 'synced',
        };
        if (isRemoteActive) activePlaceSet.add(placeId);
        continue;
      }

      // Explicit local action vs remote record: compare timestamps strictly
      // Notice: if remote is a deletion and local active timestamp is <= remote deletion, deletion wins!
      if (!isRemoteActive && local.active && localEffectiveTime <= remoteEffectiveTime) {
        nextMeta[placeId] = {
          placeId,
          active: false,
          updatedAt: remote.updated_at,
          deletedAt: remote.deleted_at,
          syncStatus: 'synced',
        };
        continue;
      }

      // If local is a deletion and local deletion >= remote updated_at, local deletion wins!
      if (!local.active && isRemoteActive && localEffectiveTime >= remoteEffectiveTime) {
        const pendingTombstone: SavedPlaceMetaRecord = {
          ...local,
          syncStatus: 'pending',
        };
        nextMeta[placeId] = pendingTombstone;
        if (isEligibleForCloud) toPush.push(pendingTombstone);
        continue;
      }

      // If both agree on active/deleted status:
      if (local.active === isRemoteActive) {
        nextMeta[placeId] = {
          placeId,
          active: isRemoteActive,
          updatedAt: remoteEffectiveTime >= localEffectiveTime ? remote.updated_at : local.updatedAt,
          deletedAt: isRemoteActive
            ? null
            : remoteEffectiveTime >= localEffectiveTime
              ? remote.deleted_at
              : local.deletedAt,
          syncStatus: 'synced',
        };
        if (isRemoteActive) activePlaceSet.add(placeId);
        continue;
      }

      // Differing explicit local action strictly newer than remote
      if (localEffectiveTime > remoteEffectiveTime) {
        const pendingRecord: SavedPlaceMetaRecord = {
          ...local,
          syncStatus: 'pending',
        };
        nextMeta[placeId] = pendingRecord;
        if (pendingRecord.active) activePlaceSet.add(placeId);
        if (isEligibleForCloud) toPush.push(pendingRecord);
      } else {
        // Remote is newer
        nextMeta[placeId] = {
          placeId,
          active: isRemoteActive,
          updatedAt: remote.updated_at,
          deletedAt: remote.deleted_at,
          syncStatus: 'synced',
        };
        if (isRemoteActive) activePlaceSet.add(placeId);
      }
    }
  }

  // Preserve original local ordering for retained bookmarks, and append newly pulled remote ones chronologically
  const mergedIds: string[] = [];
  const seen = new Set<string>();

  for (const id of params.localIds) {
    if (activePlaceSet.has(id) && !seen.has(id)) {
      mergedIds.push(id);
      seen.add(id);
    }
  }

  const remoteAdditions = [...activePlaceSet]
    .filter((id) => !seen.has(id))
    .sort((a, b) => {
      const ra = remoteByPlaceId.get(a);
      const rb = remoteByPlaceId.get(b);
      return parseTimestampMs(ra?.updated_at ?? ra?.created_at) - parseTimestampMs(rb?.updated_at ?? rb?.created_at);
    });

  for (const id of remoteAdditions) {
    mergedIds.push(id);
    seen.add(id);
  }

  return {
    mergedIds,
    mergedMeta: nextMeta,
    toPush,
  };
}

export function computeSavedSyncSummary(
  userId: string | null,
  meta: SavedPlacesMetaMap,
  isSyncing: boolean,
  lastSyncedAt: string | null,
  lastSyncError: string | null
): SavedSyncSummary {
  if (!userId || !isSupabaseConfigured) {
    return {
      state: 'guest',
      pendingCount: 0,
      lastSyncedAt: null,
      error: null,
    };
  }

  const values = Object.values(meta);
  const pendingCount = values.filter((m) => m.syncStatus !== 'synced').length;
  const failedItems = values.filter((m) => m.syncStatus === 'failed');

  if (isSyncing) {
    return {
      state: 'syncing',
      pendingCount,
      lastSyncedAt,
      error: lastSyncError,
    };
  }

  if (lastSyncError || failedItems.length > 0) {
    return {
      state: 'error',
      pendingCount,
      lastSyncedAt,
      error: lastSyncError || failedItems[0]?.lastError || 'Some bookmark changes failed to sync.',
    };
  }

  if (pendingCount > 0) {
    return {
      state: 'pending',
      pendingCount,
      lastSyncedAt,
      error: null,
    };
  }

  return {
    state: lastSyncedAt ? 'synced' : 'idle',
    pendingCount: 0,
    lastSyncedAt,
    error: null,
  };
}

/**
 * Full bidirectional synchronization of saved_places for an authenticated user:
 *  1. Fetches remote saved_places (active + deleted tombstones) via RLS.
 *  2. Runs deterministic LWW + tombstone merge against local user partition.
 *  3. Writes merged IDs & metadata locally immediately.
 *  4. Upserts pending local changes/tombstones idempotently to Supabase.
 *  5. Records server timestamps and marks synced records ONLY after DB confirmation.
 */
export async function syncSavedPlacesForUser(
  userId: string,
  validPlaceIds: Set<string>,
  options?: { isStale?: () => boolean }
): Promise<{
  ok: boolean;
  stale?: boolean;
  savedIds: string[];
  meta: SavedPlacesMetaMap;
  syncedAt: string | null;
  error?: string;
}> {
  const localIds = await getSavedPlaceIds(userId);
  const localMeta = await getSavedPlacesMeta(userId);

  if (!isSupabaseConfigured || !userId) {
    return {
      ok: false,
      savedIds: localIds,
      meta: localMeta,
      syncedAt: null,
      error: 'Cloud backend not configured or user not signed in.',
    };
  }

  try {
    // 1. Pull all remote rows (active + deleted tombstones)
    const { data: remoteData, error: fetchError } = await supabase
      .from('saved_places')
      .select('id, place_id, deleted_at, created_at, updated_at')
      .eq('user_id', userId);

    if (options?.isStale?.()) {
      return { ok: false, stale: true, savedIds: localIds, meta: localMeta, syncedAt: null };
    }

    if (fetchError) {
      return {
        ok: false,
        savedIds: localIds,
        meta: localMeta,
        syncedAt: null,
        error: `Could not fetch cloud bookmarks: ${fetchError.message}`,
      };
    }

    const remoteRows = (remoteData ?? []) as RemoteSavedPlaceRow[];

    // 2. Merge local and remote state deterministically
    const { mergedIds, mergedMeta, toPush } = mergeSavedPlacesState({
      localIds,
      localMeta,
      remoteRows,
      validPlaceIds,
    });

    if (options?.isStale?.()) {
      return { ok: false, stale: true, savedIds: localIds, meta: localMeta, syncedAt: null };
    }

    await setSavedPlaceIds(mergedIds, userId);
    await setSavedPlacesMeta(userId, mergedMeta);

    // 3. Push eligible local active bookmarks & tombstones idempotently
    if (toPush.length === 0) {
      return {
        ok: true,
        savedIds: mergedIds,
        meta: mergedMeta,
        syncedAt: new Date().toISOString(),
      };
    }

    const payloads = toPush.map((entry) => ({
      user_id: userId,
      place_id: entry.placeId,
      deleted_at: entry.active ? null : (entry.deletedAt ?? entry.updatedAt),
    }));

    const { data: upsertedRows, error: pushError } = await supabase
      .from('saved_places')
      .upsert(payloads, { onConflict: 'user_id,place_id' })
      .select('id, place_id, deleted_at, created_at, updated_at');

    if (options?.isStale?.()) {
      return { ok: false, stale: true, savedIds: mergedIds, meta: mergedMeta, syncedAt: null };
    }

    if (pushError) {
      const failedMeta: SavedPlacesMetaMap = { ...mergedMeta };
      for (const entry of toPush) {
        failedMeta[entry.placeId] = {
          ...failedMeta[entry.placeId],
          syncStatus: 'failed',
          lastError: pushError.message,
        };
      }
      await setSavedPlacesMeta(userId, failedMeta);
      return {
        ok: false,
        savedIds: mergedIds,
        meta: failedMeta,
        syncedAt: null,
        error: `Failed to sync bookmarks to cloud: ${pushError.message}`,
      };
    }

    // 4. Confirm returned cloud rows and update sync metadata with server timestamps
    const finalizedMeta: SavedPlacesMetaMap = { ...mergedMeta };
    const confirmedMap = new Map<string, RemoteSavedPlaceRow>();
    for (const row of (upsertedRows ?? []) as RemoteSavedPlaceRow[]) {
      confirmedMap.set(row.place_id, row);
    }

    for (const entry of toPush) {
      const confirmed = confirmedMap.get(entry.placeId);
      if (confirmed) {
        finalizedMeta[entry.placeId] = {
          placeId: entry.placeId,
          active: confirmed.deleted_at === null,
          updatedAt: confirmed.updated_at,
          deletedAt: confirmed.deleted_at,
          syncStatus: 'synced',
          fromInitialMigration: false,
        };
      } else {
        finalizedMeta[entry.placeId] = {
          ...finalizedMeta[entry.placeId],
          syncStatus: 'failed',
          lastError: 'Server did not return confirmation for bookmark.',
        };
      }
    }

    await setSavedPlacesMeta(userId, finalizedMeta);

    const anyUnconfirmed = toPush.some((e) => finalizedMeta[e.placeId]?.syncStatus !== 'synced');
    return {
      ok: !anyUnconfirmed,
      savedIds: mergedIds,
      meta: finalizedMeta,
      syncedAt: anyUnconfirmed ? null : new Date().toISOString(),
      error: anyUnconfirmed ? 'Some bookmarks could not be confirmed by server.' : undefined,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      savedIds: localIds,
      meta: localMeta,
      syncedAt: null,
      error: `Network error during bookmark sync: ${msg}`,
    };
  }
}

/**
 * Synchronizes a single bookmark save or soft-delete operation to public.saved_places.
 * Uses idempotent UPSERT on (user_id, place_id) so existing tombstones are cleanly cleared
 * on re-save, and soft deletes preserve deleted_at timestamps.
 */
export async function syncSingleSavedPlace(params: {
  userId: string;
  placeId: string;
  active: boolean;
  actionIso: string;
  validPlaceIds: Set<string>;
}): Promise<{
  ok: boolean;
  record?: SavedPlaceMetaRecord;
  error?: string;
}> {
  if (!isSupabaseConfigured || !params.userId) {
    return { ok: false, error: 'Offline or guest mode' };
  }
  if (!params.validPlaceIds.has(params.placeId)) {
    return { ok: false, error: 'Venue is local-only and not in cloud catalogue.' };
  }

  try {
    const { data, error } = await supabase
      .from('saved_places')
      .upsert(
        {
          user_id: params.userId,
          place_id: params.placeId,
          deleted_at: params.active ? null : params.actionIso,
        },
        { onConflict: 'user_id,place_id' }
      )
      .select('id, place_id, deleted_at, created_at, updated_at')
      .maybeSingle();

    if (error) {
      return {
        ok: false,
        record: {
          placeId: params.placeId,
          active: params.active,
          updatedAt: params.actionIso,
          deletedAt: params.active ? null : params.actionIso,
          syncStatus: 'failed',
          fromInitialMigration: false,
          lastError: error.message,
        },
        error: error.message,
      };
    }

    if (!data) {
      return {
        ok: false,
        record: {
          placeId: params.placeId,
          active: params.active,
          updatedAt: params.actionIso,
          deletedAt: params.active ? null : params.actionIso,
          syncStatus: 'failed',
          fromInitialMigration: false,
          lastError: 'No confirmation returned from Supabase.',
        },
        error: 'No confirmation returned from Supabase.',
      };
    }

    return {
      ok: true,
      record: {
        placeId: data.place_id,
        active: data.deleted_at === null,
        updatedAt: data.updated_at,
        deletedAt: data.deleted_at,
        syncStatus: 'synced',
        fromInitialMigration: false,
      },
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      record: {
        placeId: params.placeId,
        active: params.active,
        updatedAt: params.actionIso,
        deletedAt: params.active ? null : params.actionIso,
        syncStatus: 'failed',
        fromInitialMigration: false,
        lastError: msg,
      },
      error: msg,
    };
  }
}
