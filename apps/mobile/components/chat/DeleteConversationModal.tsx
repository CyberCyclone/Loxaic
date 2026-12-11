import { useEffect, useState } from 'react';
import { TriangleAlert } from 'lucide-react-native';
import { getConversationFolder } from '@loxaic/api-client';
import {
  Modal,
  ModalBackdrop,
  ModalContent,
  ModalHeader,
  ModalBody,
  ModalFooter,
} from '@/components/ui/modal';
import { HStack } from '@/components/ui/hstack';
import { VStack } from '@/components/ui/vstack';
import { Text } from '@/components/ui/text';
import { Heading } from '@/components/ui/heading';
import { Button, ButtonText } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { useServerReachable } from '@/lib/connection';
import { DisconnectedNote } from '@/components/shell/DisconnectedNote';
import { WarningConfirmModal } from '@/components/sandbox/WarningConfirmModal';
import {
  deleteConversationMessage,
  folderChoice,
  offersRemovalBelow,
  type FolderAnswer,
  type WorkspaceKind,
} from '@/lib/deleteMessage';

interface DeleteConversationModalProps {
  /** The conversation being deleted, or null when the dialog is closed. */
  title: string | null;
  area: 'chat' | 'agent';
  /** The conversation's own workspace kind — what decides whether deleting
   * takes its files with it. */
  workspaceKind?: WorkspaceKind;
  /**
   * The server id of a run whose folder Loxaic made on the person's machine
   * (`madeFolder`): the dialog asks the server about that folder and offers
   * to remove it too. Absent for everything else.
   */
  folderOf?: string | null;
  /**
   * How long this deployment keeps a deleted conversation for an admin to
   * audit, from `/v1/config`; null means deleting erases it. Undefined while
   * the config is still loading, which is deliberately *not* rendered as
   * "erased" — see below.
   */
  retentionDays: number | null | undefined;
  onConfirm: (opts: { removeFolder: boolean }) => void;
  onCancel: () => void;
}

/**
 * The one confirm dialog for deleting a conversation, opened from both the
 * header's ⋮ menu and the thread list's Delete.
 *
 * One component rather than two call sites composing the same strings, because
 * the sentence depends on a server setting — and two copies of that sentence
 * is how one of them ends up describing a policy the deployment stopped having.
 */
export function DeleteConversationModal({
  title,
  area,
  workspaceKind,
  folderOf,
  retentionDays,
  onConfirm,
  onCancel,
}: DeleteConversationModalProps) {
  const open = title !== null;
  const asking = open && typeof folderOf === 'string';
  const answer = useFolderAnswer(asking ? folderOf : null);
  const reachable = useServerReachable();
  const prefix = `${area}.deleteConfirm`;

  if (!asking) {
    return (
      <WarningConfirmModal
        open={open}
        title={area === 'agent' ? 'Delete this run?' : 'Delete this chat?'}
        message={deleteConversationMessage(title ?? '', area, retentionDays, workspaceKind)}
        confirmLabel="Delete"
        testIDPrefix={prefix}
        onConfirm={() => { onConfirm({ removeFolder: false }); }}
        onCancel={onCancel}
      />
    );
  }

  const choice = folderChoice(answer);
  const noun = answer !== null && typeof answer === 'object' && answer.kind === 'worktree' ? 'worktree' : 'folder';
  return (
    <Modal isOpen onClose={onCancel} size="sm">
      <ModalBackdrop />
      <ModalContent testID={`${prefix}.dialog`} className="max-h-[85%]">
        <ModalHeader>
          <HStack space="sm" className="items-center">
            <Icon as={TriangleAlert} size="sm" className="text-destructive" />
            <Heading size="sm">{area === 'agent' ? 'Delete this run?' : 'Delete this chat?'}</Heading>
          </HStack>
        </ModalHeader>
        <ModalBody scrollEnabled>
          <VStack space="sm">
            <Text size="sm" className="text-foreground">
              {deleteConversationMessage(title, area, retentionDays, workspaceKind, offersRemovalBelow(answer))}
            </Text>
            {choice.note !== null && (
              <Text testID={`${prefix}.folderNote`} size="sm" className="text-muted-foreground">
                {choice.note}
              </Text>
            )}
            <DisconnectedNote testID={`${prefix}.disconnected`} what="do this" />
          </VStack>
        </ModalBody>
        <ModalFooter>
          <VStack space="sm" className="w-full">
            {choice.offerRemove && (
              <Button
                testID={`${prefix}.removeFolder`}
                size="sm"
                className="bg-destructive"
                isDisabled={!reachable}
                onPress={() => { onConfirm({ removeFolder: true }); }}
              >
                <ButtonText className="text-destructive-foreground">{choice.removeLabel}</ButtonText>
              </Button>
            )}
            <Button
              testID={`${prefix}.confirm`}
              size="sm"
              variant={choice.offerRemove ? 'outline' : 'default'}
              className={choice.offerRemove ? undefined : 'bg-destructive'}
              isDisabled={!reachable}
              onPress={() => { onConfirm({ removeFolder: false }); }}
            >
              <ButtonText className={choice.offerRemove ? undefined : 'text-destructive-foreground'}>
                {choice.offerRemove ? `Delete the run, keep its ${noun}` : 'Delete'}
              </ButtonText>
            </Button>
            <Button testID={`${prefix}.cancel`} size="sm" variant="outline" onPress={onCancel}>
              <ButtonText>Cancel</ButtonText>
            </Button>
          </VStack>
        </ModalFooter>
      </ModalContent>
    </Modal>
  );
}

/** The server's answer about a run's folder, asked each time the dialog opens
 * for it; an answer for a run no longer asked about is dropped. */
function useFolderAnswer(conversationId: string | null): FolderAnswer {
  const [answer, setAnswer] = useState<{ id: string; value: FolderAnswer } | null>(null);
  useEffect(() => {
    if (conversationId === null) return;
    let current = true;
    setAnswer({ id: conversationId, value: 'checking' });
    getConversationFolder(conversationId).then(
      (value) => { if (current) setAnswer({ id: conversationId, value }); },
      () => { if (current) setAnswer({ id: conversationId, value: 'failed' }); },
    );
    return () => { current = false; };
  }, [conversationId]);
  return answer !== null && answer.id === conversationId ? answer.value : 'checking';
}
