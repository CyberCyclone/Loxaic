import { useEffect, useRef, useState } from 'react';
import { ShieldCheck } from 'lucide-react-native';
import {
  getPermissionCheckChoice,
  setPermissionCheckChoice,
  type ModelInfo,
  type PermissionCheckChoice,
} from '@loxaic/api-client';
import { ReviewSheet } from '@/components/agent/ReviewSheet';
import { ModelModal } from '@/components/settings/ModelModal';
import { ReviewerChoice } from '@/components/settings/ReviewerChoice';
import { DisconnectedNote } from '@/components/shell/DisconnectedNote';
import { Button, ButtonText } from '@/components/ui/button';
import { HStack } from '@/components/ui/hstack';
import { Spinner } from '@/components/ui/spinner';
import { Text } from '@/components/ui/text';
import { VStack } from '@/components/ui/vstack';
import { describeRequestError, useServerReachable } from '@/lib/connection';
import { reviewerModels } from '@/lib/reviewerChoice';
import { SHEET_EXIT_MS } from '@/lib/sheetExit';

const NO_CHOICE: PermissionCheckChoice = { model: null, effort: null };

interface ChangeCheckSheetProps {
  /** The thread whose checks are being changed; null for closed. */
  conversationId: string | null;
  onClose: () => void;
  /** Saved: check the call again. */
  onSaved: () => void;
  models: ModelInfo[];
  modelsLoading: boolean;
  modelsError: boolean;
  onRefreshModels: () => void;
  recentModels: string[];
}

/**
 * Another model or effort for this thread's permission checks, chosen while
 * one is running or after one failed, then checked again with it. It lasts
 * for this thread; the person's saved setting is not touched.
 */
export function ChangeCheckSheet({
  conversationId,
  onClose,
  onSaved,
  models,
  modelsLoading,
  modelsError,
  onRefreshModels,
  recentModels,
}: ChangeCheckSheetProps) {
  const reachable = useServerReachable();
  const [draft, setDraft] = useState<PermissionCheckChoice>(NO_CHOICE);
  const [saved, setSaved] = useState<PermissionCheckChoice | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [attempt, setAttempt] = useState(0);
  // The model list replaces the sheet and hands back to it: never over it.
  const [picking, setPicking] = useState<'no' | 'opening' | 'open' | 'closing'>('no');
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const after = (next: 'open' | 'no') => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => { setPicking(next); }, SHEET_EXIT_MS);
  };

  useEffect(() => {
    setPicking('no');
    setSaved(null);
    setError(null);
    setDraft(NO_CHOICE);
    if (!conversationId) return;
    let current = true;
    getPermissionCheckChoice(conversationId).then(
      (answer) => {
        if (!current) return;
        setDraft(answer.choice ?? NO_CHOICE);
        setSaved(answer.saved);
      },
      (err: unknown) => {
        if (current) setError(describeRequestError(err, 'Could not read what this chat uses'));
      },
    );
    return () => {
      current = false;
      if (timer.current) clearTimeout(timer.current);
    };
  }, [conversationId, attempt]);

  const save = async () => {
    if (!conversationId) return;
    setSaving(true);
    setError(null);
    try {
      await setPermissionCheckChoice(conversationId, draft.model === null && draft.effort === null ? null : draft);
      onSaved();
    } catch (err) {
      setError(describeRequestError(err, 'Could not save that choice'));
    } finally {
      setSaving(false);
    }
  };
  const closePicker = () => {
    setPicking('closing');
    after('no');
  };

  return (
    <>
      <ReviewSheet
        open={conversationId !== null && picking === 'no'}
        onClose={onClose}
        testIDBase="permissionCheck.change"
        icon={ShieldCheck}
        eyebrow="Permission check"
        title="Change model and check again"
        fit
        footer={
          <HStack space="sm" className="items-center justify-end">
            <Button testID="permissionCheck.change.cancel" variant="outline" size="sm" onPress={onClose}>
              <ButtonText>Cancel</ButtonText>
            </Button>
            <Button
              testID="permissionCheck.change.retry"
              size="sm"
              onPress={() => { void save(); }}
              isDisabled={!saved || saving || !reachable}
            >
              <ButtonText>{saving ? 'Saving…' : 'Check again'}</ButtonText>
            </Button>
          </HStack>
        }
      >
        <VStack space="md">
          <Text size="xs" className="text-muted-foreground">
            Used for every permission check in this chat from now on. Your other chats keep the setting in Settings.
          </Text>
          {saved ? (
            <ReviewerChoice
              model={draft.model}
              effort={draft.effort}
              models={models}
              serverModel={saved.model}
              serverEffort={saved.effort}
              source="My saved setting"
              onUseDefault={() => { setDraft(NO_CHOICE); }}
              onPickModel={() => {
                setPicking('opening');
                after('open');
              }}
              onEffort={(effort) => { setDraft((d) => ({ ...d, effort })); }}
              disabled={saving}
              testIDPrefix="permissionCheck.change"
            />
          ) : error ? null : (
            <Spinner size="small" className="self-start text-muted-foreground" />
          )}
          {error ? (
            <VStack space="xs">
              <Text testID="permissionCheck.change.error" size="xs" className="text-destructive">
                {error}
              </Text>
              {saved ? null : (
                <Button
                  testID="permissionCheck.change.reload"
                  variant="outline"
                  size="sm"
                  className="self-start"
                  isDisabled={!reachable}
                  onPress={() => { setAttempt((n) => n + 1); }}
                >
                  <ButtonText>Try again</ButtonText>
                </Button>
              )}
            </VStack>
          ) : null}
          <DisconnectedNote testID="permissionCheck.change.reconnecting" />
        </VStack>
      </ReviewSheet>
      <ModelModal
        open={conversationId !== null && picking === 'open'}
        onClose={closePicker}
        models={reviewerModels(models, 'person')}
        loading={modelsLoading}
        error={modelsError}
        onRefresh={onRefreshModels}
        selectedModel={draft.model ?? ''}
        recentModels={recentModels}
        onSelect={(id) => {
          // The effort went with the model it was chosen for.
          setDraft({ model: id, effort: null });
        }}
      />
    </>
  );
}
