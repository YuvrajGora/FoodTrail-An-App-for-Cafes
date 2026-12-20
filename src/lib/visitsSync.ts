import { isSupabaseConfigured, supabase } from './supabase';
import {
  getVisitClientId,
  getVisits,
  getVisitsMeta,
  setVisits,
  setVisitsMeta,
  type VisitMetaRecord,
  type VisitsMetaMap,
} from './storage';
import type { Visit } from '../types';

export type RemoteVisitRow = {
  id: string;
  user_id: string;
  client_id: string | null;
  place_id: string | null;
  place_name: string;
  visit_date: string;
  spend: number | null;
  personal_share: number | null;
  party_size: number | null;
  rating: number | null;
  items: string;
  companions: string;
  notes: string;
  deleted_at: string | null;
  created_at: string;
  updated_at: string;
};

export type VisitSyncLifecycleState = 'guest' | 'idle' | 'syncing' | 'synced' | 'pending' | 'error';

export type VisitsSyncSummary = {
  state: VisitSyncLifecycleState;
  pendingCount: number;
  lastSyncedAt: string | null;
  error: string | null;
};

export type MergeVisitsResult = {
  mergedVisits: Visit[];
  mergedMeta: VisitsMetaMap;
  toPush: VisitMetaRecord[];
};

const VISIT_SELECT_COLUMNS =
  'id, user_id, client_id, place_id, place_name, visit_date, spend, personal_share, party_size, rating, items, companions, notes, deleted_at, created_at, updated_at';

function parseTimestampMs(iso?: string | null): number {
  if (!iso) return 0;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? 0 : ms;
}

function toNullableNumber(val: unknown): number | null {
  if (val === null || val === undefined || val === '') return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

function normalizeNullableInt(val: unknown): number | null {
  const n = toNullableNumber(val);
  if (n === null) return null;
  const rounded = Math.round(n);
  return rounded >= 1 ? rounded : null;
}

function normalizeNonNegative(val: unknown): number | null {
  const n = toNullableNumber(val);
  if (n === null) return null;
  return n >= 0 ? n : null;
}

function normalizeRating(val: unknown): number | null {
  const n = toNullableNumber(val);
  if (n === null) return null;
  if (n < 0 || n > 10) return null;
  return Math.round(n * 10) / 10;
}

export function mapRemoteVisitToLocal(row: RemoteVisitRow, existingLocal?: Visit): Visit {
  const clientId = (row.client_id && row.client_id.trim()) || row.id;
  return {
    id: existingLocal?.id ?? clientId,
    clientId,
    remoteId: row.id,
    placeId: row.place_id ?? '',
    placeName: row.place_name,
    visitDate: row.visit_date,
    spend: normalizeNonNegative(row.spend),
    personalShare: normalizeNonNegative(row.personal_share),
    partySize: normalizeNullableInt(row.party_size),
    rating: normalizeRating(row.rating),
    items: row.items ?? '',
    companions: row.companions ?? '',
    notes: row.notes ?? '',
    // Preserve local/synced photo metadata & external URLs; Phase 7 photo sync reconciles visit_photos
    photos: existingLocal?.photos,
    photoItems: existingLocal?.photoItems,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function buildVisitUpsertPayload(
  userId: string,
  visit: Visit,
  validPlaceIds: Set<string>,
  deletedAt: string | null
) {
  const clientId = getVisitClientId(visit);
  const placeName = visit.placeName.trim() || 'Unnamed Venue';
  const eligiblePlaceId = visit.placeId && validPlaceIds.has(visit.placeId) ? visit.placeId : null;

  return {
    user_id: userId,
    client_id: clientId,
    place_id: eligiblePlaceId,
    place_name: placeName,
    visit_date: visit.visitDate,
    spend: normalizeNonNegative(visit.spend),
    personal_share: normalizeNonNegative(visit.personalShare),
    party_size: normalizeNullableInt(visit.partySize),
    rating: normalizeRating(visit.rating),
    items: visit.items ?? '',
    companions: visit.companions ?? '',
    notes: visit.notes ?? '',
    deleted_at: deletedAt,
    created_at: visit.createdAt || new Date().toISOString(),
  };
}

/**
 * Pure deterministic LWW + tombstone conflict resolver for public.visits.
 * Merges by stable client_id so multiple visits to the same restaurant remain independent.
 */
export function mergeVisitsState(params: {
  localVisits: Visit[];
  localMeta: VisitsMetaMap;
  remoteRows: RemoteVisitRow[];
  nowIso?: string;
}): MergeVisitsResult {
  const nowIso = params.nowIso ?? new Date().toISOString();
  const nextMeta: VisitsMetaMap = { ...params.localMeta };
  const localByClientId = new Map<string, Visit>();

  for (const v of params.localVisits) {
    const clientId = getVisitClientId(v);
    localByClientId.set(clientId, { ...v, clientId });

    if (!nextMeta[clientId]) {
      nextMeta[clientId] = {
        clientId,
        remoteId: v.remoteId ?? null,
        active: true,
        updatedAt: v.updatedAt ?? v.createdAt ?? nowIso,
        deletedAt: null,
        syncStatus: 'pending',
        fromInitialMigration: true,
        snapshot: { ...v, clientId },
      };
    } else if (nextMeta[clientId].active && !nextMeta[clientId].snapshot) {
      nextMeta[clientId] = {
        ...nextMeta[clientId],
        snapshot: { ...v, clientId },
      };
    }
  }

  const remoteByKey = new Map<string, RemoteVisitRow>();
  for (const row of params.remoteRows) {
    const key = (row.client_id && row.client_id.trim()) || row.id;
    remoteByKey.set(key, row);
  }

  const allClientIds = new Set<string>([
    ...Object.keys(nextMeta),
    ...remoteByKey.keys(),
  ]);

  const activeVisitMap = new Map<string, Visit>();
  const toPush: VisitMetaRecord[] = [];

  for (const clientId of allClientIds) {
    const localMetaRec = nextMeta[clientId];
    const localVisit = localByClientId.get(clientId) ?? localMetaRec?.snapshot;
    const remote = remoteByKey.get(clientId);

    // Case 1: Exists only remotely
    if (!localMetaRec && remote) {
      const isRemoteActive = remote.deleted_at === null;
      const mapped = mapRemoteVisitToLocal(remote);
      nextMeta[clientId] = {
        clientId,
        remoteId: remote.id,
        active: isRemoteActive,
        updatedAt: remote.updated_at,
        deletedAt: remote.deleted_at,
        syncStatus: 'synced',
        snapshot: isRemoteActive ? mapped : undefined,
      };
      if (isRemoteActive) {
        activeVisitMap.set(clientId, mapped);
      }
      continue;
    }

    // Case 2: Exists only locally
    if (localMetaRec && !remote) {
      if (localMetaRec.active && localVisit) {
        const normalizedLocal: Visit = {
          ...localVisit,
          clientId,
          remoteId: localVisit.remoteId ?? localMetaRec.remoteId ?? null,
        };
        const pendingRecord: VisitMetaRecord = {
          ...localMetaRec,
          syncStatus: 'pending',
          snapshot: normalizedLocal,
        };
        nextMeta[clientId] = pendingRecord;
        activeVisitMap.set(clientId, normalizedLocal);
        toPush.push(pendingRecord);
      } else if (!localMetaRec.active && localMetaRec.syncStatus !== 'synced' && localMetaRec.snapshot) {
        const pendingTombstone: VisitMetaRecord = {
          ...localMetaRec,
          syncStatus: 'pending',
        };
        nextMeta[clientId] = pendingTombstone;
        toPush.push(pendingTombstone);
      }
      continue;
    }

    // Case 3: Exists both locally and remotely
    if (localMetaRec && remote) {
      const isRemoteActive = remote.deleted_at === null;
      const remoteEffectiveTime = isRemoteActive
        ? parseTimestampMs(remote.updated_at)
        : Math.max(parseTimestampMs(remote.deleted_at), parseTimestampMs(remote.updated_at));
      const localEffectiveTime = localMetaRec.active
        ? parseTimestampMs(localMetaRec.updatedAt)
        : Math.max(parseTimestampMs(localMetaRec.deletedAt), parseTimestampMs(localMetaRec.updatedAt));

      // 3A. Previously synced -> follow remote authoritative state if changed or newer
      if (localMetaRec.syncStatus === 'synced') {
        if (remoteEffectiveTime >= localEffectiveTime || isRemoteActive !== localMetaRec.active) {
          const mapped = mapRemoteVisitToLocal(remote, localVisit);
          nextMeta[clientId] = {
            clientId,
            remoteId: remote.id,
            active: isRemoteActive,
            updatedAt: remote.updated_at,
            deletedAt: remote.deleted_at,
            syncStatus: 'synced',
            snapshot: isRemoteActive ? mapped : undefined,
          };
          if (isRemoteActive) activeVisitMap.set(clientId, mapped);
        } else if (localMetaRec.active && localVisit) {
          activeVisitMap.set(clientId, { ...localVisit, remoteId: remote.id, clientId });
        }
        continue;
      }

      // 3B. Initial guest migration must NEVER resurrect a remote tombstone
      if (localMetaRec.fromInitialMigration) {
        if (!isRemoteActive || remoteEffectiveTime >= localEffectiveTime) {
          const mapped = mapRemoteVisitToLocal(remote, localVisit);
          nextMeta[clientId] = {
            clientId,
            remoteId: remote.id,
            active: isRemoteActive,
            updatedAt: remote.updated_at,
            deletedAt: remote.deleted_at,
            syncStatus: 'synced',
            snapshot: isRemoteActive ? mapped : undefined,
          };
          if (isRemoteActive) activeVisitMap.set(clientId, mapped);
          continue;
        }
      }

      // 3C. Tombstone protection: older active edit must never resurrect newer remote deletion
      if (!isRemoteActive && localMetaRec.active && localEffectiveTime <= remoteEffectiveTime) {
        nextMeta[clientId] = {
          clientId,
          remoteId: remote.id,
          active: false,
          updatedAt: remote.updated_at,
          deletedAt: remote.deleted_at,
          syncStatus: 'synced',
        };
        continue;
      }

      // 3D. Local deletion >= remote updated_at -> local deletion wins
      if (!localMetaRec.active && isRemoteActive && localEffectiveTime >= remoteEffectiveTime) {
        const snapshot = localVisit ?? mapRemoteVisitToLocal(remote);
        const pendingTombstone: VisitMetaRecord = {
          ...localMetaRec,
          remoteId: remote.id,
          syncStatus: 'pending',
          snapshot,
        };
        nextMeta[clientId] = pendingTombstone;
        toPush.push(pendingTombstone);
        continue;
      }

      // 3E. Both deleted or both active with strictly newer/older timestamps
      if (!localMetaRec.active && !isRemoteActive) {
        nextMeta[clientId] = {
          clientId,
          remoteId: remote.id,
          active: false,
          updatedAt: remoteEffectiveTime >= localEffectiveTime ? remote.updated_at : localMetaRec.updatedAt,
          deletedAt:
            remoteEffectiveTime >= localEffectiveTime ? remote.deleted_at : localMetaRec.deletedAt,
          syncStatus: 'synced',
        };
        continue;
      }

      if (localEffectiveTime > remoteEffectiveTime && localVisit) {
        const normalizedLocal: Visit = {
          ...localVisit,
          clientId,
          remoteId: remote.id,
        };
        const pendingRecord: VisitMetaRecord = {
          ...localMetaRec,
          remoteId: remote.id,
          syncStatus: 'pending',
          snapshot: normalizedLocal,
        };
        nextMeta[clientId] = pendingRecord;
        if (pendingRecord.active) activeVisitMap.set(clientId, normalizedLocal);
        toPush.push(pendingRecord);
      } else {
        const mapped = mapRemoteVisitToLocal(remote, localVisit);
        nextMeta[clientId] = {
          clientId,
          remoteId: remote.id,
          active: isRemoteActive,
          updatedAt: remote.updated_at,
          deletedAt: remote.deleted_at,
          syncStatus: 'synced',
          snapshot: isRemoteActive ? mapped : undefined,
        };
        if (isRemoteActive) activeVisitMap.set(clientId, mapped);
      }
    }
  }

  // Chronological newest-first order preserving local consistency
  const mergedVisits = [...activeVisitMap.values()].sort((a, b) => {
    const dateCmp = b.visitDate.localeCompare(a.visitDate);
    if (dateCmp !== 0) return dateCmp;
    return parseTimestampMs(b.createdAt) - parseTimestampMs(a.createdAt);
  });

  return {
    mergedVisits,
    mergedMeta: nextMeta,
    toPush,
  };
}

export function computeVisitsSyncSummary(
  userId: string | null,
  meta: VisitsMetaMap,
  isSyncing: boolean,
  lastSyncedAt: string | null,
  lastSyncError: string | null
): VisitsSyncSummary {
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
      error: lastSyncError || failedItems[0]?.lastError || 'Some visits failed to sync.',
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

async function upsertAndVerifyVisit(
  userId: string,
  entry: VisitMetaRecord,
  validPlaceIds: Set<string>
): Promise<{ ok: boolean; row?: RemoteVisitRow; error?: string }> {
  const visit = entry.snapshot;
  if (!visit) {
    return { ok: false, error: 'Missing local visit snapshot for sync.' };
  }

  const deletedAt = entry.active ? null : (entry.deletedAt ?? entry.updatedAt ?? new Date().toISOString());
  const payload = buildVisitUpsertPayload(userId, visit, validPlaceIds, deletedAt);

  // If the row originated remotely with null client_id, update directly by remote UUID and backfill client_id
  if (entry.remoteId && visit.remoteId === entry.remoteId && visit.id === entry.remoteId) {
    const { data: byIdData, error: byIdError } = await supabase
      .from('visits')
      .update(payload)
      .eq('id', entry.remoteId)
      .eq('user_id', userId)
      .select(VISIT_SELECT_COLUMNS)
      .maybeSingle();

    if (byIdError) {
      return { ok: false, error: byIdError.message };
    }
    if (byIdData) {
      return { ok: true, row: byIdData as RemoteVisitRow };
    }
  }

  const { data, error } = await supabase
    .from('visits')
    .upsert(payload, { onConflict: 'user_id,client_id' })
    .select(VISIT_SELECT_COLUMNS)
    .maybeSingle();

  if (error) {
    return { ok: false, error: error.message };
  }
  if (!data) {
    return { ok: false, error: 'Cloud did not return confirmation for visit record.' };
  }

  return { ok: true, row: data as RemoteVisitRow };
}

/**
 * Restart-safe bidirectional visit synchronization for an authenticated user.
 * Uploads pending visits per record and checkpoints each verified cloud UUID & timestamp
 * immediately into AsyncStorage so interrupted migrations resume cleanly without duplicates.
 */
export async function syncVisitsForUser(
  userId: string,
  validPlaceIds: Set<string>,
  options?: { isStale?: () => boolean }
): Promise<{
  ok: boolean;
  stale?: boolean;
  visits: Visit[];
  meta: VisitsMetaMap;
  syncedAt: string | null;
  error?: string;
}> {
  const localVisits = await getVisits(userId);
  const localMeta = await getVisitsMeta(userId);

  if (!isSupabaseConfigured || !userId) {
    return {
      ok: false,
      visits: localVisits,
      meta: localMeta,
      syncedAt: null,
      error: 'Cloud backend not configured or user not signed in.',
    };
  }

  try {
    // 1. Fetch all remote visits (active + deleted tombstones) via RLS
    const { data: remoteData, error: fetchError } = await supabase
      .from('visits')
      .select(VISIT_SELECT_COLUMNS)
      .eq('user_id', userId);

    if (options?.isStale?.()) {
      return { ok: false, stale: true, visits: localVisits, meta: localMeta, syncedAt: null };
    }

    if (fetchError) {
      return {
        ok: false,
        visits: localVisits,
        meta: localMeta,
        syncedAt: null,
        error: `Could not fetch cloud visits: ${fetchError.message}`,
      };
    }

    const remoteRows = (remoteData ?? []) as RemoteVisitRow[];

    // 2. Deterministic LWW + tombstone merge
    const { mergedVisits, mergedMeta, toPush } = mergeVisitsState({
      localVisits,
      localMeta,
      remoteRows,
    });

    if (options?.isStale?.()) {
      return { ok: false, stale: true, visits: localVisits, meta: localMeta, syncedAt: null };
    }

    let workingVisits = [...mergedVisits];
    const workingMeta: VisitsMetaMap = { ...mergedMeta };

    await setVisits(workingVisits, userId);
    await setVisitsMeta(userId, workingMeta);

    if (toPush.length === 0) {
      return {
        ok: true,
        visits: workingVisits,
        meta: workingMeta,
        syncedAt: new Date().toISOString(),
      };
    }

    // 3. Per-record idempotent upload & immediate verification checkpointing (restart-safe)
    let firstError: string | undefined;

    for (const entry of toPush) {
      if (options?.isStale?.()) {
        return { ok: false, stale: true, visits: workingVisits, meta: workingMeta, syncedAt: null };
      }

      const res = await upsertAndVerifyVisit(userId, entry, validPlaceIds);

      if (options?.isStale?.()) {
        return { ok: false, stale: true, visits: workingVisits, meta: workingMeta, syncedAt: null };
      }

      if (res.ok && res.row) {
        const confirmed = res.row;
        const isConfirmedActive = confirmed.deleted_at === null;
        const existingSnap = entry.snapshot;
        const syncedVisit = mapRemoteVisitToLocal(confirmed, existingSnap);

        workingMeta[entry.clientId] = {
          clientId: entry.clientId,
          remoteId: confirmed.id,
          active: isConfirmedActive,
          updatedAt: confirmed.updated_at,
          deletedAt: confirmed.deleted_at,
          syncStatus: 'synced',
          fromInitialMigration: false,
          snapshot: isConfirmedActive ? syncedVisit : undefined,
        };

        if (isConfirmedActive) {
          workingVisits = workingVisits.map((v) =>
            getVisitClientId(v) === entry.clientId ? syncedVisit : v
          );
          await setVisits(workingVisits, userId);
        }
        await setVisitsMeta(userId, workingMeta);
      } else {
        const errMsg = res.error || 'Visit upload failed';
        if (!firstError) firstError = errMsg;
        workingMeta[entry.clientId] = {
          ...workingMeta[entry.clientId],
          syncStatus: 'failed',
          lastError: errMsg,
        };
        await setVisitsMeta(userId, workingMeta);
      }
    }

    const anyFailed = Object.values(workingMeta).some((m) => m.syncStatus !== 'synced');
    return {
      ok: !anyFailed && !firstError,
      visits: workingVisits,
      meta: workingMeta,
      syncedAt: anyFailed || firstError ? null : new Date().toISOString(),
      error: firstError,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      visits: localVisits,
      meta: localMeta,
      syncedAt: null,
      error: `Network error during visit sync: ${msg}`,
    };
  }
}

/**
 * Synchronizes a single create, edit, or soft-delete visit operation to public.visits.
 */
export async function syncSingleVisit(params: {
  userId: string;
  visit: Visit;
  active: boolean;
  actionIso: string;
  validPlaceIds: Set<string>;
}): Promise<{
  ok: boolean;
  syncedVisit?: Visit;
  record: VisitMetaRecord;
  error?: string;
}> {
  const clientId = getVisitClientId(params.visit);
  const baseEntry: VisitMetaRecord = {
    clientId,
    remoteId: params.visit.remoteId ?? null,
    active: params.active,
    updatedAt: params.actionIso,
    deletedAt: params.active ? null : params.actionIso,
    syncStatus: 'pending',
    fromInitialMigration: false,
    snapshot: { ...params.visit, clientId },
  };

  if (!isSupabaseConfigured || !params.userId) {
    return {
      ok: false,
      record: { ...baseEntry, syncStatus: 'failed', lastError: 'Offline or guest mode' },
      error: 'Offline or guest mode',
    };
  }

  try {
    const res = await upsertAndVerifyVisit(params.userId, baseEntry, params.validPlaceIds);
    if (!res.ok || !res.row) {
      const errMsg = res.error || 'Could not confirm visit in Supabase.';
      return {
        ok: false,
        record: { ...baseEntry, syncStatus: 'failed', lastError: errMsg },
        error: errMsg,
      };
    }

    const confirmed = res.row;
    const isConfirmedActive = confirmed.deleted_at === null;
    const syncedVisit = mapRemoteVisitToLocal(confirmed, params.visit);

    return {
      ok: true,
      syncedVisit: isConfirmedActive ? syncedVisit : undefined,
      record: {
        clientId,
        remoteId: confirmed.id,
        active: isConfirmedActive,
        updatedAt: confirmed.updated_at,
        deletedAt: confirmed.deleted_at,
        syncStatus: 'synced',
        fromInitialMigration: false,
        snapshot: isConfirmedActive ? syncedVisit : undefined,
      },
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      record: { ...baseEntry, syncStatus: 'failed', lastError: msg },
      error: msg,
    };
  }
}
