import { Platform } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import type { Visit, VisitPhoto } from '../types';
import { extractLegacyPhotosArray, normalizeVisitPhotoItems } from './visitPhotos';

// SSR safety helper for web static rendering
const isServerSide = Platform.OS === 'web' && typeof window === 'undefined';

async function safeGetItem(key: string): Promise<string | null> {
  if (isServerSide) return null;
  return AsyncStorage.getItem(key);
}

async function safeSetItem(key: string, value: string): Promise<void> {
  if (isServerSide) return;
  await AsyncStorage.setItem(key, value);
}

// Legacy keys preserved from Milestones 1-3
const LEGACY_SAVED_KEY = 'foodtrail:saved-place-ids:v1';
const LEGACY_VISITS_KEY = 'foodtrail:visits:v1';

// Partitioned keys for guest mode and authenticated users
const GUEST_SAVED_KEY = 'foodtrail:guest:saved-place-ids:v1';
const GUEST_VISITS_KEY = 'foodtrail:guest:visits:v1';

export type SavedPlaceSyncStatus = 'pending' | 'synced' | 'failed';

export type SavedPlaceMetaRecord = {
  placeId: string;
  active: boolean;
  updatedAt: string;
  deletedAt: string | null;
  syncStatus: SavedPlaceSyncStatus;
  fromInitialMigration?: boolean;
  lastError?: string;
};

export type SavedPlacesMetaMap = Record<string, SavedPlaceMetaRecord>;

export type VisitSyncStatus = 'pending' | 'synced' | 'failed';

export type VisitMetaRecord = {
  clientId: string;
  remoteId: string | null;
  active: boolean;
  updatedAt: string;
  deletedAt: string | null;
  syncStatus: VisitSyncStatus;
  fromInitialMigration?: boolean;
  snapshot?: Visit;
  lastError?: string;
};

export type VisitsMetaMap = Record<string, VisitMetaRecord>;

export type VisitPhotoDeletionTombstone = {
  clientId: string;
  remoteId: string | null;
  visitClientId: string;
  remoteVisitId: string | null;
  storagePath: string | null;
  deletedAt: string;
  syncStatus: 'pending' | 'synced' | 'failed';
  lastError?: string;
};

export type VisitPhotosMetaMap = Record<string, VisitPhotoDeletionTombstone>;

export function getSavedPlacesKey(userId?: string | null): string {
  if (userId && typeof userId === 'string' && userId.trim()) {
    return `foodtrail:user:${userId.trim()}:saved-place-ids:v1`;
  }
  return GUEST_SAVED_KEY;
}

export function getSavedPlacesMetaKey(userId: string): string {
  return `foodtrail:user:${userId.trim()}:saved-places-meta:v1`;
}

export function getVisitsKey(userId?: string | null): string {
  if (userId && typeof userId === 'string' && userId.trim()) {
    return `foodtrail:user:${userId.trim()}:visits:v1`;
  }
  return GUEST_VISITS_KEY;
}

export function getVisitsMetaKey(userId: string): string {
  return `foodtrail:user:${userId.trim()}:visits-meta:v1`;
}

export function getVisitPhotosMetaKey(userId: string): string {
  return `foodtrail:user:${userId.trim()}:visit-photos-meta:v1`;
}

export function getVisitClientId(visit: Pick<Visit, 'id' | 'clientId'>): string {
  return (visit.clientId && visit.clientId.trim()) || visit.id;
}

export async function getSavedPlaceIds(userId?: string | null): Promise<string[]> {
  try {
    const key = getSavedPlacesKey(userId);
    let raw = await safeGetItem(key);

    // If guest key has not been written yet, safely migrate from legacy key
    if (!raw && !userId) {
      raw = await safeGetItem(LEGACY_SAVED_KEY);
      if (raw) {
        await safeSetItem(GUEST_SAVED_KEY, raw);
      }
    }

    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string') : [];
  } catch {
    return [];
  }
}

export async function setSavedPlaceIds(ids: string[], userId?: string | null): Promise<void> {
  const key = getSavedPlacesKey(userId);
  const json = JSON.stringify([...new Set(ids)]);
  await safeSetItem(key, json);

  // Maintain legacy key in sync for guest mode backward compatibility
  if (!userId) {
    await safeSetItem(LEGACY_SAVED_KEY, json);
  }
}

function isValidSavedPlaceMeta(item: unknown): item is SavedPlaceMetaRecord {
  if (!item || typeof item !== 'object') return false;
  const r = item as Record<string, unknown>;
  return (
    typeof r.placeId === 'string' &&
    typeof r.active === 'boolean' &&
    typeof r.updatedAt === 'string' &&
    (r.deletedAt === null || typeof r.deletedAt === 'string') &&
    (r.syncStatus === 'pending' || r.syncStatus === 'synced' || r.syncStatus === 'failed')
  );
}

export async function getSavedPlacesMeta(userId: string): Promise<SavedPlacesMetaMap> {
  if (!userId || !userId.trim()) return {};
  try {
    const raw = await safeGetItem(getSavedPlacesMetaKey(userId));
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};

    const clean: SavedPlacesMetaMap = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (isValidSavedPlaceMeta(v)) {
        clean[k] = v;
      }
    }
    return clean;
  } catch {
    return {};
  }
}

export async function setSavedPlacesMeta(userId: string, meta: SavedPlacesMetaMap): Promise<void> {
  if (!userId || !userId.trim()) return;
  await safeSetItem(getSavedPlacesMetaKey(userId), JSON.stringify(meta));
}

function isValidVisit(item: unknown): item is Visit {
  if (!item || typeof item !== 'object') return false;
  const v = item as Record<string, unknown>;
  return (
    typeof v.id === 'string' &&
    typeof v.placeName === 'string' &&
    typeof v.visitDate === 'string'
  );
}

function normalizeVisit(v: Visit): Visit {
  const clientId = getVisitClientId(v);
  const updatedAt = v.updatedAt ?? v.createdAt ?? new Date().toISOString();
  const hasPhotoData =
    (Array.isArray(v.photos) && v.photos.length > 0) ||
    (Array.isArray(v.photoItems) && v.photoItems.length > 0);

  if (!hasPhotoData) {
    return {
      ...v,
      clientId,
      updatedAt,
    };
  }

  const normalizedItems = normalizeVisitPhotoItems({
    id: v.id,
    clientId,
    photos: v.photos,
    photoItems: v.photoItems,
    createdAt: v.createdAt,
    updatedAt,
  });
  const activeItems = normalizedItems.filter((item) => !item.deletedAt);
  const legacyPhotos = extractLegacyPhotosArray(activeItems);

  return {
    ...v,
    clientId,
    updatedAt,
    photoItems: activeItems.length > 0 ? activeItems : undefined,
    photos: legacyPhotos.length > 0 ? legacyPhotos : undefined,
  };
}

export async function getVisits(userId?: string | null): Promise<Visit[]> {
  try {
    const key = getVisitsKey(userId);
    let raw = await safeGetItem(key);

    // If guest key has not been written yet, safely migrate from legacy key
    if (!raw && !userId) {
      raw = await safeGetItem(LEGACY_VISITS_KEY);
      if (raw) {
        await safeSetItem(GUEST_VISITS_KEY, raw);
      }
    }

    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter(isValidVisit).map(normalizeVisit) : [];
  } catch {
    return [];
  }
}

export async function setVisits(visits: Visit[], userId?: string | null): Promise<void> {
  const key = getVisitsKey(userId);
  const json = JSON.stringify(visits.map(normalizeVisit));
  await safeSetItem(key, json);

  // Maintain legacy key in sync for guest mode backward compatibility
  if (!userId) {
    await safeSetItem(LEGACY_VISITS_KEY, json);
  }
}

function isValidVisitMeta(item: unknown): item is VisitMetaRecord {
  if (!item || typeof item !== 'object') return false;
  const r = item as Record<string, unknown>;
  return (
    typeof r.clientId === 'string' &&
    (r.remoteId === null || typeof r.remoteId === 'string') &&
    typeof r.active === 'boolean' &&
    typeof r.updatedAt === 'string' &&
    (r.deletedAt === null || typeof r.deletedAt === 'string') &&
    (r.syncStatus === 'pending' || r.syncStatus === 'synced' || r.syncStatus === 'failed')
  );
}

export async function getVisitsMeta(userId: string): Promise<VisitsMetaMap> {
  if (!userId || !userId.trim()) return {};
  try {
    const raw = await safeGetItem(getVisitsMetaKey(userId));
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};

    const clean: VisitsMetaMap = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (isValidVisitMeta(v)) {
        clean[k] = v;
      }
    }
    return clean;
  } catch {
    return {};
  }
}

export async function setVisitsMeta(userId: string, meta: VisitsMetaMap): Promise<void> {
  if (!userId || !userId.trim()) return;
  await safeSetItem(getVisitsMetaKey(userId), JSON.stringify(meta));
}

function isValidVisitPhotoTombstone(item: unknown): item is VisitPhotoDeletionTombstone {
  if (!item || typeof item !== 'object') return false;
  const r = item as Record<string, unknown>;
  return (
    typeof r.clientId === 'string' &&
    (r.remoteId === null || typeof r.remoteId === 'string') &&
    typeof r.visitClientId === 'string' &&
    (r.remoteVisitId === null || typeof r.remoteVisitId === 'string') &&
    (r.storagePath === null || typeof r.storagePath === 'string') &&
    typeof r.deletedAt === 'string' &&
    (r.syncStatus === 'pending' || r.syncStatus === 'synced' || r.syncStatus === 'failed')
  );
}

export async function getVisitPhotosMeta(userId: string): Promise<VisitPhotosMetaMap> {
  if (!userId || !userId.trim()) return {};
  try {
    const raw = await safeGetItem(getVisitPhotosMetaKey(userId));
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};

    const clean: VisitPhotosMetaMap = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (isValidVisitPhotoTombstone(v)) {
        clean[k] = v;
      }
    }
    return clean;
  } catch {
    return {};
  }
}

export async function setVisitPhotosMeta(userId: string, meta: VisitPhotosMetaMap): Promise<void> {
  if (!userId || !userId.trim()) return;
  await safeSetItem(getVisitPhotosMetaKey(userId), JSON.stringify(meta));
}

function prepareGuestVisitForUserPartition(v: Visit): Visit {
  const normalized = normalizeVisit(v);
  if (!normalized.photoItems || normalized.photoItems.length === 0) {
    return { ...normalized, remoteId: null };
  }

  const sanitizedPhotos: VisitPhoto[] = normalized.photoItems.map((p) =>
    p.kind === 'external'
      ? { ...p, remoteId: null, storagePath: null, syncStatus: 'local_only' }
      : {
          ...p,
          kind: 'local',
          remoteId: null,
          storagePath: null,
          syncStatus: 'pending',
          lastError: null,
        }
  );

  return {
    ...normalized,
    remoteId: null,
    photoItems: sanitizedPhotos,
  };
}

/**
 * Initializes a new user partition upon first login on this device.
 * Copies existing guest bookmarks and visits into the new user partition
 * so local records are preserved, while keeping the guest archive intact.
 */
export async function initializeUserPartition(userId: string): Promise<void> {
  if (!userId || typeof userId !== 'string' || isServerSide) return;
  const targetSavedKey = getSavedPlacesKey(userId);
  const targetSavedMetaKey = getSavedPlacesMetaKey(userId);
  const targetVisitsKey = getVisitsKey(userId);
  const targetVisitsMetaKey = getVisitsMetaKey(userId);

  try {
    const existingSaved = await safeGetItem(targetSavedKey);
    if (existingSaved === null) {
      const guestSaved = await getSavedPlaceIds(null);
      if (guestSaved.length > 0) {
        const deduped = [...new Set(guestSaved)];
        await safeSetItem(targetSavedKey, JSON.stringify(deduped));

        const existingSavedMeta = await safeGetItem(targetSavedMetaKey);
        if (existingSavedMeta === null) {
          const now = new Date().toISOString();
          const initialMeta: SavedPlacesMetaMap = {};
          for (const placeId of deduped) {
            initialMeta[placeId] = {
              placeId,
              active: true,
              updatedAt: now,
              deletedAt: null,
              syncStatus: 'pending',
              fromInitialMigration: true,
            };
          }
          await safeSetItem(targetSavedMetaKey, JSON.stringify(initialMeta));
        }
      }
    }

    const existingVisits = await safeGetItem(targetVisitsKey);
    if (existingVisits === null) {
      const guestVisits = await getVisits(null);
      if (guestVisits.length > 0) {
        const normalized = guestVisits.map(prepareGuestVisitForUserPartition);
        await safeSetItem(targetVisitsKey, JSON.stringify(normalized));

        const existingVisitsMeta = await safeGetItem(targetVisitsMetaKey);
        if (existingVisitsMeta === null) {
          const initialVisitMeta: VisitsMetaMap = {};
          for (const v of normalized) {
            const clientId = getVisitClientId(v);
            initialVisitMeta[clientId] = {
              clientId,
              remoteId: null,
              active: true,
              updatedAt: v.updatedAt ?? v.createdAt ?? new Date().toISOString(),
              deletedAt: null,
              syncStatus: 'pending',
              fromInitialMigration: true,
              snapshot: v,
            };
          }
          await safeSetItem(targetVisitsMetaKey, JSON.stringify(initialVisitMeta));
        }
      }
    }
  } catch (error) {
    console.warn('Failed to initialize user partition:', error);
  }
}
