import { useEffect, useState } from 'react';
import { useWindowDimensions } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import {
  Modal,
  ModalBackdrop,
  ModalContent,
  ModalHeader,
  ModalBody,
  ModalFooter,
  ModalCloseButton,
} from '@/components/ui/modal';
import { VStack } from '@/components/ui/vstack';
import { HStack } from '@/components/ui/hstack';
import { Text } from '@/components/ui/text';
import { Heading } from '@/components/ui/heading';
import { Input, InputField } from '@/components/ui/input';
import { Button, ButtonText, ButtonSpinner } from '@/components/ui/button';
import { Icon, CloseIcon } from '@/components/ui/icon';
import { isOffline, useServerReachable } from '@/lib/connection';
import { DisconnectedNote } from '@/components/shell/DisconnectedNote';
import { useKeyboardHeight } from '@/hooks/useKeyboardHeight';
import { renameProblem, renameReady } from '@/lib/conversationTitle';
import { isServerConvId } from '@/lib/streamMessages';

interface RenameConversationModalProps {
  open: boolean;
  onClose: () => void;
  /** The row's name when the dialog opened, or null for nothing to rename.
   * A snapshot, never the live row: every poll would reset what is typed. */
  current: { id: string; title: string } | null;
  /** Throws what the server said, shown under the field. Resolves once the
   * name is stored; the dialog closes on that, and on nothing else. */
  onSave: (title: string) => Promise<void>;
}

/**
 * Renames a conversation: one field, one Save.
 *
 * One component because both ways in — long-pressing a row in the thread list
 * and the open thread's ⋮ menu — have to say the same thing about what is
 * wrong with a name, and both have to put the name back when the server
 * refused it. Lifted above the keyboard the way `AddFavouriteModal` is, so
 * Return in the field saves rather than hiding the footer behind the keyboard.
 */
export function RenameConversationModal({ open, onClose, current, onSave }: RenameConversationModalProps) {
  const [draft, setDraft] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const reachable = useServerReachable();
  // A row with no server id yet — created offline, or a fork — has nothing to
  // PATCH: its rename is local (the hook carries it to the real row once the
  // id exists), so it must not be gated on reaching a server it does not need.
  const needsServer = current !== null && isServerConvId(current.id);
  const keyboard = useKeyboardHeight();
  const screen = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const lifted = keyboard > 0
    ? { marginBottom: keyboard, maxHeight: Math.max(240, screen.height - keyboard - insets.top - 16) }
    : undefined;

  // Seeded from the row it opened on, each time it opens.
  useEffect(() => {
    if (!open) return;
    setDraft(current?.title ?? '');
    setError(null);
    setSaving(false);
  }, [open, current?.title]);

  const problem = renameProblem(draft, current?.title ?? '');
  const ready = renameReady(draft, current?.title ?? '');

  const handleSave = async () => {
    // The guards the Save button carries, re-checked here: Return in the field
    // reaches this without passing the disabled button, and `isOffline()` is
    // the state now, not the render's.
    if (!ready || saving || (needsServer && (isOffline() || !reachable))) return;
    setSaving(true);
    setError(null);
    try {
      await onSave(draft.trim());
      onClose();
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : 'Could not rename this conversation');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal isOpen={open} onClose={onClose} size="md">
      <ModalBackdrop />
      <ModalContent testID="rename.modal" className={lifted ? '' : 'max-h-[85%]'} style={lifted}>
        <ModalHeader>
          <Heading size="sm">Rename conversation</Heading>
          <ModalCloseButton>
            <Icon as={CloseIcon} />
          </ModalCloseButton>
        </ModalHeader>
        <ModalBody scrollEnabled keyboardShouldPersistTaps="handled" keyboardDismissMode="on-drag">
          <VStack space="sm">
            <Text size="xs" className="text-muted-foreground">
              The name this conversation is listed under, on every device.
            </Text>
            <Input className="border-border bg-card">
              <InputField
                testID="rename.input"
                value={draft}
                onChangeText={setDraft}
                placeholder="Name this conversation"
                autoFocus
                onSubmitEditing={() => {
                  void handleSave();
                }}
              />
            </Input>
            {(problem ?? error) && (
              <Text testID="rename.error" size="xs" className="text-destructive">
                {problem ?? error}
              </Text>
            )}
          </VStack>
        </ModalBody>
        {needsServer && <DisconnectedNote testID="rename.disconnected" what="save" className="px-4 pt-2" />}
        <ModalFooter className="justify-end border-t border-border">
          <HStack space="sm">
            <Button testID="rename.cancel" variant="outline" size="sm" onPress={onClose}>
              <ButtonText>Cancel</ButtonText>
            </Button>
            <Button
              testID="rename.save"
              size="sm"
              className="bg-primary"
              onPress={() => {
                void handleSave();
              }}
              isDisabled={!ready || saving || (needsServer && !reachable)}
            >
              {saving && <ButtonSpinner />}
              <ButtonText className="text-primary-foreground">Save</ButtonText>
            </Button>
          </HStack>
        </ModalFooter>
      </ModalContent>
    </Modal>
  );
}
