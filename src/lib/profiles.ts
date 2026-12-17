import { isSupabaseConfigured, supabase } from './supabase';
import type { UserProfile } from '../types';

export interface FetchProfileResult {
  profile: UserProfile | null;
  missing?: boolean;
  error?: string;
}

export interface UpdateProfileInput {
  displayName: string;
  homeCity: string;
}

export interface UpdateProfileResult {
  success: boolean;
  profile?: UserProfile;
  error?: string;
}

function mapRowToUserProfile(row: {
  id: string;
  display_name: string;
  avatar_url: string | null;
  home_city: string;
  created_at: string;
  updated_at: string;
}): UserProfile {
  return {
    id: row.id,
    displayName: row.display_name,
    avatarUrl: row.avatar_url,
    homeCity: row.home_city,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function validateProfileInput(input: UpdateProfileInput): {
  valid: boolean;
  displayName: string;
  homeCity: string;
  error?: string;
} {
  const displayName = input.displayName.trim();
  const homeCity = input.homeCity.trim();

  if (displayName.length < 2) {
    return {
      valid: false,
      displayName,
      homeCity,
      error: 'Display name must be at least 2 characters long.',
    };
  }
  if (displayName.length > 60) {
    return {
      valid: false,
      displayName,
      homeCity,
      error: 'Display name must be 60 characters or fewer.',
    };
  }
  if (homeCity.length < 2) {
    return {
      valid: false,
      displayName,
      homeCity,
      error: 'Home city must be at least 2 characters long.',
    };
  }
  if (homeCity.length > 60) {
    return {
      valid: false,
      displayName,
      homeCity,
      error: 'Home city must be 60 characters or fewer.',
    };
  }

  return { valid: true, displayName, homeCity };
}

/**
 * Fetches the signed-in user's own row from public.profiles using RLS.
 */
export async function fetchOwnProfile(userId: string): Promise<FetchProfileResult> {
  if (!isSupabaseConfigured) {
    return { profile: null, error: 'Cloud backend is not configured.' };
  }
  if (!userId || !userId.trim()) {
    return { profile: null, error: 'Missing user ID for profile lookup.' };
  }

  try {
    const { data, error } = await supabase
      .from('profiles')
      .select('id, display_name, avatar_url, home_city, created_at, updated_at')
      .eq('id', userId)
      .maybeSingle();

    if (error) {
      return {
        profile: null,
        error: `Could not load profile: ${error.message}`,
      };
    }

    if (!data) {
      return {
        profile: null,
        missing: true,
      };
    }

    return {
      profile: mapRowToUserProfile(data),
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      profile: null,
      error: `Network error loading profile: ${msg}`,
    };
  }
}

/**
 * Updates display_name and home_city for the signed-in user on public.profiles.
 * Uses UPDATE (not UPSERT) to align with profiles RLS policies (SELECT + UPDATE only).
 */
export async function updateOwnProfile(
  userId: string,
  input: UpdateProfileInput
): Promise<UpdateProfileResult> {
  if (!isSupabaseConfigured) {
    return {
      success: false,
      error: 'Cloud backend is not configured.',
    };
  }
  if (!userId || !userId.trim()) {
    return {
      success: false,
      error: 'You must be signed in to update your profile.',
    };
  }

  const validation = validateProfileInput(input);
  if (!validation.valid) {
    return {
      success: false,
      error: validation.error,
    };
  }

  try {
    const { data, error } = await supabase
      .from('profiles')
      .update({
        display_name: validation.displayName,
        home_city: validation.homeCity,
      })
      .eq('id', userId)
      .select('id, display_name, avatar_url, home_city, created_at, updated_at')
      .maybeSingle();

    if (error) {
      return {
        success: false,
        error: `Failed to save profile changes: ${error.message}`,
      };
    }

    if (!data) {
      return {
        success: false,
        error: 'Profile record not found or permission denied. Please try again.',
      };
    }

    return {
      success: true,
      profile: mapRowToUserProfile(data),
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      success: false,
      error: `Network error while saving profile: ${msg}`,
    };
  }
}
