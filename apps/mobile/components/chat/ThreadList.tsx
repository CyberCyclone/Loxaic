import { useState } from 'react';
import { FlatList } from 'react-native';
import { Plus, GitFork, Pencil, Download, Trash2, Users } from 'lucide-react-native';
import { Box } from '@/components/ui/box';
import { HStack } from '@/components/ui/hstack';
import { VStack } from '@/components/ui/vstack';
import { Text } from '@/components/ui/text';
import { Input, InputField } from '@/components/ui/input';
import { Pressable } from '@/components/ui/pressable';
import { Icon } from '@/components/ui/icon';
import { Badge, BadgeText } from '@/components/ui/badge';
import {
  Actionsheet,
  ActionsheetBackdrop,
  ActionsheetContent,
  ActionsheetDragIndicator,
  ActionsheetDragIndicatorWrapper,
  ActionsheetItem,
  ActionsheetItemText,
  ActionsheetIcon,
} from '@/components/ui/actionsheet';
import { isOwner, type Conversation } from '@/lib/types';
import { isServerConvId } from '@/lib/streamMessages';
import type { RowRunBadge } from '@/lib/runWatch';
import { useServerReachable } from '@/lib/connection';
import { DisconnectedNote } from '@/components/shell/DisconnectedNote';
import { SHEET_EXIT_MS } from '@/lib/sheetExit';

/** The button in the header's corner. Defaults to "new chat"; a routine has no
 * such thing, so it offers "Run now" in the same place instead. */
export interface ThreadListNewAction {
  icon: React.ComponentProps<typeof Icon>['as'];
  testID: string;
  label: string;
  onPress: () => void;
  disabled?: boolean;
}

interface ThreadListProps {
  title: string;
  conversations: Conversation[];
  activeId: string | null;
  onSelect: (id: string) => void;
  onNewChat?: () => void;
  /** Replaces the new-chat button entirely — same slot, same corner. */
  newAction?: ThreadListNewAction;
  /** Omitted where forking is meaningless: a routine's chats are a record of
   * what it ran, and a fork of one belongs to no routine. */
  onFork?: (id: string) => void;
  /** Opens the rename dialog for a row, carrying the name it opened on. Omitted
   * where the title is not the user's to choose — a routine names its own chats
   * after itself. The dialog belongs to the screen, not this list: it is the
   * same one the thread's ⋮ menu opens, and overlays never stack, so one owner
   * has to decide what closes before it opens (see `DeleteConversationModal`). */
  onRequestRename?: (id: string, title: string) => void;
  onDelete: (id: string) => void;
  /** Opens the share sheet. Omitted on surfaces that don't support sharing. */
  onShare?: (id: string) => void;
  /**
   * How a row reads, where its own title does not distinguish it.
   *
   * A routine's chats are all named after the routine, which is also this
   * panel's own heading — so every row read identically and there was nothing
   * to pick between them. `title` replaces the row's title (the run's time)
   * and `badge` replaces the kind badge (its status).
   */
  rowMeta?: (c: Conversation) => { title?: string; badge: string | null; danger?: boolean; time: string } | null;
  /**
   * Which rows have a run going, and what it is doing (#282).
   *
   * A dot and a word (Running, Queued · #2, Awaiting approval…) beside the
   * row, from the run registry through the socket's liveness watch — so a
   * row says "Running" for a routine that fired, another device's send, or a
   * run this device started and switched away from. While a row has one it
   * takes the kind badge's slot: the panel is 280px wide, already carries a
   * share badge, and "chat" says less than "Running" does. `rowMeta`'s own
   * badge (a routine run's recorded status) yields to it while the run is
   * going and returns when it ends.
   */
  runStatus?: Partial<Record<string, RowRunBadge>>;
  /**
   * Which rows have activity this reader has not looked at.
   *
   * A dot on the row's title, from `conversations.unread` — the server compares
   * its `activity_at` against this reader's own mark, so a shared thread reads
   * differently per person. Deliberately not a count: there is no per-message
   * read state in Loxaic. Omitted on a server too old to answer, which shows no
   * dot rather than pretending nothing is unread.
   */
  unread?: Partial<Record<string, boolean>>;
}

// Web's thread-row actions only appear on hover, which the design's own
// mobile breakpoint just hides entirely — there's no working touch fallback
// to port. Long-press → Actionsheet is the natural replacement.
export function ThreadList({
  title,
  conversations,
  activeId,
  onSelect,
  onNewChat,
  newAction,
  onFork,
  onRequestRename,
  onDelete,
  onShare,
  rowMeta,
  runStatus,
  unread,
}: ThreadListProps) {
  const [search, setSearch] = useState('');
  const [actionsFor, setActionsFor] = useState<Conversation | null>(null);
  // Share, Delete and Rename are requests; Fork only changes this device.
  const reachable = useServerReachable();
  const filtered = conversations.filter((c) =>
    c.title.toLowerCase().includes(search.toLowerCase()),
  );

  return (
    <VStack className="h-full w-[280px] border-r border-border bg-background">
      <HStack testID="threadList.header" className="shrink-0 items-center justify-between px-3 py-3">
        <Text size="sm" className="font-semibold text-foreground">
          {title}
        </Text>
        <Pressable
          testID={newAction?.testID ?? 'threadList.newChat'}
          accessibilityLabel={newAction?.label ?? 'New chat'}
          onPress={newAction?.onPress ?? onNewChat}
          disabled={newAction?.disabled}
          className={`rounded-sm p-1 web:hover:bg-muted/50 ${newAction?.disabled ? 'opacity-40' : ''}`}
        >
          <Icon as={newAction?.icon ?? Plus} size="sm" className="text-foreground" />
        </Pressable>
      </HStack>

      {/* shrink-0 here and on the header, flex:1 + minHeight:0 on the list:
          gluestack's min-h-0 otherwise lets a long list squeeze these rows to
          nothing and draw over them. */}
      <Box className="shrink-0 px-3 pb-2">
        <Input className="border-border bg-card">
          <InputField testID="threadList.search" placeholder="Search..." value={search} onChangeText={setSearch} />
        </Input>
      </Box>

      <FlatList
        data={filtered}
        keyExtractor={(c) => c.id}
        style={{ flex: 1, minHeight: 0 }}
        // A thread answers the first tap while the keyboard is up — after a
        // search, or with the composer focused behind the list on a phone.
        // Without this the first tap only closed the keyboard.
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={{ paddingHorizontal: 8, paddingBottom: 8 }}
        renderItem={({ item }) => {
          // Read once: a row's badge, if it has one.
          const run = runStatus?.[item.id];
          return (
          <Pressable
            testID={`threadList.item.${item.id}`}
            onPress={() => { onSelect(item.id); }}
            onLongPress={() => { setActionsFor(item); }}
            className={`mb-1 rounded-md p-2.5 ${
              activeId === item.id ? 'bg-muted' : 'web:hover:bg-muted/40'
            }`}
          >
            <HStack space="xs" className="items-center">
              {/* The unread dot. Its own testID beside the title's, because on
                  native a container's text cannot be matched and the dot is the
                  only thing a spec can assert about "has news". */}
              {unread?.[item.id] === true && (
                <Box
                  testID={`threadList.unread.${item.id}`}
                  accessibilityLabel="Unread"
                  className="h-2 w-2 rounded-full bg-primary"
                />
              )}
              {/* Its own testID: on native a container's text cannot be matched,
                  and a rename is exactly the change a spec has to read from the
                  row rather than infer from it being there. */}
              <Text
                testID={`threadList.item.${item.id}.title`}
                size="sm"
                className="min-w-0 shrink font-medium text-foreground"
                numberOfLines={1}
              >
                {rowMeta?.(item)?.title ?? item.title}
              </Text>
            </HStack>
            <HStack space="xs" className="mt-1 items-center">
              {run && (
                <HStack
                  // The state is part of the id, so a spec can wait for the
                  // exact state on the exact row on every platform — a text
                  // probe would match the open run's own header on native,
                  // where a container's text is not searchable.
                  testID={`threadList.run.${item.id}.${run.state}`}
                  space="xs"
                  accessibilityLabel={`Run status: ${run.label}`}
                  className="items-center rounded-full bg-muted px-1.5 py-0.5"
                >
                  <Box className={`h-1.5 w-1.5 rounded-full ${run.dot}`} />
                  <Text
                    // The words, for a spec to read: on native the badge's
                    // own text is not searchable from its container.
                    testID={`threadList.run.${item.id}.${run.state}.label`}
                    size="2xs"
                    className="text-muted-foreground"
                  >
                    {run.label}
                  </Text>
                </HStack>
              )}
              {(() => {
                const meta = rowMeta?.(item);
                if (!meta) {
                  // No run-state badge of its own: the kind badge stands,
                  // unless the live run badge above already replaced it.
                  if (run) return null;
                  return (
                    <Badge variant="outline" className="border-border">
                      <BadgeText className="text-2xs normal-case">{item.kind}</BadgeText>
                    </Badge>
                  );
                }
                // A routine row: its recorded run status yields to the live
                // one while the run is going (they can disagree — the record
                // only refreshes on a list fetch). A null badge is a status
                // the screen knows to be out of date: nothing is better.
                if (run || meta.badge === null) return null;
                return (
                  <Badge
                    testID={`threadList.status.${item.id}`}
                    variant={meta.danger ? 'destructive' : 'outline'}
                    className={meta.danger ? '' : 'border-border'}
                  >
                    {/* Its own testID: on native a container's text cannot
                        be read, and what the status *says* is the point. */}
                    <BadgeText testID={`threadList.status.${item.id}.label`} className="text-2xs normal-case">
                      {meta.badge}
                    </BadgeText>
                  </Badge>
                );
              })()}
              {/* Someone else's conversation, shared with this user. The role
                  matters as much as the fact: a viewer's composer is disabled,
                  so saying which they hold explains the difference before they
                  hit it. */}
              {!isOwner(item) && (
                <Badge
                  testID={`threadList.shared.${item.id}`}
                  variant="outline"
                  className="border-primary"
                >
                  <BadgeText className="text-2xs normal-case text-primary">
                    {item.role === 'editor' ? 'shared · can edit' : 'shared · view only'}
                  </BadgeText>
                </Badge>
              )}
              <Text size="2xs" className="text-muted-foreground">
                {rowMeta?.(item)?.time ?? item.time}
              </Text>
            </HStack>
          </Pressable>
          );
        }}
      />

      <Actionsheet isOpen={!!actionsFor} onClose={() => { setActionsFor(null); }}>
        <ActionsheetBackdrop />
        <ActionsheetContent testID="threadList.actions">
          <ActionsheetDragIndicatorWrapper>
            <ActionsheetDragIndicator />
          </ActionsheetDragIndicatorWrapper>
          {actionsFor && (
            <>
              {onFork && (
                <ActionsheetItem
                  onPress={() => {
                    onFork(actionsFor.id);
                    setActionsFor(null);
                  }}
                >
                  <ActionsheetIcon as={GitFork} />
                  <ActionsheetItemText>Fork conversation</ActionsheetItemText>
                </ActionsheetItem>
              )}
              {onShare && isOwner(actionsFor) && (
                <ActionsheetItem
                  testID="threadList.share"
                  isDisabled={!reachable}
                  onPress={() => {
                    onShare(actionsFor.id);
                    setActionsFor(null);
                  }}
                >
                  <ActionsheetIcon as={Users} />
                  <ActionsheetItemText>Share…</ActionsheetItemText>
                </ActionsheetItem>
              )}
              {/* Rename and Delete are owner actions, like Share. The server
                  refuses both for anyone else, so offering them to a guest
                  only produced a change that silently reverted on the next
                  load. Rename hands off to the screen's dialog rather than
                  opening one here: overlays never stack, and it is the same
                  dialog the thread's ⋮ menu opens. */}
              {onRequestRename && isOwner(actionsFor) && (
                <ActionsheetItem
                  testID="threadList.rename"
                  // Like Share and Delete, Rename needs the server for a row
                  // that has one. A row that does not — created offline, or a
                  // fork — carries its rename locally, so it stays enabled.
                  isDisabled={!reachable && isServerConvId(actionsFor.id)}
                  onPress={() => {
                    const row = actionsFor;
                    setActionsFor(null);
                    // After the sheet has begun to leave, or iOS never
                    // presents what replaces it.
                    setTimeout(() => { onRequestRename(row.id, row.title); }, SHEET_EXIT_MS);
                  }}
                >
                  <ActionsheetIcon as={Pencil} />
                  <ActionsheetItemText>Rename</ActionsheetItemText>
                </ActionsheetItem>
              )}
              <ActionsheetItem
                onPress={() => {
                  setActionsFor(null);
                }}
              >
                <ActionsheetIcon as={Download} />
                <ActionsheetItemText>Export as Markdown</ActionsheetItemText>
              </ActionsheetItem>
              {isOwner(actionsFor) && (
                <ActionsheetItem
                  testID="threadList.delete"
                  isDisabled={!reachable}
                  onPress={() => {
                    // Confirmed by the caller, not here: the sheet and the
                    // header menu open the same dialog, so there is one place
                    // that words what deleting does on this deployment.
                    onDelete(actionsFor.id);
                    setActionsFor(null);
                  }}
                >
                  <ActionsheetIcon as={Trash2} className="text-destructive" />
                  <ActionsheetItemText className="text-destructive">Delete</ActionsheetItemText>
                </ActionsheetItem>
              )}
              <DisconnectedNote testID="threadList.disconnected" what="share, rename or delete it" className="px-3 pb-2" />
            </>
          )}
        </ActionsheetContent>
      </Actionsheet>
    </VStack>
  );
}
