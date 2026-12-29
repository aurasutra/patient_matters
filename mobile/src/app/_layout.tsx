import 'react-native-gesture-handler';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import '../lib/cryptoPolyfill';
import { useFonts, DMSans_400Regular, DMSans_500Medium, DMSans_600SemiBold, DMSans_700Bold } from '@expo-google-fonts/dm-sans';
import { ClerkProvider, useAuth } from '@clerk/expo';
import { Slot, useRouter, useSegments } from 'expo-router';
import * as SecureStore from 'expo-secure-store';
import * as SplashScreen from 'expo-splash-screen';
import * as SystemUI from 'expo-system-ui';
import React, { useEffect } from 'react';
import { ActivityIndicator, View, Platform, Text, AppState, StatusBar } from 'react-native';
import { StatusBar as ExpoStatusBar } from 'expo-status-bar';
import {
  configureDoseNotifications,
  ensureNotificationPermission,
  subscribeToDoseNotificationTaps,
} from '../lib/doseNotifications';
import { LanguageProvider } from '../lib/LanguageContext';
import { NotificationProvider } from '../lib/NotificationContext';
import { ErrorBoundary } from '../components/ErrorBoundary';
import { CallProvider } from '../components/CallProvider';
import { registerPushNotifications, subscribeToPushTokenChanges } from '../lib/pushNotifications';
import { toMobileNotificationHref } from '../lib/notificationRoute';
import { isExpoGo } from '../lib/notificationChannels';
import { useVoiceSearchStore } from '../store/voiceSearchStore';
import AnimatedSplash from '../components/AnimatedSplash';

export { ErrorBoundary };

const tokenCache = {
  async getToken(key: string) {
    try {
      if (Platform.OS === 'web') return null;
      return await SecureStore.getItemAsync(key);
    } catch (err) {
      return null;
    }
  },
  async saveToken(key: string, value: string) {
    try {
      if (Platform.OS === 'web') return;
      return await SecureStore.setItemAsync(key, value);
    } catch (err) {
      return;
    }
  },
  async clearToken(key: string) {
    try {
      if (Platform.OS === 'web') return;
      return await SecureStore.deleteItemAsync(key);
    } catch (err) {
      return;
    }
  },
};

const publishableKey = process.env.EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY;

function RootLayoutNav() {
  const { isLoaded, isSignedIn, getToken } = useAuth();
  const segments = useSegments();
  const router = useRouter();

  useEffect(() => {
    if (!isLoaded) return;
    const inDashboard = segments[0] === '(dashboard)';
    const inAuthOrOnboarding = segments[0] === 'sign-in' || segments[0] === 'onboarding' || !segments[0];
    if (isSignedIn && !inDashboard) {
      router.replace('/(dashboard)');
    } else if (!isSignedIn && inDashboard) {
      router.replace('/sign-in');
    }
  }, [isSignedIn, isLoaded, segments]);

  // Initialize notifications asynchronously without blocking startup
  useEffect(() => {
    configureDoseNotifications().catch(() => {});
    ensureNotificationPermission().catch(() => {});
  }, []);

  // Register the Expo push token once the Clerk session is available. The
  // server stores it against the patient uid and uses it for background pushes.
  useEffect(() => {
    if (!isLoaded || !isSignedIn) return;
    void registerPushNotifications(getToken);
    return subscribeToPushTokenChanges(getToken);
  }, [getToken, isLoaded, isSignedIn]);

  // Push tokens can rotate while the app is killed, and a first registration
  // can fail before the patient profile exists. Retry on every foreground so
  // background/terminated delivery recovers without a reinstall.
  useEffect(() => {
    if (!isLoaded || !isSignedIn) return;
    const subscription = AppState.addEventListener('change', (state) => {
      if (state === 'active') void registerPushNotifications(getToken);
    });
    return () => subscription.remove();
  }, [getToken, isLoaded, isSignedIn]);

  // Tapping a dose reminder or lifecycle push opens the matching mobile route.
  // Hold cold-start taps until Clerk is loaded and signed in so the auth redirect
  // effect does not overwrite the destination route.
  const pendingTapRef = React.useRef<{ url: string; data?: Record<string, any>; at: number } | null>(null);
  const [tapVersion, setTapVersion] = React.useState(0);

  useEffect(() => {
    return subscribeToDoseNotificationTaps((url, data) => {
      pendingTapRef.current = { url, data, at: Date.now() };
      setTapVersion((n) => n + 1);
    });
  }, []);

  useEffect(() => {
    if (!isLoaded || !isSignedIn) return;
    const pending = pendingTapRef.current;
    if (!pending) return;
    pendingTapRef.current = null;
    if (Date.now() - pending.at > 15 * 60 * 1000) return;
    const href = toMobileNotificationHref(pending.url, pending.data);
    if (!href) return;
    const timer = setTimeout(() => {
      router.push(href as any);
    }, 200);
    return () => clearTimeout(timer);
  }, [isLoaded, isSignedIn, tapVersion, router]);

  // OTA: pick up published JS/asset updates on launch (no-op in dev / missing native module).
  useEffect(() => {
    if (__DEV__) return;
    const applyOtaUpdate = async () => {
      try {
        const Updates = require('expo-updates') as typeof import('expo-updates');
        if (!Updates.isEnabled) return;
        const update = await Updates.checkForUpdateAsync();
        if (update.isAvailable) {
          await Updates.fetchUpdateAsync();
          await Updates.reloadAsync();
        }
      } catch (e) {
        console.log('[OTA] update check failed', e);
      }
    };
    void applyOtaUpdate();
  }, []);


  if (!isLoaded) {
    return (
      <View style={{ flex: 1, justifyContent: 'center', alignItems: 'center', backgroundColor: '#f6f7f3' }}>
        <ActivityIndicator size="large" />
      </View>
    );
  }

  return <Slot />;
}

import { SafeAreaProvider, useSafeAreaInsets } from 'react-native-safe-area-context';

function GlobalStatusBar() {
  const insets = useSafeAreaInsets();
  return (
    <>
      <ExpoStatusBar style="light" />
      {Platform.OS === 'android' && (
        <StatusBar barStyle="light-content" />
      )}
      {insets.top > 0 && (
        <View
          pointerEvents="none"
          style={{
            position: 'absolute',
            top: 0,
            left: 0,
            right: 0,
            height: insets.top,
            backgroundColor: '#048256',
            zIndex: 9999,
            elevation: 9999,
          }}
        />
      )}
    </>
  );
}

export default function RootLayout() {
  const [VoiceSearchDialog, setVoiceSearchDialog] = React.useState<React.ComponentType | null>(null);
  const voiceSearchVisible = useVoiceSearchStore((s) => s.visible);
  const [splashDone, setSplashDone] = React.useState(Platform.OS === 'web');
  const [fontsLoaded, fontError] = useFonts({
    DMSans_400Regular,
    DMSans_500Medium,
    DMSans_600SemiBold,
    DMSans_700Bold,
  });

  useEffect(() => {
    if (isExpoGo) return;
    try {
      SplashScreen.setOptions?.({ duration: 0, fade: false } as any);
    } catch {
      // Ignore splash option errors on unsupported runtime/build combinations.
    }
    SplashScreen.hideAsync().catch(() => {});
  }, []);

  useEffect(() => {
    if (!voiceSearchVisible || VoiceSearchDialog) return;
    let mounted = true;
    import('../components/VoiceSearchDialog')
      .then((mod) => {
        if (mounted) setVoiceSearchDialog(() => mod.VoiceSearchDialog);
      })
      .catch((err) => {
        console.warn('[RootLayout] VoiceSearchDialog unavailable:', err);
      });
    return () => {
      mounted = false;
    };
  }, [voiceSearchVisible, VoiceSearchDialog]);

  if (fontError) {
    console.error("Font load error:", fontError);
  }

  useEffect(() => {
    SystemUI.setBackgroundColorAsync('#048256').catch(() => {});
  }, []);

  if (!fontsLoaded && !fontError) {
    return (
      <View style={{ flex: 1, justifyContent: 'center', alignItems: 'center', backgroundColor: '#f6f7f3' }}>
        <ExpoStatusBar style="light" />
        {Platform.OS === 'android' && (
          <StatusBar barStyle="light-content" />
        )}
        <ActivityIndicator size="large" color="#048256" />
        {!splashDone ? <AnimatedSplash onDone={() => setSplashDone(true)} /> : null}
      </View>
    );
  }

  if (!publishableKey) {
    return (
      <SafeAreaProvider>
        <GlobalStatusBar />
        <View style={{ flex: 1, justifyContent: 'center', alignItems: 'center', backgroundColor: '#ECFDF5', padding: 32 }}>
          <Text style={{ fontSize: 18, fontWeight: '700', color: '#0F172A', marginBottom: 8, textAlign: 'center' }}>
            Configuration Error
          </Text>
          <Text style={{ fontSize: 14, color: '#64748B', textAlign: 'center', lineHeight: 20 }}>
            Missing Clerk publishable key (EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY).{'\n\n'}
            Add this key to your EAS build secrets and rebuild the app.
          </Text>
        </View>
      </SafeAreaProvider>
    );
  }

  return (
    <GestureHandlerRootView style={{ flex: 1 }}>
      <SafeAreaProvider>
        <ErrorBoundary>
          <ClerkProvider publishableKey={publishableKey} tokenCache={tokenCache}>
            <LanguageProvider>
              <NotificationProvider>
                <CallProvider>
                  <RootLayoutNav />
                  {VoiceSearchDialog ? <VoiceSearchDialog /> : null}
                </CallProvider>
              </NotificationProvider>
            </LanguageProvider>
          </ClerkProvider>
        </ErrorBoundary>
        <GlobalStatusBar />
      </SafeAreaProvider>
      {!splashDone ? <AnimatedSplash onDone={() => setSplashDone(true)} /> : null}
    </GestureHandlerRootView>
  );
}
