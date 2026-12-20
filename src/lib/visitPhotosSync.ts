import { isSupabaseConfigured, supabase } from './supabase';
import {
  getVisitClientId,
  getVisitPhotosMeta,
  getVisits,
  getVisitsMeta,
  setVisitPhotosMeta,
  setVisits,
  type VisitPhotoDeletionTombstone,
  type VisitPhotosMetaMap,
  type VisitsMetaMap,
} from './storage';
import {
  buildVisitPhotoStoragePath,
  extractLegacyPhotosArray,
  generatePhotoUuid,
  getExtensionForMimeType,
  isExternalPhotoUrl,
  isValidUuid,
  normalizeMimeType,
  normalizeVisitPhotoItems,
  readVisitPhotoArrayBuffer,
} from './visitPhotos';
import type { Visit, VisitPhoto } from '../types';

export const VISIT_PHOTOS_BUCKET = 'visit-photos';
export const SIGNED_URL_TTL_SECONDS = 3600; // 1 hour temporary signed URL
const SIGNED_URL_REFRESH_BUFFER_MS = 120_000; // Refresh 2 minutes before expiry

export type RemoteVisitPhotoRow = {
  id: string;
  visit_id: string;
  user_id: string;
  client_id: string | null;
  storage_path: string;
  caption: string;
  deleted_at: string | null;
  created_at: string;
  updated_at: string;
};

export type PhotoSyncLifecycleState = 'guest' | 'idle' | 'syncing' | 'synced' | 'pending' | 'error';

export type VisitPhotosSyncSummary = {
  state: PhotoSyncLifecycleState;
  pendingCount: number;
  failedCount: number;
  lastSyncedAt: string | null;
  error: string | null;
};

const VISIT_PHOTO_SELECT_COLUMNS =
  'id, visit_id, user_id, client_id, storage_path, caption, deleted_at, created_at, updated_at';

type SignedUrlCacheEntry = {
  url: string;
  expiresAtMs: number;
  userId: string;
};

const signedUrlCache = new Map<string, SignedUrlCacheEntry>();

function getSignedCacheKey(userId: string, storagePath: string): string {
  return `${userId.trim()}:${storagePath.trim()}`;
}

export function clearSignedPhotoUrlCache(userId?: string | null): void {
  if (!userId) {
    signedUrlCache.clear();
    return;
  }
  const prefix = `${userId.trim()}:`;
  for (const key of signedUrlCache.keys()) {
    if (key.startsWith(prefix)) {
      signedUrlCache.delete(key);
    }
  }
}

export function getCachedSignedVisitPhotoUrl(userId: string, storagePath: string): string | null {
  if (!userId || !storagePath) return null;
  const entry = signedUrlCache.get(getSignedCacheKey(userId, storagePath));
  if (!entry || entry.userId !== userId) return null;
  if (Date.now() >= entry.expiresAtMs - SIGNED_URL_REFRESH_BUFFER_MS) {
    return null;
  }
  return entry.url;
}

export async function getSignedVisitPhotoUrl(params: {
  userId: string;
  storagePath: string;
  forceRefresh?: boolean;
}): Promise<{ ok: true; url: string } | { ok: false; error: string }> {
  const { userId, storagePath, forceRefresh = false } = params;
  if (!isSupabaseConfigured || !userId || !storagePath) {
    return { ok: false, error: 'Authentication required to view private visit photos.' };
  }

  // Enforce strict user-folder ownership before signing
  if (!storagePath.startsWith(`${userId.trim()}/`)) {
    return { ok: false, error: 'Photo storage path does not belong to the active user.' };
  }

  if (!forceRefresh) {
    const cached = getCachedSignedVisitPhotoUrl(userId, storagePath);
    if (cached) {
      return { ok: true, url: cached };
    }
  }

  try {
    const { data, error } = await supabase.storage
      .from(VISIT_PHOTOS_BUCKET)
      .createSignedUrl(storagePath, SIGNED_URL_TTL_SECONDS);

    if (error || !data?.signedUrl) {
      return {
        ok: false,
        error: error?.message || 'Unable to generate temporary signed URL.',
      };
    }

    signedUrlCache.set(getSignedCacheKey(userId, storagePath), {
      url: data.signedUrl,
      expiresAtMs: Date.now() + SIGNED_URL_TTL_SECONDS * 1000,
      userId,
    });

    return { ok: true, url: data.signedUrl };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Network error loading private photo.',
    };
  }
}

export async function prefetchSignedVisitPhotoUrls(params: {
  userId: string;
  storagePaths: string[];
}): Promise<void> {
  const { userId, storagePaths } = params;
  if (!isSupabaseConfigured || !userId || storagePaths.length === 0) return;

  const missing = [...new Set(storagePaths)].filter(
    (p) => p.startsWith(`${userId.trim()}/`) && !getCachedSignedVisitPhotoUrl(userId, p)
  );
  if (missing.length === 0) return;

  for (let i = 0; i < missing.length; i += 25) {
    const batch = missing.slice(i, i + 25);
    try {
      const { data, error } = await supabase.storage
        .from(VISIT_PHOTOS_BUCKET)
        .createSignedUrls(batch, SIGNED_URL_TTL_SECONDS);
      if (error || !Array.isArray(data)) continue;

      const expiresAtMs = Date.now() + SIGNED_URL_TTL_SECONDS * 1000;
      for (const item of data) {
        if (item.path && item.signedUrl && !item.error) {
          signedUrlCache.set(getSignedCacheKey(userId, item.path), {
            url: item.signedUrl,
            expiresAtMs,
            userId,
          });
        }
      }
    } catch {
      // Best-effort prefetch; individual components fall back to getSignedVisitPhotoUrl
    }
  }
}

function parseTimestampMs(iso?: string | null): number {
  if (!iso) return 0;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? 0 : ms;
}

function isStorageAlreadyExistsError(err: { message?: string; statusCode?: string | number } | null): boolean {
  if (!err) return false;
  const msg = (err.message ?? '').toLowerCase();
  const code = String(err.statusCode ?? '');
  return (
    code === '409' ||
    msg.includes('already exists') ||
    msg.includes('duplicate') ||
    msg.includes('resource already exists')
  );
}

async function resolveRemoteVisitUuid(
  userId: string,
  visit: Visit,
  visitsMeta: VisitsMetaMap
): Promise<string | null> {
  const clientId = getVisitClientId(visit);
  const candidate = visit.remoteId ?? visitsMeta[clientId]?.remoteId ?? null;
  if (isValidUuid(candidate)) {
    return candidate!.trim();
  }

  // Fallback lookup in case visit was synced earlier and local remoteId wasn't attached yet
  const { data } = await supabase
    .from('visits')
    .select('id, deleted_at')
    .eq('user_id', userId)
    .eq('client_id', clientId)
    .maybeSingle();

  if (data && data.deleted_at === null && isValidUuid(data.id)) {
    return data.id;
  }

  return null;
}

async function findExistingRemotePhotoRow(params: {
  userId: string;
  remoteVisitId: string;
  photoUuid: string;
  clientId: string;
}): Promise<RemoteVisitPhotoRow | null> {
  const { userId, remoteVisitId, photoUuid, clientId } = params;

  if (isValidUuid(photoUuid)) {
    const { data: byId } = await supabase
      .from('visit_photos')
      .select(VISIT_PHOTO_SELECT_COLUMNS)
      .eq('user_id', userId)
      .eq('id', photoUuid)
      .maybeSingle();
    if (byId) return byId as RemoteVisitPhotoRow;
  }

  const { data: byClient } = await supabase
    .from('visit_photos')
    .select(VISIT_PHOTO_SELECT_COLUMNS)
    .eq('user_id', userId)
    .eq('visit_id', remoteVisitId)
    .eq('client_id', clientId)
    .maybeSingle();

  return (byClient as RemoteVisitPhotoRow | null) ?? null;
}

export async function uploadAndVerifySingleVisitPhoto(params: {
  userId: string;
  visit: Visit;
  photo: VisitPhoto;
  visitsMeta: VisitsMetaMap;
}): Promise<{
  ok: boolean;
  photo: VisitPhoto;
  error?: string;
}> {
  const { userId, visit, photo, visitsMeta } = params;
  const visitClientId = getVisitClientId(visit);

  // Never upload catalogue or external URLs to private bucket
  if (photo.kind === 'external' || isExternalPhotoUrl(photo.externalUrl ?? photo.localUri)) {
    return {
      ok: true,
      photo: {
        ...photo,
        kind: 'external',
        syncStatus: 'local_only',
        lastError: null,
      },
    };
  }

  if (!isSupabaseConfigured || !userId) {
    return {
      ok: false,
      photo: { ...photo, syncStatus: 'failed', lastError: 'Offline or guest mode.' },
      error: 'Offline or guest mode.',
    };
  }

  // 1. Confirm parent visit is synchronized and retrieve actual remote public.visits.id UUID
  const remoteVisitId = await resolveRemoteVisitUuid(userId, visit, visitsMeta);
  if (!remoteVisitId) {
    const msg = 'Waiting for parent visit to sync before uploading photo.';
    return {
      ok: false,
      photo: { ...photo, syncStatus: 'pending', lastError: msg },
      error: msg,
    };
  }

  const photoUuid = isValidUuid(photo.id)
    ? photo.id.trim().toLowerCase()
    : isValidUuid(photo.clientId)
      ? photo.clientId.trim().toLowerCase()
      : generatePhotoUuid();

  try {
    // 2. Duplicate upload prevention: check if remote metadata row already exists
    const existingRow = await findExistingRemotePhotoRow({
      userId,
      remoteVisitId,
      photoUuid,
      clientId: photo.clientId,
    });

    if (existingRow) {
      if (existingRow.deleted_at !== null) {
        return {
          ok: true,
          photo: {
            ...photo,
            remoteId: existingRow.id,
            storagePath: existingRow.storage_path,
            deletedAt: existingRow.deleted_at,
            syncStatus: 'synced',
            lastError: null,
            updatedAt: existingRow.updated_at,
          },
        };
      }

      return {
        ok: true,
        photo: {
          ...photo,
          id: photo.id,
          clientId: photo.clientId,
          remoteId: existingRow.id,
          visitClientId,
          storagePath: existingRow.storage_path,
          syncStatus: 'synced',
          lastError: null,
          updatedAt: existingRow.updated_at,
        },
      };
    }

    // 3. Validate local file and read ArrayBuffer
    if (!photo.localUri) {
      const msg = 'Local photo path is unavailable on this device.';
      return {
        ok: false,
        photo: { ...photo, syncStatus: 'failed', lastError: msg },
        error: msg,
      };
    }

    const bytesResult = await readVisitPhotoArrayBuffer(photo.localUri);
    if (!bytesResult.ok) {
      return {
        ok: false,
        photo: { ...photo, syncStatus: 'failed', lastError: bytesResult.error },
        error: bytesResult.error,
      };
    }

    const mimeType = normalizeMimeType(photo.mimeType, photo.localUri) ?? 'image/jpeg';
    const ext = getExtensionForMimeType(mimeType);
    const deterministicPath =
      photo.storagePath && photo.storagePath.startsWith(`${userId.trim()}/`)
        ? photo.storagePath
        : buildVisitPhotoStoragePath(userId, visitClientId, photoUuid, ext);

    // 4. Upload to private bucket using authenticated user's folder path
    let uploadedNewObject = false;
    const { error: uploadError } = await supabase.storage
      .from(VISIT_PHOTOS_BUCKET)
      .upload(deterministicPath, bytesResult.buffer, {
        contentType: mimeType,
        upsert: false,
      });

    if (uploadError) {
      if (!isStorageAlreadyExistsError(uploadError as { message?: string; statusCode?: string | number })) {
        return {
          ok: false,
          photo: {
            ...photo,
            syncStatus: 'failed',
            lastError: uploadError.message || 'Photo upload to private storage failed.',
          },
          error: uploadError.message || 'Photo upload to private storage failed.',
        };
      }
      // Deterministic path already exists in storage for this photoUuid — proceed to metadata insert without deleting pre-existing file
    } else {
      uploadedNewObject = true;
    }

    // 5. Insert metadata into public.visit_photos referencing remote visits.id UUID
    const { data: insertedRow, error: insertError } = await supabase
      .from('visit_photos')
      .insert({
        id: photoUuid,
        visit_id: remoteVisitId,
        user_id: userId,
        client_id: photo.clientId,
        storage_path: deterministicPath,
        caption: photo.caption ?? '',
        deleted_at: null,
      })
      .select(VISIT_PHOTO_SELECT_COLUMNS)
      .single();

    if (insertError || !insertedRow) {
      // Check for duplicate race/retry where row actually exists
      const duplicateRow = await findExistingRemotePhotoRow({
        userId,
        remoteVisitId,
        photoUuid,
        clientId: photo.clientId,
      });

      if (duplicateRow && duplicateRow.user_id === userId && duplicateRow.visit_id === remoteVisitId) {
        return {
          ok: true,
          photo: {
            ...photo,
            remoteId: duplicateRow.id,
            storagePath: duplicateRow.storage_path,
            deletedAt: duplicateRow.deleted_at,
            syncStatus: 'synced',
            lastError: null,
            updatedAt: duplicateRow.updated_at,
          },
        };
      }

      // Clean up orphaned object ONLY if uploaded in this attempt and inside user's folder
      if (uploadedNewObject && deterministicPath.startsWith(`${userId.trim()}/`)) {
        try {
          await supabase.storage.from(VISIT_PHOTOS_BUCKET).remove([deterministicPath]);
        } catch {
          // Non-fatal cleanup best effort
        }
      }

      const msg = insertError?.message || 'Could not save photo metadata record.';
      return {
        ok: false,
        photo: {
          ...photo,
          storagePath: uploadedNewObject ? null : photo.storagePath ?? null,
          syncStatus: 'failed',
          lastError: msg,
        },
        error: msg,
      };
    }

    // 6. Verify ownership, visit linkage & active status before marking synced
    const row = insertedRow as RemoteVisitPhotoRow;
    if (
      row.user_id !== userId ||
      row.visit_id !== remoteVisitId ||
      row.storage_path !== deterministicPath ||
      row.deleted_at !== null
    ) {
      const msg = 'Uploaded photo verification mismatch.';
      return {
        ok: false,
        photo: { ...photo, syncStatus: 'failed', lastError: msg },
        error: msg,
      };
    }

    return {
      ok: true,
      photo: {
        ...photo,
        id: photo.id,
        clientId: photo.clientId,
        remoteId: row.id,
        visitClientId,
        storagePath: row.storage_path,
        fileSize: bytesResult.byteLength,
        syncStatus: 'synced',
        lastError: null,
        deletedAt: null,
        updatedAt: row.updated_at,
      },
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      photo: { ...photo, syncStatus: 'failed', lastError: msg },
      error: msg,
    };
  }
}

async function processPhotoDeletionTombstone(
  userId: string,
  tombstone: VisitPhotoDeletionTombstone
): Promise<VisitPhotoDeletionTombstone> {
  if (!isSupabaseConfigured || !userId) {
    return { ...tombstone, syncStatus: 'failed', lastError: 'Offline or guest mode.' };
  }

  try {
    let remoteRow: RemoteVisitPhotoRow | null = null;

    if (tombstone.remoteId && isValidUuid(tombstone.remoteId)) {
      const { data, error } = await supabase
        .from('visit_photos')
        .update({ deleted_at: tombstone.deletedAt })
        .eq('id', tombstone.remoteId)
        .eq('user_id', userId)
        .select(VISIT_PHOTO_SELECT_COLUMNS)
        .maybeSingle();

      if (error) {
        return { ...tombstone, syncStatus: 'failed', lastError: error.message };
      }
      remoteRow = (data as RemoteVisitPhotoRow | null) ?? null;
    } else if (tombstone.remoteVisitId && isValidUuid(tombstone.remoteVisitId)) {
      const { data, error } = await supabase
        .from('visit_photos')
        .update({ deleted_at: tombstone.deletedAt })
        .eq('user_id', userId)
        .eq('visit_id', tombstone.remoteVisitId)
        .eq('client_id', tombstone.clientId)
        .select(VISIT_PHOTO_SELECT_COLUMNS)
        .maybeSingle();

      if (error) {
        return { ...tombstone, syncStatus: 'failed', lastError: error.message };
      }
      remoteRow = (data as RemoteVisitPhotoRow | null) ?? null;
    }

    const storagePathToRemove = remoteRow?.storage_path ?? tombstone.storagePath;
    if (storagePathToRemove && storagePathToRemove.startsWith(`${userId.trim()}/`)) {
      const { error: removeErr } = await supabase.storage
        .from(VISIT_PHOTOS_BUCKET)
        .remove([storagePathToRemove]);

      if (removeErr && !String(removeErr.message || '').toLowerCase().includes('not found')) {
        return {
          ...tombstone,
          remoteId: remoteRow?.id ?? tombstone.remoteId,
          storagePath: storagePathToRemove,
          syncStatus: 'failed',
          lastError: removeErr.message,
        };
      }
      signedUrlCache.delete(getSignedCacheKey(userId, storagePathToRemove));
    }

    return {
      ...tombstone,
      remoteId: remoteRow?.id ?? tombstone.remoteId,
      storagePath: storagePathToRemove ?? tombstone.storagePath,
      syncStatus: 'synced',
      lastError: undefined,
    };
  } catch (err) {
    return {
      ...tombstone,
      syncStatus: 'failed',
      lastError: err instanceof Error ? err.message : String(err),
    };
  }
}

export function mapRemotePhotoToLocal(row: RemoteVisitPhotoRow, visitClientId: string): VisitPhoto {
  const clientId = (row.client_id && row.client_id.trim()) || row.id;
  return {
    id: clientId,
    clientId,
    remoteId: row.id,
    visitClientId,
    kind: 'remote',
    localUri: null,
    externalUrl: null,
    storagePath: row.storage_path,
    mimeType: normalizeMimeType(null, row.storage_path) ?? 'image/jpeg',
    fileSize: null,
    width: null,
    height: null,
    caption: row.caption ?? '',
    syncStatus: 'synced',
    lastError: null,
    deletedAt: row.deleted_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * Pure merge helper reconciling local visit photo items, deletion tombstones, and remote public.visit_photos rows.
 */
export function mergeVisitPhotosIntoVisits(params: {
  visits: Visit[];
  remoteRows: RemoteVisitPhotoRow[];
  deletionTombstones: VisitPhotosMetaMap;
}): {
  visits: Visit[];
  tombstones: VisitPhotosMetaMap;
} {
  const nextTombstones: VisitPhotosMetaMap = { ...params.deletionTombstones };
  const rowsByVisitId = new Map<string, RemoteVisitPhotoRow[]>();

  for (const row of params.remoteRows) {
    const arr = rowsByVisitId.get(row.visit_id) ?? [];
    arr.push(row);
    rowsByVisitId.set(row.visit_id, arr);
  }

  const nextVisits = params.visits.map((visit) => {
    const visitClientId = getVisitClientId(visit);
    const localItems = normalizeVisitPhotoItems(visit);
    const remoteRowsForVisit = visit.remoteId ? rowsByVisitId.get(visit.remoteId) ?? [] : [];

    const remoteByKey = new Map<string, RemoteVisitPhotoRow>();
    for (const r of remoteRowsForVisit) {
      const key = (r.client_id && r.client_id.trim()) || r.id;
      remoteByKey.set(key, r);
      remoteByKey.set(r.id, r);
    }

    const mergedItems: VisitPhoto[] = [];
    const seenKeys = new Set<string>();

    for (const local of localItems) {
      if (local.deletedAt) continue;

      if (local.kind === 'external') {
        mergedItems.push(local);
        seenKeys.add(local.clientId);
        continue;
      }

      const tombstone = nextTombstones[local.clientId];
      if (tombstone && parseTimestampMs(tombstone.deletedAt) >= parseTimestampMs(local.updatedAt)) {
        continue;
      }

      const remoteMatch =
        remoteByKey.get(local.clientId) ??
        (local.remoteId ? remoteByKey.get(local.remoteId) : undefined);

      if (remoteMatch) {
        seenKeys.add(local.clientId);
        seenKeys.add(remoteMatch.id);
        if (remoteMatch.client_id) seenKeys.add(remoteMatch.client_id);

        if (remoteMatch.deleted_at !== null) {
          // Remote deletion tombstone removes item from active UI
          continue;
        }

        mergedItems.push({
          ...local,
          visitClientId,
          remoteId: remoteMatch.id,
          storagePath: remoteMatch.storage_path,
          caption: remoteMatch.caption || local.caption || '',
          syncStatus: 'synced',
          lastError: null,
          deletedAt: null,
          updatedAt: remoteMatch.updated_at,
        });
      } else {
        seenKeys.add(local.clientId);
        mergedItems.push({
          ...local,
          visitClientId,
        });
      }
    }

    // Pull remote-only photos (uploaded from another device)
    for (const remoteRow of remoteRowsForVisit) {
      const key = (remoteRow.client_id && remoteRow.client_id.trim()) || remoteRow.id;
      if (seenKeys.has(key) || seenKeys.has(remoteRow.id)) continue;
      if (remoteRow.deleted_at !== null) continue;

      const tombstone = nextTombstones[key] ?? nextTombstones[remoteRow.id];
      if (tombstone && parseTimestampMs(tombstone.deletedAt) >= parseTimestampMs(remoteRow.updated_at)) {
        continue;
      }

      seenKeys.add(key);
      seenKeys.add(remoteRow.id);
      mergedItems.push(mapRemotePhotoToLocal(remoteRow, visitClientId));
    }

    const activeLegacyUrls = extractLegacyPhotosArray(mergedItems);

    return {
      ...visit,
      photoItems: mergedItems.length > 0 ? mergedItems : undefined,
      photos: activeLegacyUrls.length > 0 ? activeLegacyUrls : undefined,
    };
  });

  return {
    visits: nextVisits,
    tombstones: nextTombstones,
  };
}

/**
 * Full restart-safe photo sync for an authenticated user:
 * 1. Syncs deletion tombstones first
 * 2. Pulls remote visit_photos metadata and merges with local visits
 * 3. Uploads pending/failed local device photos per item and checkpoints immediately
 * 4. Prefetches temporary signed URLs for remote photos
 */
export async function syncVisitPhotosForUser(
  userId: string,
  options?: { isStale?: () => boolean }
): Promise<{
  ok: boolean;
  stale?: boolean;
  visits: Visit[];
  tombstones: VisitPhotosMetaMap;
  syncedAt: string | null;
  error?: string;
}> {
  let workingVisits = await getVisits(userId);
  const visitsMeta = await getVisitsMeta(userId);
  let workingTombstones = await getVisitPhotosMeta(userId);

  if (!isSupabaseConfigured || !userId) {
    return {
      ok: false,
      visits: workingVisits,
      tombstones: workingTombstones,
      syncedAt: null,
      error: 'Cloud backend not configured or user not signed in.',
    };
  }

  try {
    let firstError: string | undefined;

    // 1. Sync pending/failed deletion tombstones first
    for (const [key, tombstone] of Object.entries(workingTombstones)) {
      if (tombstone.syncStatus === 'synced') continue;
      if (options?.isStale?.()) {
        return {
          ok: false,
          stale: true,
          visits: workingVisits,
          tombstones: workingTombstones,
          syncedAt: null,
        };
      }

      const updatedTombstone = await processPhotoDeletionTombstone(userId, tombstone);
      workingTombstones[key] = updatedTombstone;
      await setVisitPhotosMeta(userId, workingTombstones);

      if (updatedTombstone.syncStatus === 'failed' && !firstError) {
        firstError = updatedTombstone.lastError || 'Failed to delete cloud photo.';
      }
    }

    // 2. Fetch remote public.visit_photos for this user
    const { data: remoteData, error: fetchError } = await supabase
      .from('visit_photos')
      .select(VISIT_PHOTO_SELECT_COLUMNS)
      .eq('user_id', userId);

    if (options?.isStale?.()) {
      return {
        ok: false,
        stale: true,
        visits: workingVisits,
        tombstones: workingTombstones,
        syncedAt: null,
      };
    }

    if (fetchError) {
      return {
        ok: false,
        visits: workingVisits,
        tombstones: workingTombstones,
        syncedAt: null,
        error: `Could not fetch cloud visit photos: ${fetchError.message}`,
      };
    }

    const remoteRows = (remoteData ?? []) as RemoteVisitPhotoRow[];

    const merged = mergeVisitPhotosIntoVisits({
      visits: workingVisits,
      remoteRows,
      deletionTombstones: workingTombstones,
    });

    workingVisits = merged.visits;
    workingTombstones = merged.tombstones;
    await setVisits(workingVisits, userId);

    // 3. Upload pending/failed local device photos per item with immediate checkpointing
    for (let vIdx = 0; vIdx < workingVisits.length; vIdx += 1) {
      const visit = workingVisits[vIdx];
      const items = visit.photoItems;
      if (!items || items.length === 0) continue;

      let visitChanged = false;
      const updatedItems: VisitPhoto[] = [...items];

      for (let pIdx = 0; pIdx < updatedItems.length; pIdx += 1) {
        const photo = updatedItems[pIdx];
        if (photo.kind !== 'local' || photo.syncStatus === 'synced') continue;

        if (options?.isStale?.()) {
          return {
            ok: false,
            stale: true,
            visits: workingVisits,
            tombstones: workingTombstones,
            syncedAt: null,
          };
        }

        const uploadRes = await uploadAndVerifySingleVisitPhoto({
          userId,
          visit,
          photo,
          visitsMeta,
        });

        if (options?.isStale?.()) {
          return {
            ok: false,
            stale: true,
            visits: workingVisits,
            tombstones: workingTombstones,
            syncedAt: null,
          };
        }

        updatedItems[pIdx] = uploadRes.photo;
        visitChanged = true;

        if (!uploadRes.ok && uploadRes.error && !firstError) {
          firstError = uploadRes.error;
        }

        // Checkpoint after each photo so app kill/restart resumes cleanly without duplicate uploads
        const activeItems = updatedItems.filter((item) => !item.deletedAt);
        workingVisits[vIdx] = {
          ...workingVisits[vIdx],
          photoItems: activeItems.length > 0 ? activeItems : undefined,
          photos: extractLegacyPhotosArray(activeItems),
        };
        await setVisits(workingVisits, userId);
      }

      if (visitChanged) {
        const activeItems = updatedItems.filter((item) => !item.deletedAt);
        if (activeItems.length === 0) {
          workingVisits[vIdx] = {
            ...workingVisits[vIdx],
            photoItems: undefined,
            photos: undefined,
          };
        }
      }
    }

    // 4. Prefetch temporary signed URLs for any remote photos missing localUri
    const remoteStoragePaths: string[] = [];
    for (const visit of workingVisits) {
      for (const item of visit.photoItems ?? []) {
        if (!item.localUri && item.storagePath) {
          remoteStoragePaths.push(item.storagePath);
        }
      }
    }
    if (remoteStoragePaths.length > 0) {
      void prefetchSignedVisitPhotoUrls({ userId, storagePaths: remoteStoragePaths });
    }

    const anyPendingOrFailed =
      workingVisits.some((v) =>
        (v.photoItems ?? []).some((p) => p.kind === 'local' && p.syncStatus !== 'synced')
      ) || Object.values(workingTombstones).some((t) => t.syncStatus !== 'synced');

    return {
      ok: !anyPendingOrFailed && !firstError,
      visits: workingVisits,
      tombstones: workingTombstones,
      syncedAt: anyPendingOrFailed || firstError ? null : new Date().toISOString(),
      error: firstError,
    };
  } catch (err) {
    return {
      ok: false,
      visits: workingVisits,
      tombstones: workingTombstones,
      syncedAt: null,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export function computeVisitPhotosSyncSummary(
  userId: string | null,
  visits: Visit[],
  tombstones: VisitPhotosMetaMap,
  isSyncing: boolean,
  lastSyncedAt: string | null,
  lastError: string | null
): VisitPhotosSyncSummary {
  if (!userId || !isSupabaseConfigured) {
    return {
      state: 'guest',
      pendingCount: 0,
      failedCount: 0,
      lastSyncedAt: null,
      error: null,
    };
  }

  let pendingCount = 0;
  let failedCount = 0;
  let firstItemError: string | null = null;

  for (const visit of visits) {
    for (const p of visit.photoItems ?? []) {
      if (p.kind !== 'local' || p.deletedAt) continue;
      if (p.syncStatus === 'failed') {
        failedCount += 1;
        pendingCount += 1;
        if (!firstItemError && p.lastError) firstItemError = p.lastError;
      } else if (p.syncStatus !== 'synced') {
        pendingCount += 1;
      }
    }
  }

  for (const t of Object.values(tombstones)) {
    if (t.syncStatus === 'failed') {
      failedCount += 1;
      pendingCount += 1;
      if (!firstItemError && t.lastError) firstItemError = t.lastError;
    } else if (t.syncStatus !== 'synced') {
      pendingCount += 1;
    }
  }

  if (isSyncing) {
    return {
      state: 'syncing',
      pendingCount,
      failedCount,
      lastSyncedAt,
      error: lastError,
    };
  }

  if (lastError || failedCount > 0) {
    return {
      state: 'error',
      pendingCount,
      failedCount,
      lastSyncedAt,
      error: lastError || firstItemError || 'Some visit photos failed to upload.',
    };
  }

  if (pendingCount > 0) {
    return {
      state: 'pending',
      pendingCount,
      failedCount: 0,
      lastSyncedAt,
      error: null,
    };
  }

  return {
    state: lastSyncedAt ? 'synced' : 'idle',
    pendingCount: 0,
    failedCount: 0,
    lastSyncedAt,
    error: null,
  };
}
