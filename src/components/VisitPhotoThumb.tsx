import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Image,
  Pressable,
  StyleSheet,
  Text,
  View,
  type ImageStyle,
  type StyleProp,
  type ViewStyle,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useAuth } from '@/context/AuthContext';
import { isLocalFileStillUsableOnDevice } from '@/lib/visitPhotos';
import { getCachedSignedVisitPhotoUrl, getSignedVisitPhotoUrl } from '@/lib/visitPhotosSync';
import { colors } from '@/theme/colors';
import type { VisitPhoto } from '@/types';

type VisitPhotoThumbProps = {
  photo: VisitPhoto;
  containerStyle?: StyleProp<ViewStyle>;
  imageStyle?: StyleProp<ImageStyle>;
  onPress?: () => void;
  compactFallback?: boolean;
};

type RemotePhotoFetchState = {
  key: string;
  url: string | null;
  error: string | null;
};

export function VisitPhotoThumb({
  photo,
  containerStyle,
  imageStyle,
  onPress,
  compactFallback = false,
}: VisitPhotoThumbProps) {
  const { user } = useAuth();
  const activeUserId = user?.id ?? null;

  const immediateLocalOrExternalUri =
    photo.kind === 'external' && photo.externalUrl
      ? photo.externalUrl
      : photo.localUri && isLocalFileStillUsableOnDevice(photo.localUri)
        ? photo.localUri
        : null;

  const requestKey =
    !immediateLocalOrExternalUri && activeUserId && photo.storagePath
      ? `${activeUserId}:${photo.storagePath}`
      : null;

  const cachedSignedUrl =
    !immediateLocalOrExternalUri && activeUserId && photo.storagePath
      ? getCachedSignedVisitPhotoUrl(activeUserId, photo.storagePath)
      : null;

  const [remoteState, setRemoteState] = useState<RemotePhotoFetchState | null>(null);
  const [refreshNonce, setRefreshNonce] = useState(0);
  const retriedExpiredRef = useRef<string | null>(null);

  const loadSignedUrl = useCallback(
    async (forceRefresh = false) => {
      if (!activeUserId || !photo.storagePath || !requestKey) return;
      const res = await getSignedVisitPhotoUrl({
        userId: activeUserId,
        storagePath: photo.storagePath,
        forceRefresh,
      });

      setRemoteState(
        res.ok
          ? { key: requestKey, url: res.url, error: null }
          : { key: requestKey, url: null, error: res.error }
      );
    },
    [activeUserId, photo.storagePath, requestKey]
  );

  useEffect(() => {
    if (!requestKey || !activeUserId || !photo.storagePath) return;
    if (refreshNonce === 0 && getCachedSignedVisitPhotoUrl(activeUserId, photo.storagePath)) {
      return;
    }

    let mounted = true;
    void getSignedVisitPhotoUrl({
      userId: activeUserId,
      storagePath: photo.storagePath,
      forceRefresh: refreshNonce > 0,
    }).then((res) => {
      if (!mounted) return;
      setRemoteState(
        res.ok
          ? { key: requestKey, url: res.url, error: null }
          : { key: requestKey, url: null, error: res.error }
      );
    });

    return () => {
      mounted = false;
    };
  }, [requestKey, activeUserId, photo.storagePath, refreshNonce]);

  const matchingRemote =
    remoteState && requestKey && remoteState.key === requestKey ? remoteState : null;

  const resolvedUri =
    immediateLocalOrExternalUri ??
    (refreshNonce === 0 ? cachedSignedUrl : null) ??
    matchingRemote?.url ??
    null;

  const errorMsg = immediateLocalOrExternalUri ? null : matchingRemote?.error ?? null;
  const isLoading = Boolean(requestKey && !resolvedUri && !errorMsg);

  const handleImageError = () => {
    if (
      !immediateLocalOrExternalUri &&
      photo.storagePath &&
      activeUserId &&
      requestKey &&
      retriedExpiredRef.current !== requestKey
    ) {
      retriedExpiredRef.current = requestKey;
      setRefreshNonce((n) => n + 1);
      return;
    }
    if (requestKey) {
      setRemoteState({ key: requestKey, url: null, error: 'Photo unavailable offline' });
    }
  };

  const content = (
    <View style={[styles.container, containerStyle]}>
      {resolvedUri && !errorMsg ? (
        <Image
          source={{ uri: resolvedUri }}
          style={[styles.image, imageStyle]}
          resizeMode="cover"
          onError={handleImageError}
        />
      ) : isLoading ? (
        <View style={styles.fallbackBox}>
          <ActivityIndicator size="small" color={colors.accent} />
        </View>
      ) : (
        <Pressable
          style={styles.fallbackBox}
          onPress={() => {
            if (!immediateLocalOrExternalUri && photo.storagePath) {
              retriedExpiredRef.current = null;
              void loadSignedUrl(true);
            }
          }}
          disabled={immediateLocalOrExternalUri !== null || !photo.storagePath}
        >
          <Ionicons
            name="cloud-offline-outline"
            size={compactFallback ? 16 : 20}
            color={colors.muted}
          />
          {!compactFallback ? (
            <Text style={styles.fallbackText} numberOfLines={1}>
              {photo.storagePath ? 'Tap to retry' : 'Unavailable'}
            </Text>
          ) : null}
        </Pressable>
      )}
    </View>
  );

  if (onPress && resolvedUri && !errorMsg) {
    return (
      <Pressable onPress={onPress} style={({ pressed }) => pressed && { opacity: 0.88 }}>
        {content}
      </Pressable>
    );
  }

  return content;
}

const styles = StyleSheet.create({
  container: {
    overflow: 'hidden',
    backgroundColor: colors.surfaceMuted,
    alignItems: 'center',
    justifyContent: 'center',
  },
  image: {
    width: '100%',
    height: '100%',
  },
  fallbackBox: {
    width: '100%',
    height: '100%',
    alignItems: 'center',
    justifyContent: 'center',
    padding: 4,
    gap: 2,
  },
  fallbackText: {
    color: colors.muted,
    fontSize: 9,
    fontWeight: '700',
    textAlign: 'center',
  },
});
