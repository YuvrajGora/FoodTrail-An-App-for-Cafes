export type VerificationStatus = 'Verified' | 'Pending verification' | 'Closed / unavailable' | 'Duplicate / merge';

export type Place = {
  id: string;
  name: string;
  area: string;
  category: string;
  source: string;
  sourceUrl: string;
  budgetPerPerson: number | null;
  mapsUrl: string;
  verificationStatus: VerificationStatus;
  visited: boolean;
  visitDate: string | null;
  rating: number | null;
  actualSpend: number | null;
  notes: string;
};

export type VisitPhotoSyncStatus = 'local_only' | 'pending' | 'uploading' | 'synced' | 'failed';

export type VisitPhoto = {
  id: string;
  clientId: string;
  remoteId?: string | null;
  visitClientId: string;
  kind: 'local' | 'external' | 'remote';
  localUri?: string | null;
  externalUrl?: string | null;
  storagePath?: string | null;
  mimeType?: string | null;
  fileSize?: number | null;
  width?: number | null;
  height?: number | null;
  caption?: string;
  syncStatus: VisitPhotoSyncStatus;
  lastError?: string | null;
  deletedAt?: string | null;
  createdAt: string;
  updatedAt: string;
};

export type Visit = {
  id: string;
  clientId?: string;
  remoteId?: string | null;
  placeId: string;
  placeName: string;
  visitDate: string;
  spend: number | null;
  personalShare: number | null;
  partySize?: number | null;
  rating: number | null;
  items: string;
  companions: string;
  notes: string;
  photos?: string[];
  photoItems?: VisitPhoto[];
  createdAt: string;
  updatedAt?: string;
};

export type UserProfile = {
  id: string;
  displayName: string;
  avatarUrl: string | null;
  homeCity: string;
  createdAt: string;
  updatedAt: string;
};
