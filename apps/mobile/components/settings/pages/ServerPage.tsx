import { useState } from 'react';
import { ScrollView } from 'react-native';
import { VStack } from '@/components/ui/vstack';
import { Box } from '@/components/ui/box';
import { Text } from '@/components/ui/text';
import { Spinner } from '@/components/ui/spinner';
import { Button, ButtonText } from '@/components/ui/button';
import { SettingsPageHeader } from '@/components/settings/SettingsPageHeader';
import { useShell } from '@/components/shell/AppShell';
import { RunQueueSettings } from '@/components/server/RunQueueSettings';
import { PermissionCheckSettings } from '@/components/server/PermissionCheckSettings';
import { WebBrowsingSettings } from '@/components/server/WebBrowsingSettings';
import { DeletedChatRetention } from '@/components/admin/DeletedChatRetention';
import { useConversationRetention } from '@/hooks/useConversationRetention';
import { useBrowserSettings } from '@/hooks/useBrowserSettings';
import { ModelModal } from '@/components/settings/ModelModal';
import { useModels } from '@/hooks/useModels';
import { useRecentModels } from '@/hooks/useRecentModels';
import { useInferenceSettings } from '@/hooks/useInferenceSettings';
import { useSession } from '@/lib/session';
import { useServerReachable } from '@/lib/connection';
import { serverScreenView } from '@/lib/serverScreen';

/**
 * Settings that apply to every conversation on this server, whatever surface
 * it is on: how many runs share the backend, auto mode's permission check, and
 * web_fetch's browser fallback (#281), and how long deleted conversations are
 * kept. Admin only. The Server sandbox page is for where tool calls run.
 */
export function ServerPage() {
  const shell = useShell();
  const reachable = useServerReachable();
  const { token, isAdmin } = useSession();
  const {
    settings: inference,
    loadError,
    refresh: refreshInference,
    update: updateInference,
  } = useInferenceSettings(isAdmin ? token : null);
  const browser = useBrowserSettings(isAdmin ? token : null);
  // Deleted conversations: how long the server keeps them, for everyone.
  // Here rather than on the Admin screen: it is a host setting like the rest.
  const { settings: retention, update: updateRetention } = useConversationRetention(isAdmin ? token : null);
  // The permission check's model, picked from the same list a chat uses.
  const { models, loading: modelsLoading, error: modelsError, refresh: refreshModels, getName, isKnown } = useModels(isAdmin ? token : null);
  const { recentModels, refreshRecentModels } = useRecentModels(isAdmin ? token : null);
  const [pickingCheckModel, setPickingCheckModel] = useState(false);

  const body = () => {
    const view = serverScreenView({ isAdmin, hasSettings: inference !== null, loadError });
    if (view === 'readOnly') {
      return (
        <Text testID="server.readOnly.notice" size="xs" className="p-4 text-muted-foreground">
          Server settings are set by an administrator.
        </Text>
      );
    }
    if (view === 'loadFailed') {
      return (
        <Box className="flex-1 items-center justify-center p-6">
          <Text testID="server.loadFailed" className="mb-3 text-center text-foreground">
            {loadError}
          </Text>
          <Button testID="server.retry" size="sm" variant="outline" onPress={() => { void refreshInference(); }} isDisabled={!reachable}>
            <ButtonText>Try again</ButtonText>
          </Button>
        </Box>
      );
    }
    if (view === 'loading' || !inference) {
      return (
        <Box className="flex-1 items-center justify-center p-6">
          <Spinner />
        </Box>
      );
    }
    return (
      <VStack space="lg" className="p-4">
        <RunQueueSettings
          settings={inference}
          onChange={(value) => { void updateInference({ maxConcurrentRuns: value }); }}
          unavailable={!reachable}
        />

        {browser.settings && (
          <WebBrowsingSettings
            settings={browser.settings}
            unavailable={!reachable}
            onEnabledChange={(enabled) => { void browser.update({ enabled }); }}
            onInstall={() => { void browser.install(); }}
          />
        )}

        {/* Hidden against a server that predates the permission check. */}
        {inference.permissionCheckTimeoutMs !== undefined && (
          <PermissionCheckSettings
            settings={inference}
            modelName={inference.permissionCheckModel && isKnown(inference.permissionCheckModel) ? getName(inference.permissionCheckModel) : null}
            onUseRunModel={() => { void updateInference({ permissionCheckModel: null }); }}
            onPickModel={() => { setPickingCheckModel(true); }}
            onTimeout={(ms) => { void updateInference({ permissionCheckTimeoutMs: ms }); }}
            unavailable={!reachable}
          />
        )}

        {retention && (
          <DeletedChatRetention settings={retention} onChange={(patch) => { void updateRetention(patch); }} />
        )}
      </VStack>
    );
  };

  return (
    <VStack className="h-full flex-1">
      <SettingsPageHeader page="server" />
      <ScrollView testID="server.screen" className="flex-1">{body()}</ScrollView>
      <ModelModal
        open={pickingCheckModel}
        onClose={() => { setPickingCheckModel(false); }}
        models={models}
        loading={modelsLoading}
        error={modelsError}
        onRefresh={() => {
          void refreshModels();
          void refreshRecentModels();
        }}
        selectedModel={inference?.permissionCheckModel ?? ''}
        recentModels={recentModels}
        onSelect={(id) => {
          void updateInference({ permissionCheckModel: id });
          setPickingCheckModel(false);
        }}
        onOpenSettings={() => {
          setPickingCheckModel(false);
          shell.openSettings();
        }}
      />
    </VStack>
  );
}
