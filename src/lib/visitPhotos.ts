import { Platform } from 'react-native';
import { Directory, File, Paths } from 'expo-file-system';
import { ImageManipulator, SaveFormat } from 'expo-image-manipulator';
import * as ImagePicker from 'expo-image-picker';
import type { Visit, VisitPhoto } from '../types';

export const MAX_VISIT_PHOTO_BYTES = 10 * 1024 * 1024; // 10 MB Supabase bucket limit
export const MAX_PHOTOS_PER_VISIT = 8;

const TARGET_MAX_DIMENSION = 1600;
const FALLBACK_MAX_DIMENSION = 1200;
const REENCODE_SKIP_SIZE_BYTES = 1.5 * 1024 * 1024;
const SAFETY_SIZE_LIMIT_BYTES = 9.5 * 1024 * 1024;

export const ALLOWED_VISIT_PHOTO_MIME_TYPES = [
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/heic',
] as const;

export type AllowedVisitPhotoMimeType = (typeof ALLOWED_VISIT_PHOTO_MIME_TYPES)[number];

export type PhotoPermissionOutcome = {
  granted: boolean;
  canAskAgain: boolean;
  message?: string;
};

export type PickedPreparedPhotosResult = {
  canceled: boolean;
  photos: VisitPhoto[];
  permissionDenied?: boolean;
  canAskAgain?: boolean;
  errors: string[];
};

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function isValidUuid(value: string | null | undefined): boolean {
  return typeof value === 'string' && UUID_REGEX.test(value.trim());
}

/**
 * Generates an RFC 4122 v4 UUID using crypto.getRandomValues when available,
 * with a fallback for environments lacking Web Crypto.
 */
export function generatePhotoUuid(): string {
  const cryptoObj = typeof globalThis !== 'undefined' ? (globalThis as { crypto?: Crypto }).crypto : undefined;
  if (cryptoObj && typeof cryptoObj.randomUUID === 'function') {
    return cryptoObj.randomUUID().toLowerCase();
  }

  const bytes = new Uint8Array(16);
  if (cryptoObj && typeof cryptoObj.getRandomValues === 'function') {
    cryptoObj.getRandomValues(bytes);
  } else {
    for (let i = 0; i < 16; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }

  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;

  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function isExternalPhotoUrl(uri: string | null | undefined): boolean {
  if (!uri || typeof uri !== 'string') return false;
  const trimmed = uri.trim().toLowerCase();
  return trimmed.startsWith('http://') || trimmed.startsWith('https://');
}

export function normalizeMimeType(
  mimeType?: string | null,
  uriOrFileName?: string | null
): AllowedVisitPhotoMimeType | null {
  const rawMime = mimeType?.trim().toLowerCase();
  if (rawMime === 'image/jpg' || rawMime === 'image/jpeg') return 'image/jpeg';
  if (rawMime === 'image/png') return 'image/png';
  if (rawMime === 'image/webp') return 'image/webp';
  if (rawMime === 'image/heic' || rawMime === 'image/heif') return 'image/heic';

  // Reject explicitly unsupported formats like GIF/SVG/video before falling back to URI heuristics
  if (rawMime && rawMime !== 'application/octet-stream') {
    return null;
  }

  const target = (uriOrFileName ?? '').trim().toLowerCase().split('?')[0];
  if (target.endsWith('.jpg') || target.endsWith('.jpeg')) return 'image/jpeg';
  if (target.endsWith('.png')) return 'image/png';
  if (target.endsWith('.webp')) return 'image/webp';
  if (target.endsWith('.heic') || target.endsWith('.heif')) return 'image/heic';

  return null;
}

export function getExtensionForMimeType(mimeType: AllowedVisitPhotoMimeType): 'jpg' | 'png' | 'webp' | 'heic' {
  switch (mimeType) {
    case 'image/png':
      return 'png';
    case 'image/webp':
      return 'webp';
    case 'image/heic':
      return 'heic';
    case 'image/jpeg':
    default:
      return 'jpg';
  }
}

export function buildVisitPhotoStoragePath(
  userId: string,
  visitClientId: string,
  photoUuid: string,
  extension: string
): string {
  const safeExt = extension.replace(/^\./, '').toLowerCase() || 'jpg';
  return `${userId.trim()}/${visitClientId.trim()}/${photoUuid.trim()}.${safeExt}`;
}

function getDurablePhotosDirectory(): Directory | null {
  if (Platform.OS === 'web') return null;
  const dir = new Directory(Paths.document, 'foodtrail-visit-photos');
  if (!dir.exists) {
    dir.create({ idempotent: true, intermediates: true });
  }
  return dir;
}

async function getNativeFileSize(uri: string): Promise<number | null> {
  if (Platform.OS === 'web') {
    try {
      const response = await fetch(uri);
      const blob = await response.blob();
      return Number.isFinite(blob.size) ? blob.size : null;
    } catch {
      return null;
    }
  }

  try {
    const file = new File(uri);
    if (!file.exists) return null;
    return typeof file.size === 'number' && file.size > 0 ? file.size : null;
  } catch {
    return null;
  }
}

async function persistPreparedFileLocally(
  sourceUri: string,
  photoUuid: string,
  extension: string
): Promise<{ localUri: string; fileSize: number | null }> {
  if (Platform.OS === 'web') {
    const fileSize = await getNativeFileSize(sourceUri);
    return { localUri: sourceUri, fileSize };
  }

  try {
    const dir = getDurablePhotosDirectory();
    if (!dir) {
      return { localUri: sourceUri, fileSize: await getNativeFileSize(sourceUri) };
    }

    const destFile = new File(dir, `${photoUuid}.${extension}`);
    const srcFile = new File(sourceUri);
    if (srcFile.uri !== destFile.uri) {
      await srcFile.copy(destFile);
    }

    const size = typeof destFile.size === 'number' && destFile.size > 0 ? destFile.size : null;
    return { localUri: destFile.uri, fileSize: size };
  } catch {
    // Fallback cleanly to sourceUri if document directory copy fails on a restricted device
    return { localUri: sourceUri, fileSize: await getNativeFileSize(sourceUri) };
  }
}

async function runDownsampledManipulate(
  sourceUri: string,
  maxDimension: number,
  format: SaveFormat,
  compress: number
): Promise<{ uri: string; width: number; height: number }> {
  const context = ImageManipulator.manipulate(sourceUri, {
    maxWidth: maxDimension,
    maxHeight: maxDimension,
  });

  let rendered: Awaited<ReturnType<typeof context.renderAsync>> | null = null;
  try {
    rendered = await context.renderAsync();
    const saved = await rendered.saveAsync({ format, compress });
    return {
      uri: saved.uri,
      width: saved.width,
      height: saved.height,
    };
  } finally {
    try {
      rendered?.release?.();
    } catch {
      // ignore cleanup errors
    }
    try {
      context.release?.();
    } catch {
      // ignore cleanup errors
    }
  }
}

export async function requestLibraryPermissionIfNeeded(): Promise<PhotoPermissionOutcome> {
  if (Platform.OS === 'web') {
    return { granted: true, canAskAgain: true };
  }

  try {
    const current = await ImagePicker.getMediaLibraryPermissionsAsync();
    if (current.granted) {
      return { granted: true, canAskAgain: current.canAskAgain };
    }

    const requested = await ImagePicker.requestMediaLibraryPermissionsAsync(false);
    if (requested.granted) {
      return { granted: true, canAskAgain: requested.canAskAgain };
    }

    return {
      granted: false,
      canAskAgain: requested.canAskAgain,
      message: requested.canAskAgain
        ? 'Photo library permission is required to select images from your device.'
        : 'Photo library access was denied. Enable Photos permission in device Settings to attach local photos.',
    };
  } catch (err) {
    return {
      granted: false,
      canAskAgain: true,
      message: err instanceof Error ? err.message : 'Unable to check photo library permissions.',
    };
  }
}

export async function requestCameraPermissionIfNeeded(): Promise<PhotoPermissionOutcome> {
  if (Platform.OS === 'web') {
    return { granted: true, canAskAgain: true };
  }

  try {
    const current = await ImagePicker.getCameraPermissionsAsync();
    if (current.granted) {
      return { granted: true, canAskAgain: current.canAskAgain };
    }

    const requested = await ImagePicker.requestCameraPermissionsAsync();
    if (requested.granted) {
      return { granted: true, canAskAgain: requested.canAskAgain };
    }

    return {
      granted: false,
      canAskAgain: requested.canAskAgain,
      message: requested.canAskAgain
        ? 'Camera permission is required to capture a visit photo.'
        : 'Camera access was denied. Enable Camera permission in device Settings to take photos.',
    };
  } catch (err) {
    return {
      granted: false,
      canAskAgain: true,
      message: err instanceof Error ? err.message : 'Unable to check camera permissions.',
    };
  }
}

export async function prepareVisitPhotoAsset(
  asset: Pick<
    ImagePicker.ImagePickerAsset,
    'uri' | 'mimeType' | 'fileName' | 'fileSize' | 'width' | 'height' | 'type'
  >,
  visitClientId: string,
  options?: { isAuthenticated?: boolean }
): Promise<{ ok: true; photo: VisitPhoto } | { ok: false; error: string }> {
  if (asset.type && asset.type !== 'image') {
    return { ok: false, error: 'Only image attachments are supported in your FoodTrail journal.' };
  }

  const detectedMime = normalizeMimeType(asset.mimeType, asset.fileName ?? asset.uri);
  if (asset.mimeType && !detectedMime) {
    return {
      ok: false,
      error: `Unsupported image format (${asset.mimeType}). Please select a JPEG, PNG, WebP, or HEIC photo.`,
    };
  }

  const photoUuid = generatePhotoUuid();
  const initialSize =
    typeof asset.fileSize === 'number' && asset.fileSize > 0
      ? asset.fileSize
      : await getNativeFileSize(asset.uri);

  const width = typeof asset.width === 'number' ? asset.width : 0;
  const height = typeof asset.height === 'number' ? asset.height : 0;

  const isAlreadyCompactNativeFormat =
    (detectedMime === 'image/jpeg' || detectedMime === 'image/png' || detectedMime === 'image/webp') &&
    width > 0 &&
    height > 0 &&
    Math.max(width, height) <= TARGET_MAX_DIMENSION &&
    initialSize !== null &&
    initialSize <= REENCODE_SKIP_SIZE_BYTES;

  let workingUri = asset.uri;
  let workingWidth: number | null = width > 0 ? width : null;
  let workingHeight: number | null = height > 0 ? height : null;
  let finalMime: AllowedVisitPhotoMimeType = detectedMime ?? 'image/jpeg';

  if (!isAlreadyCompactNativeFormat) {
    // Convert HEIC / unknown formats or resize oversized PNG/JPEG/WebP safely with decode-time downsampling
    const targetSaveFormat =
      detectedMime === 'image/webp'
        ? SaveFormat.WEBP
        : detectedMime === 'image/png' && (initialSize === null || initialSize <= REENCODE_SKIP_SIZE_BYTES * 2)
          ? SaveFormat.PNG
          : SaveFormat.JPEG;

    const targetMime: AllowedVisitPhotoMimeType =
      targetSaveFormat === SaveFormat.WEBP
        ? 'image/webp'
        : targetSaveFormat === SaveFormat.PNG
          ? 'image/png'
          : 'image/jpeg';

    try {
      const pass1 = await runDownsampledManipulate(
        asset.uri,
        TARGET_MAX_DIMENSION,
        targetSaveFormat,
        targetSaveFormat === SaveFormat.PNG ? 1 : 0.82
      );
      workingUri = pass1.uri;
      workingWidth = pass1.width;
      workingHeight = pass1.height;
      finalMime = targetMime;

      const pass1Size = await getNativeFileSize(workingUri);
      if (pass1Size !== null && pass1Size > SAFETY_SIZE_LIMIT_BYTES) {
        const pass2 = await runDownsampledManipulate(
          workingUri,
          FALLBACK_MAX_DIMENSION,
          SaveFormat.JPEG,
          0.72
        );
        workingUri = pass2.uri;
        workingWidth = pass2.width;
        workingHeight = pass2.height;
        finalMime = 'image/jpeg';
      }
    } catch (err) {
      // If manipulation failed on a small supported asset, allow fallback copy; otherwise surface clean error
      if (
        detectedMime &&
        initialSize !== null &&
        initialSize > 0 &&
        initialSize <= MAX_VISIT_PHOTO_BYTES
      ) {
        finalMime = detectedMime;
        workingUri = asset.uri;
      } else {
        return {
          ok: false,
          error:
            err instanceof Error
              ? `Could not prepare selected photo: ${err.message}`
              : 'Could not prepare selected photo.',
        };
      }
    }
  }

  const ext = getExtensionForMimeType(finalMime);
  const persisted = await persistPreparedFileLocally(workingUri, photoUuid, ext);
  const finalSize = persisted.fileSize ?? (await getNativeFileSize(persisted.localUri));

  if (finalSize !== null && finalSize > MAX_VISIT_PHOTO_BYTES) {
    return {
      ok: false,
      error: 'Selected photo exceeds the 10 MB storage limit even after compression.',
    };
  }

  const nowIso = new Date().toISOString();
  const photo: VisitPhoto = {
    id: photoUuid,
    clientId: photoUuid,
    remoteId: null,
    visitClientId,
    kind: 'local',
    localUri: persisted.localUri,
    externalUrl: null,
    storagePath: null,
    mimeType: finalMime,
    fileSize: finalSize,
    width: workingWidth,
    height: workingHeight,
    caption: '',
    syncStatus: options?.isAuthenticated ? 'pending' : 'local_only',
    lastError: null,
    deletedAt: null,
    createdAt: nowIso,
    updatedAt: nowIso,
  };

  return { ok: true, photo };
}

export async function pickVisitPhotosFromLibrary(params: {
  visitClientId: string;
  selectionLimit?: number;
  isAuthenticated?: boolean;
}): Promise<PickedPreparedPhotosResult> {
  const perm = await requestLibraryPermissionIfNeeded();
  if (!perm.granted) {
    return {
      canceled: true,
      photos: [],
      permissionDenied: true,
      canAskAgain: perm.canAskAgain,
      errors: perm.message ? [perm.message] : [],
    };
  }

  try {
    const limit = Math.max(1, Math.min(params.selectionLimit ?? MAX_PHOTOS_PER_VISIT, MAX_PHOTOS_PER_VISIT));
    const result = await ImagePicker.launchImageLibraryAsync({
      mediaTypes: ['images'],
      allowsMultipleSelection: limit > 1,
      selectionLimit: limit,
      quality: 1,
    });

    if (result.canceled || !result.assets?.length) {
      return { canceled: true, photos: [], errors: [] };
    }

    const photos: VisitPhoto[] = [];
    const errors: string[] = [];

    for (const asset of result.assets.slice(0, limit)) {
      const prepared = await prepareVisitPhotoAsset(asset, params.visitClientId, {
        isAuthenticated: params.isAuthenticated,
      });
      if (prepared.ok) {
        photos.push(prepared.photo);
      } else {
        errors.push(prepared.error);
      }
    }

    return {
      canceled: false,
      photos,
      errors,
    };
  } catch (err) {
    return {
      canceled: true,
      photos: [],
      errors: [err instanceof Error ? err.message : 'Unable to open photo library.'],
    };
  }
}

export async function captureVisitPhotoWithCamera(params: {
  visitClientId: string;
  isAuthenticated?: boolean;
}): Promise<PickedPreparedPhotosResult> {
  const perm = await requestCameraPermissionIfNeeded();
  if (!perm.granted) {
    return {
      canceled: true,
      photos: [],
      permissionDenied: true,
      canAskAgain: perm.canAskAgain,
      errors: perm.message ? [perm.message] : [],
    };
  }

  try {
    const result = await ImagePicker.launchCameraAsync({
      mediaTypes: ['images'],
      quality: 1,
    });

    if (result.canceled || !result.assets?.length) {
      return { canceled: true, photos: [], errors: [] };
    }

    const prepared = await prepareVisitPhotoAsset(result.assets[0], params.visitClientId, {
      isAuthenticated: params.isAuthenticated,
    });

    if (!prepared.ok) {
      return { canceled: false, photos: [], errors: [prepared.error] };
    }

    return {
      canceled: false,
      photos: [prepared.photo],
      errors: [],
    };
  } catch (err) {
    return {
      canceled: true,
      photos: [],
      errors: [err instanceof Error ? err.message : 'Unable to capture photo with camera.'],
    };
  }
}

export async function recoverPendingVisitPhotos(params: {
  visitClientId: string;
  isAuthenticated?: boolean;
}): Promise<VisitPhoto[]> {
  if (Platform.OS !== 'android') return [];
  try {
    const pending = await ImagePicker.getPendingResultAsync();
    if (!pending || !('canceled' in pending) || pending.canceled || !pending.assets?.length) {
      return [];
    }

    const recovered: VisitPhoto[] = [];
    for (const asset of pending.assets) {
      const prepared = await prepareVisitPhotoAsset(asset, params.visitClientId, {
        isAuthenticated: params.isAuthenticated,
      });
      if (prepared.ok) {
        recovered.push(prepared.photo);
      }
    }
    return recovered;
  } catch {
    return [];
  }
}

export async function readVisitPhotoArrayBuffer(localUri: string): Promise<{
  ok: true;
  buffer: ArrayBuffer;
  byteLength: number;
} | {
  ok: false;
  error: string;
}> {
  if (!localUri || !localUri.trim()) {
    return { ok: false, error: 'Missing local photo path.' };
  }

  try {
    let buffer: ArrayBuffer;

    if (Platform.OS === 'web') {
      const response = await fetch(localUri);
      if (!response.ok) {
        return { ok: false, error: `Could not read web photo (${response.status}).` };
      }
      buffer = await response.arrayBuffer();
    } else {
      const file = new File(localUri);
      if (!file.exists) {
        return { ok: false, error: 'Local photo file no longer exists on this device.' };
      }
      buffer = await file.arrayBuffer();
    }

    if (buffer.byteLength === 0) {
      return { ok: false, error: 'Photo file is empty (0 bytes).' };
    }
    if (buffer.byteLength > MAX_VISIT_PHOTO_BYTES) {
      return { ok: false, error: 'Photo exceeds the 10 MB Supabase Storage limit.' };
    }

    return { ok: true, buffer, byteLength: buffer.byteLength };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Unable to read local photo file.',
    };
  }
}

export function createExternalVisitPhoto(
  url: string,
  visitClientId: string,
  nowIso = new Date().toISOString()
): VisitPhoto {
  const uuid = generatePhotoUuid();
  return {
    id: uuid,
    clientId: uuid,
    remoteId: null,
    visitClientId,
    kind: 'external',
    localUri: null,
    externalUrl: url.trim(),
    storagePath: null,
    mimeType: null,
    fileSize: null,
    width: null,
    height: null,
    caption: '',
    syncStatus: 'local_only',
    lastError: null,
    deletedAt: null,
    createdAt: nowIso,
    updatedAt: nowIso,
  };
}

/**
 * Reconciles legacy `visit.photos: string[]` with structured `visit.photoItems: VisitPhoto[]`.
 * Ensures catalogue/external URLs remain external (never uploaded) and existing local attachments
 * gain stable metadata without breaking backward compatibility.
 */
export function normalizeVisitPhotoItems(visit: Pick<Visit, 'id' | 'clientId' | 'photos' | 'photoItems' | 'createdAt' | 'updatedAt'>): VisitPhoto[] {
  const visitClientId = (visit.clientId && visit.clientId.trim()) || visit.id;
  const nowIso = visit.updatedAt ?? visit.createdAt ?? new Date().toISOString();
  const existing = Array.isArray(visit.photoItems)
    ? visit.photoItems.filter(
        (p): p is VisitPhoto =>
          Boolean(p && typeof p === 'object' && typeof p.id === 'string' && typeof p.clientId === 'string')
      )
    : [];

  const result: VisitPhoto[] = existing.map((item) => ({
    ...item,
    visitClientId: item.visitClientId || visitClientId,
  }));

  const seenUris = new Set<string>();
  for (const item of result) {
    if (item.deletedAt) continue;
    if (item.externalUrl) seenUris.add(item.externalUrl);
    if (item.localUri) seenUris.add(item.localUri);
  }

  if (Array.isArray(visit.photos)) {
    for (const rawUri of visit.photos) {
      if (typeof rawUri !== 'string') continue;
      const uri = rawUri.trim();
      if (!uri || seenUris.has(uri)) continue;

      if (isExternalPhotoUrl(uri)) {
        result.push(createExternalVisitPhoto(uri, visitClientId, nowIso));
      } else {
        const uuid = generatePhotoUuid();
        const inferredMime = normalizeMimeType(null, uri) ?? 'image/jpeg';
        result.push({
          id: uuid,
          clientId: uuid,
          remoteId: null,
          visitClientId,
          kind: 'local',
          localUri: uri,
          externalUrl: null,
          storagePath: null,
          mimeType: inferredMime,
          fileSize: null,
          width: null,
          height: null,
          caption: '',
          syncStatus: 'pending',
          lastError: null,
          deletedAt: null,
          createdAt: nowIso,
          updatedAt: nowIso,
        });
      }
      seenUris.add(uri);
    }
  }

  return result;
}

export function extractLegacyPhotosArray(photoItems: VisitPhoto[]): string[] {
  const urls: string[] = [];
  for (const item of photoItems) {
    if (item.deletedAt) continue;
    const candidate = item.kind === 'external' ? item.externalUrl : item.localUri;
    if (candidate && !urls.includes(candidate)) {
      urls.push(candidate);
    }
  }
  return urls;
}

export function isLocalFileStillUsableOnDevice(localUri: string | null | undefined): boolean {
  if (!localUri || typeof localUri !== 'string') return false;
  if (Platform.OS === 'web') return true;
  if (localUri.startsWith('http://') || localUri.startsWith('https://')) return false;
  try {
    const file = new File(localUri);
    return file.exists;
  } catch {
    return true;
  }
}
