import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import type { Session, User } from '@supabase/supabase-js';
import { isSupabaseConfigured, supabase } from '../lib/supabase';
import { initializeUserPartition } from '../lib/storage';
import {
  fetchOwnProfile,
  updateOwnProfile,
  type UpdateProfileInput,
  type UpdateProfileResult,
} from '../lib/profiles';
import type { UserProfile } from '../types';

export interface SignUpParams {
  email: string;
  password: string;
  displayName: string;
}

export interface SignInParams {
  email: string;
  password: string;
}

export interface AuthResult {
  success: boolean;
  message?: string;
  requiresEmailConfirmation?: boolean;
}

export interface AuthContextValue {
  session: Session | null;
  user: User | null;
  profile: UserProfile | null;
  profileLoading: boolean;
  profileMissing: boolean;
  profileError: string | null;
  loading: boolean;
  isGuest: boolean;
  isConfigured: boolean;
  isEmailVerified: boolean;
  signUp: (params: SignUpParams) => Promise<AuthResult>;
  signIn: (params: SignInParams) => Promise<AuthResult>;
  signOut: () => Promise<{ success: boolean; message?: string }>;
  refreshProfile: () => Promise<void>;
  updateProfile: (input: UpdateProfileInput) => Promise<UpdateProfileResult>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [session, setSession] = useState<Session | null>(null);
  const [user, setUser] = useState<User | null>(null);
  const [loading, setLoading] = useState(() => isSupabaseConfigured);

  const [profile, setProfile] = useState<UserProfile | null>(null);
  const [profileLoading, setProfileLoading] = useState(false);
  const [profileMissing, setProfileMissing] = useState(false);
  const [profileError, setProfileError] = useState<string | null>(null);

  // Track active user ID & last fetched profile user ID to prevent stale cross-account writes
  // and avoid redundant repeated queries on token refreshes.
  const activeUserIdRef = useRef<string | null>(null);
  const loadedProfileUserIdRef = useRef<string | null>(null);

  const loadProfileForUser = useCallback(async (targetUserId: string, force = false) => {
    if (!targetUserId || !isSupabaseConfigured) return;
    if (!force && loadedProfileUserIdRef.current === targetUserId) {
      return;
    }

    setProfileLoading(true);
    setProfileError(null);

    const res = await fetchOwnProfile(targetUserId);

    // Guard against account switch or logout while request was in flight
    if (activeUserIdRef.current !== targetUserId) {
      return;
    }

    if (res.error) {
      setProfileError(res.error);
      setProfileMissing(false);
      setProfileLoading(false);
      return;
    }

    loadedProfileUserIdRef.current = targetUserId;
    setProfile(res.profile);
    setProfileMissing(Boolean(res.missing));
    setProfileError(null);
    setProfileLoading(false);
  }, []);

  // Initialize session and subscribe to auth state changes
  useEffect(() => {
    let mounted = true;

    if (!isSupabaseConfigured) {
      return;
    }

    const applySession = async (nextSession: Session | null) => {
      if (!mounted) return;
      const nextUser = nextSession?.user ?? null;
      const nextUserId = nextUser?.id ?? null;
      const prevUserId = activeUserIdRef.current;

      activeUserIdRef.current = nextUserId;

      if (nextUserId) {
        await initializeUserPartition(nextUserId);
      }

      if (!mounted) return;
      setSession(nextSession);
      setUser(nextUser);
      setLoading(false);

      if (!nextUserId) {
        loadedProfileUserIdRef.current = null;
        setProfile(null);
        setProfileMissing(false);
        setProfileError(null);
        setProfileLoading(false);
      } else if (nextUserId !== prevUserId) {
        // Immediately clear prior user's profile on account switch before fetching new one
        loadedProfileUserIdRef.current = null;
        setProfile(null);
        setProfileMissing(false);
        setProfileError(null);
        void loadProfileForUser(nextUserId);
      }
    };

    // 1. Fetch current persisted session
    supabase.auth
      .getSession()
      .then(async ({ data: { session: initialSession }, error }) => {
        if (!mounted) return;
        if (error) {
          console.warn('FoodTrail Auth: Error reading initial session:', error.message);
        }
        await applySession(initialSession);
      })
      .catch((err) => {
        if (!mounted) return;
        console.warn('FoodTrail Auth: Unexpected error reading session:', err);
        setLoading(false);
      });

    // 2. Listen to real-time auth events (login, logout, token refresh)
    const {
      data: { subscription },
    } = supabase.auth.onAuthStateChange(async (_event, newSession) => {
      await applySession(newSession);
    });

    return () => {
      mounted = false;
      subscription.unsubscribe();
    };
  }, [loadProfileForUser]);

  const refreshProfile = useCallback(async () => {
    const uid = activeUserIdRef.current;
    if (!uid) return;
    await loadProfileForUser(uid, true);
  }, [loadProfileForUser]);

  const updateProfile = useCallback(async (input: UpdateProfileInput): Promise<UpdateProfileResult> => {
    const uid = activeUserIdRef.current;
    if (!uid) {
      return { success: false, error: 'You must be signed in to update your profile.' };
    }

    const res = await updateOwnProfile(uid, input);
    if (activeUserIdRef.current !== uid) {
      return { success: false, error: 'Account session changed while saving.' };
    }

    if (res.success && res.profile) {
      setProfile(res.profile);
      setProfileMissing(false);
      setProfileError(null);
      loadedProfileUserIdRef.current = uid;
    }

    return res;
  }, []);

  const signUp = useCallback(async (params: SignUpParams): Promise<AuthResult> => {
    if (!isSupabaseConfigured) {
      return {
        success: false,
        message: 'Cloud authentication is not configured in this environment.',
      };
    }

    const trimmedEmail = params.email.trim();
    const trimmedDisplayName = params.displayName.trim();

    if (!trimmedEmail || !trimmedEmail.includes('@')) {
      return { success: false, message: 'Please provide a valid email address.' };
    }
    if (!params.password || params.password.length < 6) {
      return { success: false, message: 'Password must be at least 6 characters long.' };
    }
    if (!trimmedDisplayName) {
      return { success: false, message: 'Please provide your name or explorer handle.' };
    }

    try {
      const { data, error } = await supabase.auth.signUp({
        email: trimmedEmail,
        password: params.password,
        options: {
          data: {
            display_name: trimmedDisplayName,
            full_name: trimmedDisplayName,
            name: trimmedDisplayName,
          },
        },
      });

      if (error) {
        if (error.message.toLowerCase().includes('already registered')) {
          return {
            success: false,
            message: 'An account with this email already exists. Please log in instead.',
          };
        }
        return { success: false, message: error.message };
      }

      if (data.user && !data.session) {
        return {
          success: true,
          requiresEmailConfirmation: true,
          message:
            'Account created successfully! Please check your email inbox to confirm your address before logging in.',
        };
      }

      if (data.user?.id) {
        await initializeUserPartition(data.user.id);
      }

      return {
        success: true,
        message: 'Welcome to FoodTrail! Your account has been created.',
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        success: false,
        message: `Network or server error during sign up: ${msg}`,
      };
    }
  }, []);

  const signIn = useCallback(async (params: SignInParams): Promise<AuthResult> => {
    if (!isSupabaseConfigured) {
      return {
        success: false,
        message: 'Cloud authentication is not configured in this environment.',
      };
    }

    const trimmedEmail = params.email.trim();
    if (!trimmedEmail || !trimmedEmail.includes('@')) {
      return { success: false, message: 'Please enter a valid email address.' };
    }
    if (!params.password) {
      return { success: false, message: 'Please enter your password.' };
    }

    try {
      const { data, error } = await supabase.auth.signInWithPassword({
        email: trimmedEmail,
        password: params.password,
      });

      if (error) {
        const lower = error.message.toLowerCase();
        if (lower.includes('invalid login credentials') || lower.includes('invalid credentials')) {
          return {
            success: false,
            message: 'Invalid email or password. Please verify your credentials.',
          };
        }
        if (lower.includes('email not confirmed')) {
          return {
            success: false,
            message: 'Email not confirmed. Please check your inbox for the confirmation link.',
          };
        }
        return { success: false, message: error.message };
      }

      if (data.user?.id) {
        await initializeUserPartition(data.user.id);
      }

      return {
        success: true,
        message: 'Signed in successfully.',
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        success: false,
        message: `Network error during sign in: ${msg}`,
      };
    }
  }, []);

  const signOut = useCallback(async (): Promise<{ success: boolean; message?: string }> => {
    try {
      if (isSupabaseConfigured) {
        const { error } = await supabase.auth.signOut();
        if (error) {
          console.warn('FoodTrail Auth: Remote sign out returned error:', error.message);
        }
      }
      activeUserIdRef.current = null;
      loadedProfileUserIdRef.current = null;
      setSession(null);
      setUser(null);
      setProfile(null);
      setProfileMissing(false);
      setProfileError(null);
      setProfileLoading(false);
      return { success: true, message: 'Signed out successfully. Switched to local guest mode.' };
    } catch (err) {
      activeUserIdRef.current = null;
      loadedProfileUserIdRef.current = null;
      setSession(null);
      setUser(null);
      setProfile(null);
      setProfileMissing(false);
      setProfileError(null);
      setProfileLoading(false);
      const msg = err instanceof Error ? err.message : String(err);
      return { success: true, message: `Signed out locally (${msg})` };
    }
  }, []);

  const isGuest = useMemo(() => !loading && !user, [loading, user]);
  const isEmailVerified = useMemo(
    () => Boolean(user?.email_confirmed_at || (user as { confirmed_at?: string } | null)?.confirmed_at),
    [user]
  );

  const value = useMemo(
    () => ({
      session,
      user,
      profile,
      profileLoading,
      profileMissing,
      profileError,
      loading,
      isGuest,
      isConfigured: isSupabaseConfigured,
      isEmailVerified,
      signUp,
      signIn,
      signOut,
      refreshProfile,
      updateProfile,
    }),
    [
      session,
      user,
      profile,
      profileLoading,
      profileMissing,
      profileError,
      loading,
      isGuest,
      isEmailVerified,
      signUp,
      signIn,
      signOut,
      refreshProfile,
      updateProfile,
    ]
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
}
