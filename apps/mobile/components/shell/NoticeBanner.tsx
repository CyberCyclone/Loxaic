import { Pressable } from '@/components/ui/pressable';
import { Box } from '@/components/ui/box';
import { HStack } from '@/components/ui/hstack';
import { Text } from '@/components/ui/text';
import { NOTICE_TITLE, noticeBody, type Notice } from '@/lib/notificationCore';

/**
 * The in-app half of a notification: a line at the top of the app saying a run
 * finished, or that a run is waiting on an answer, and opening its thread on a
 * tap.
 *
 * Deliberately not a toast. A toast is muted, sits at the bottom, says one
 * sentence and goes away in 2.5 s — right for "that was refused", wrong for
 * "the chat you left ten minutes ago has finished and here is which one". It
 * carries its own title, its body and a tap target, and the shell owns it
 * rather than a screen, so it appears whichever screen raised it.
 *
 * The words come from `lib/notificationCore.ts`, which is pure and tested.
 */
export function NoticeBanner({
  notice,
  onOpen,
  onDismiss,
}: {
  notice: Notice;
  onOpen: (notice: Notice) => void;
  onDismiss: () => void;
}) {
  const body = noticeBody(notice);
  return (
    <Pressable
      testID="shell.notice"
      onPress={() => { onOpen(notice); }}
      // A question is the one thing worth colouring: it is waiting on a person,
      // and a finished chat is merely news. Semantic tokens only.
      className={
        notice.trigger === 'needs_you'
          ? 'flex-row items-center gap-2 border-b border-warning bg-warning/10 px-3 py-2'
          : 'flex-row items-center gap-2 border-b border-border bg-muted px-3 py-2'
      }
    >
      <Box className={notice.trigger === 'needs_you' ? 'h-2 w-2 rounded-full bg-warning' : 'h-2 w-2 rounded-full bg-primary'} />
      <HStack space="xs" className="min-w-0 flex-1 items-center">
        <Text size="xs" className="shrink-0 font-medium text-foreground">
          {NOTICE_TITLE[notice.trigger]}
        </Text>
        <Text size="xs" className="min-w-0 shrink text-muted-foreground" numberOfLines={1}>
          {body ?? notice.conversationTitle}
        </Text>
      </HStack>
      {/* Dismissing must not also open the thread: the tap target is the banner
          itself, so this stops the press from reaching it. */}
      <Pressable
        testID="shell.notice.dismiss"
        onPress={(event) => {
          event.stopPropagation();
          onDismiss();
        }}
        accessibilityLabel="Dismiss"
        className="shrink-0 px-1"
      >
        <Text size="xs" className="text-muted-foreground">
          ✕
        </Text>
      </Pressable>
    </Pressable>
  );
}
