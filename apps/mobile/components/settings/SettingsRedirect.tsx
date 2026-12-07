import { useEffect } from 'react';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { useShell } from '@/components/shell/AppShell';
import type { SettingsPage } from '@/lib/settingsNav';

/**
 * What an old settings address (`/sandbox`, `/host-models?device=…`) renders
 * now that settings live in a panel over the app: it opens the panel at that
 * page, and puts the chat screen behind it. Bookmarks and links keep working;
 * nothing in the app navigates here any more (it calls `openSettings`).
 */
export function SettingsRedirect({ page }: { page: SettingsPage }) {
  const shell = useShell();
  const router = useRouter();
  const params = useLocalSearchParams<Record<string, string>>();
  useEffect(() => {
    const strings = Object.fromEntries(Object.entries(params).filter((e): e is [string, string] => typeof e[1] === 'string'));
    shell.openSettings(page, strings);
    router.replace('/chat');
    // Once, on arrival: the params of an address do not change under it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return null;
}
