import '@/global.css';
import { GluestackUIProvider } from '@/components/ui/gluestack-ui-provider';
import { SafeAreaListener } from 'react-native-safe-area-context';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { Uniwind, useUniwind } from 'uniwind';
import { Platform, StatusBar } from 'react-native';
import { Slot } from 'expo-router';
import {
  useFonts,
  InstrumentSans_400Regular,
  InstrumentSans_500Medium,
  InstrumentSans_600SemiBold,
  InstrumentSans_700Bold,
} from '@expo-google-fonts/instrument-sans';
import { JetBrainsMono_400Regular } from '@expo-google-fonts/jetbrains-mono';
import { useEffect } from 'react';
import * as SplashScreen from 'expo-splash-screen';
import * as SystemUI from 'expo-system-ui';
import { SessionProvider, useSession } from '@/lib/session';
import { useThemePreference } from '@/hooks/useTheme';
import { useLocalExecutorSync } from '@/hooks/useLocalExecutor';
import { startUpdateChecks } from '@/lib/expo-updates';
import { usePushSetup } from '@/hooks/usePushSetup';
import { setMonoLoaded } from '@/lib/fonts';
import { rootBackground } from '@/lib/rootBackground';
import { statusBarStyle } from '@/lib/statusBar';
import { electronBridge } from '@/lib/endpoint';

// Keep the native splash (the mark, on white or dark as the system is set) up
// until the fonts have settled and the session has hydrated (ThemedApp hides
// it), so what follows the splash is the first screen rather than a blank frame.
void SplashScreen.preventAutoHideAsync().catch(() => undefined);

/** Status bar icons in the applied theme's contrast (lib/statusBar.ts), and the
 * native window behind the screens in its background (lib/rootBackground.ts). */
function ThemedSystemUI() {
  const { theme } = useUniwind();
  useEffect(() => {
    if (Platform.OS !== 'web') void SystemUI.setBackgroundColorAsync(rootBackground(theme)).catch(() => undefined);
  }, [theme]);
  return <StatusBar barStyle={statusBarStyle(theme)} />;
}

function ThemedApp() {
  const [themePref] = useThemePreference();
  const { ready, token, mustChangePassword } = useSession();
  // Above the auth gate on purpose — see useLocalExecutorSync. Not while a
  // password change is pending: the server refuses that token on every socket
  // until it is done, and the change hands back a new token anyway.
  useLocalExecutorSync(ready && !mustChangePassword ? token : null);
  // Also above the auth gate, and for a related reason: an update that fixes
  // a bug preventing sign-in is exactly the one a signed-out user needs. A
  // no-op everywhere updates don't exist (web, Expo Go, development).
  //
  // No longer gated on `ready`: that gate existed only because this used to
  // read a stored channel preference before hydration had finished. The
  // channel is a property of the build now, so there is nothing to wait for.
  useEffect(() => startUpdateChecks(), []);
  // Push registration, above the auth gate for the same reason the update checks
  // are: a notification's tap has to be taken before anything else can act on it,
  // and a cold start is signed in by the time the tap is read.
  usePushSetup(ready ? token : null);
  useEffect(() => {
    if (ready) void SplashScreen.hideAsync().catch(() => undefined);
  }, [ready]);
  // The desktop app draws its launch splash before this page exists, so it
  // keeps the choice for its next start.
  useEffect(() => {
    if (ready) void electronBridge()?.theme?.set(themePref).catch(() => undefined);
  }, [ready, themePref]);
  if (!ready) return null;
  return (
    <GluestackUIProvider mode={themePref}>
      <ThemedSystemUI />
      <Slot />
    </GluestackUIProvider>
  );
}

export default function RootLayout() {
  const [fontsLoaded, fontError] = useFonts({
    InstrumentSans_400Regular,
    InstrumentSans_500Medium,
    InstrumentSans_600SemiBold,
    InstrumentSans_700Bold,
    JetBrainsMono_400Regular,
  });
  // Render on error too — system fonts beat a permanently blank app.
  if (!fontsLoaded && !fontError) return null;
  // Before anything that reads monoFont() renders: without JetBrains Mono,
  // code falls back to the platform's monospace rather than a proportional font.
  setMonoLoaded(fontsLoaded && !fontError);

  return (
    <SafeAreaListener
      onChange={({ insets }) => {
        Uniwind.updateInsets(insets);
      }}
    >
      <GestureHandlerRootView style={{ flex: 1 }}>
        <SessionProvider>
          <ThemedApp />
        </SessionProvider>
      </GestureHandlerRootView>
    </SafeAreaListener>
  );
}
