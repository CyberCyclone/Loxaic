import { Undo2 } from 'lucide-react-native';
import type { RewindPreview, RewindScope } from '@loxaic/api-client';
import { Modal, ModalBackdrop, ModalBody, ModalContent, ModalFooter, ModalHeader } from '@/components/ui/modal';
import { HStack } from '@/components/ui/hstack';
import { VStack } from '@/components/ui/vstack';
import { Text } from '@/components/ui/text';
import { Heading } from '@/components/ui/heading';
import { Button, ButtonText } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { Spinner } from '@/components/ui/spinner';
import { useServerReachable } from '@/lib/connection';
import { DisconnectedNote } from '@/components/shell/DisconnectedNote';
import { FILE_LIMITS, filesMessage, rewindMessage } from '@/lib/rewind';

/** What the dialog is asking about. `preview` is null while it loads. */
export interface RewindDialog {
  kind: 'rewind';
  messageId: string;
  preview: RewindPreview | null;
}

interface RewindModalProps {
  dialog: RewindDialog | null;
  /** What to rewind: the conversation, the files, or both. */
  onConfirm: (scope: RewindScope) => void;
  onCancel: () => void;
}

/**
 * The one confirm dialog for rewinding (#166). Retry asks nothing: it never
 * removes a step that changed files. Every sentence comes from lib/rewind.ts.
 *
 * With files to offer it has three ways forward, as Claude Code's rewind does:
 * conversation and files (the first, and what most people mean), the
 * conversation alone, or the files alone — and says what a restore cannot put
 * back. Both the height cap and `scrollEnabled` on the body, like every modal
 * that can grow (apps/mobile/components/AGENTS.md): the limits sentence is
 * what pushes the buttons down on a phone.
 */
export function RewindModal({ dialog, onConfirm, onCancel }: RewindModalProps) {
  const reachable = useServerReachable();
  const preview = dialog?.preview ?? null;
  const loading = dialog !== null && preview === null;
  const files = preview?.files ?? 0;
  return (
    <Modal isOpen={dialog !== null} onClose={onCancel} size="sm">
      <ModalBackdrop />
      <ModalContent testID="chat.rewind.dialog" className="max-h-[85%]">
        <ModalHeader>
          <HStack space="sm" className="items-center">
            <Icon as={Undo2} size="sm" className="text-foreground" />
            <Heading size="sm">Rewind to this message?</Heading>
          </HStack>
        </ModalHeader>
        <ModalBody scrollEnabled>
          <VStack space="sm">
            {loading && <Spinner />}
            {preview && (
              <Text testID="chat.rewind.message" size="sm" className="text-foreground">
                {rewindMessage(preview)}
              </Text>
            )}
            {files > 0 && (
              <>
                <Text testID="chat.rewind.filesNote" size="sm" className="text-foreground">
                  {filesMessage(files)}
                </Text>
                <Text size="xs" className="text-muted-foreground">
                  {FILE_LIMITS}
                </Text>
              </>
            )}
            <DisconnectedNote testID="chat.rewind.disconnected" what="do this" />
          </VStack>
        </ModalBody>
        <ModalFooter>
          <VStack space="sm" className="w-full">
            {files > 0 ? (
              <>
                <Button testID="chat.rewind.both" size="sm" isDisabled={!reachable || loading} onPress={() => { onConfirm('both'); }}>
                  <ButtonText>Rewind the conversation and files</ButtonText>
                </Button>
                <Button testID="chat.rewind.conversation" size="sm" variant="outline" isDisabled={!reachable || loading} onPress={() => { onConfirm('conversation'); }}>
                  <ButtonText>Rewind the conversation only</ButtonText>
                </Button>
                <Button testID="chat.rewind.files" size="sm" variant="outline" isDisabled={!reachable || loading} onPress={() => { onConfirm('files'); }}>
                  <ButtonText>Put the files back only</ButtonText>
                </Button>
              </>
            ) : (
              <Button testID="chat.rewind.confirm" size="sm" isDisabled={!reachable || loading} onPress={() => { onConfirm('conversation'); }}>
                <ButtonText>Rewind</ButtonText>
              </Button>
            )}
            <Button testID="chat.rewind.cancel" size="sm" variant="outline" onPress={onCancel}>
              <ButtonText>Cancel</ButtonText>
            </Button>
          </VStack>
        </ModalFooter>
      </ModalContent>
    </Modal>
  );
}
