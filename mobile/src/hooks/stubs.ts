import { useState, useEffect, useRef, useCallback } from 'react';
// Stub hooks for the Expo RN application
import { useLanguage as useLanguageContext } from '../lib/LanguageContext';
import { unregisterPushNotifications } from '../lib/pushNotifications';

export function useLanguage() {
  const { locale, setLocale, t, translate, locales, localeInfo } = useLanguageContext();
  return {
    translate: async (str: string) => translate(str),
    currentLocale: locale,
    setLocale,
    t,
    locales,
    localeInfo,
  };
}

import { useAuth, useUser } from '@clerk/expo';
import { globalShowAlert } from '../lib/NotificationContext';

export function useAuthToken() {
  const { getToken } = useAuth();
  const getTokenRef = useRef(getToken);
  useEffect(() => {
    getTokenRef.current = getToken;
  }, [getToken]);
  return useCallback(
    (...args: Parameters<typeof getToken>) => getTokenRef.current(...args),
    []
  ) as typeof getToken;
}

export function useNameTransliteration() {
  return {
    transliterateName: async (name: string) => name,
  };
}

export function usePatientStore() {
  return {
    uid: 'dummy-uid',
    pid: 'dummy-pid',
  };
}

export function useProfileStore() {
  return {
    completionPct: 100,
    name: 'Dummy Profile',
    imageUrl: '',
    setProfile: () => {},
  };
}

import { Alert } from 'react-native';
import { fetchWithAuth } from '../lib/fetchWithAuth';
import { clearAllApiCaches, getOrFetchCached } from '../lib/apiCache';
import { useAppointmentStore } from '../store/appointmentStore';

const IDENTITY_CACHE_TTL_MS = 120_000;
let cachedIdentity: { clerkId: string; data: any; expiresAt: number } | null = null;
let inflightIdentity: { clerkId: string; promise: Promise<any> } | null = null;

export function invalidatePatientIdentityCache() {
  cachedIdentity = null;
  inflightIdentity = null;
}

function computePatientCompleteness(userObj: any, patientObj: any): { pct: number; isComplete: boolean } {
  const has = (v: any) => {
    if (Array.isArray(v)) return v.length > 0;
    if (typeof v === 'string') return v.trim().length > 0;
    return v !== null && v !== undefined;
  };

  const checks = [
    has(userObj?.name),
    has(userObj?.phone),
    has(patientObj?.date_of_birth),
    has(patientObj?.gender),
    has(patientObj?.blood_group),
    has(patientObj?.city),
    has(patientObj?.state),
    has(patientObj?.postal_code),
    has(patientObj?.emergency_contact_name),
    has(patientObj?.emergency_contact_phone),
  ];
  const filled = checks.filter(Boolean).length;
  const pct = Math.round((filled / checks.length) * 100);
  return { pct, isComplete: filled === checks.length };
}

export function usePatientIdentity(token: any) {
  const { user } = useUser();
  const { signOut, getToken } = useAuth();
  const clerkId = user?.id || '';
  const [data, setData] = useState<any>(() =>
    clerkId && cachedIdentity && cachedIdentity.clerkId === clerkId
      ? cachedIdentity.data
      : { uid: null, pid: null }
  );
  const [isLoading, setIsLoading] = useState(() => !clerkId || !cachedIdentity || cachedIdentity.clerkId !== clerkId);
  const getTokenRef = useRef(getToken);
  useEffect(() => {
    getTokenRef.current = getToken;
  }, [getToken]);

  useEffect(() => {
    if (!user?.id) {
      cachedIdentity = null;
      inflightIdentity = null;
      queueMicrotask(() => setIsLoading(false));
      return;
    }

    if (cachedIdentity && cachedIdentity.clerkId === user.id && Date.now() < cachedIdentity.expiresAt) {
      const cached = cachedIdentity.data;
      queueMicrotask(() => {
        setData(cached);
        setIsLoading(false);
      });
      return;
    }

    let cancelled = false;
    const baseData = {
      name: user.fullName || user.firstName || 'New Patient',
      profileImageUrl: user.imageUrl || '',
    };
    const getAuthToken = typeof token === 'function' ? token : async () => token;

    if (!inflightIdentity || inflightIdentity.clerkId !== user.id) {
      const promise = (async () => {
        const syncOnce = async () => {
          const r = await fetchWithAuth('/api/dev-sync-user', getAuthToken, { method: 'POST' });
          let b: any = null;
          try {
            b = await r.json();
          } catch {
            const raw = await r.text().catch(() => '<unreadable body>');
            throw new Error(`backend replied ${r.status}: ${raw.slice(0, 160)}`);
          }
          return { res: r, body: b };
        };

        let { res, body } = await syncOnce();
        if (res.status === 401 && (!body || !body.uid)) {
          await new Promise(request => setTimeout(request, 1000));
          ({ res, body } = await syncOnce());
        }

        if (res.status === 403 || body?.code === 'ROLE_MISMATCH') {
          await unregisterPushNotifications(() => getTokenRef.current()).catch(() => {});
          await signOut();
          if (globalShowAlert) {
            globalShowAlert('Doctor Account Detected', 'This account is registered as a doctor. Please use the doctor app to sign in.');
          } else {
            Alert.alert('Wrong account type', 'This account is registered as a doctor. Please use the doctor app to sign in.');
          }
          return baseData;
        }

        if (!body?.uid) {
          console.warn('[usePatientIdentity] Sync returned no uid:', body);
          return baseData;
        }

        try {
          const profileRes = await fetchWithAuth('/api/patient/profile', getAuthToken);
          const profile = profileRes.ok ? await profileRes.json() : null;
          const dbName = profile?.user?.name;
          const dbImage = profile?.user?.profile_image_url || profile?.user?.profileImageUrl;
          const { pct, isComplete } = computePatientCompleteness(profile?.user, profile?.patient);
          return {
            ...baseData,
            name: dbName || baseData.name,
            profileImageUrl: dbImage || baseData.profileImageUrl,
            profile_image_url: dbImage || baseData.profileImageUrl,
            uid: body.uid,
            pid: body.pid || body.uid,
            profileCompletionPct: pct,
            profileComplete: isComplete,
            patientCity: profile?.patient?.city || '',
            patientState: profile?.patient?.state || '',
          };
        } catch {
          return { ...baseData, uid: body.uid, pid: body.pid || body.uid };
        }
      })().finally(() => {
        if (inflightIdentity?.promise === promise) {
          inflightIdentity = null;
        }
      });

      inflightIdentity = { clerkId: user.id, promise };
    }

    inflightIdentity.promise
      .then((resolved) => {
        if (resolved?.uid) {
          cachedIdentity = { clerkId: user.id, data: resolved, expiresAt: Date.now() + IDENTITY_CACHE_TTL_MS };
        }
        if (!cancelled) setData(resolved);
      })
      .catch((err) => {
        console.error(err);
        const reason = err instanceof Error ? err.message : String(err);
        console.warn('[usePatientIdentity] Could not reach backend:', reason);
        if (!cancelled) setData(baseData);
      })
      .finally(() => {
        if (!cancelled) setIsLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [user?.id]);

  return { data, isLoading };
}

export function useAppointments(uid: any, token: any, hasActiveCall: boolean) {
  return {
    data: [],
    isLoading: false,
  };
}

export function useCancelAppointment() {
  return {
    mutateAsync: async () => {},
    isPending: false,
  };
}

export function useRequestRefund() {
  return {
    mutateAsync: async () => {},
    isPending: false,
  };
}

export function useAdherence(pid: any, token: any) {
  return {
    data: { pending: [], all: [] },
    isLoading: false,
  };
}

export function useMarkAdherence() {
  return {
    mutateAsync: async () => {},
    isPending: false,
  };
}

export function usePrescriptions(pid: any, token: any) {
  return {
    data: { sent: [] },
    isLoading: false,
  };
}

// Translations
export function useTranslation(text: string) {
  return { text };
}

// Dummy Voice to Text
export function useVoiceToText() {
  return {
    isRecording: false,
    transcript: '',
    isSupported: false,
    startRecording: () => {},
    stopRecording: () => {},
    resetTranscript: () => {},
  };
}
