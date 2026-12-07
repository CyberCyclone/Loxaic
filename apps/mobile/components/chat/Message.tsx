import { memo, useState } from 'react';
import { AlertCircle, Copy, GitFork, Play, RefreshCw, Square, Undo2 } from 'lucide-react-native';
import * as Clipboard from 'expo-clipboard';
import { attachmentClass, attachmentUrl, CHECKIN_ANSWER_NUDGE } from '@loxaic/api-client';
import { Box } from '@/components/ui/box';
import { HStack } from '@/components/ui/hstack';
import { VStack } from '@/components/ui/vstack';
import { Text } from '@/components/ui/text';
import { Pressable } from '@/components/ui/pressable';
import { Icon } from '@/components/ui/icon';
import { Markdown } from '@/components/markdown/Markdown';
import { ThinkingBlock } from './ThinkingBlock';
import { ToolOrPlanCard } from './PlanCard';
import { LiveElapsed } from './LiveElapsed';
import { CompactionCard } from './CompactionCard';
import { AttachmentThumbs } from './AttachmentThumbs';
import { ImageViewer } from '@/components/viewer/ImageViewer';
import { DocumentPreview } from '@/components/viewer/DocumentPreview';
import { useSession } from '@/lib/session';
import { promptReuse } from '@/lib/usage';
import { describeMtpAcceptance } from '@/lib/mtp';
import { answerNowNotice } from '@/lib/checkinNotice';
import { progressNoteView } from '@/lib/progressReview';
import { instructionsUpdateLine } from '@/lib/projectInstructions';
import { COMPACTION_CONTINUE_NUDGE, PLAN_REQUIRED_NUDGE, RUN_CONTINUE_NUDGE } from '@loxaic/types';
import { CONTEXT_OVERFLOW_HINT } from '@/lib/rewind';
import type { Message as MessageType } from '@/lib/types';
import type { LiveCompaction } from './compactionState';
import { displayModelRef } from '@loxaic/types';

interface MessageProps {
  msg: MessageType;
  onFork?: () => void;
  /** True while this message's reasoning is still actively streaming in. */
  liveThinking?: boolean;
  /** Epoch ms the response started at — set only while this message is the one still in flight. */
  elapsedSince?: number | null;
  /** True for the newest message in the thread. Only it carries standing
   * notices about the conversation's current state. */
  isNewest?: boolean;
  /** A summary message still being made: what its card shows as it works. */
  liveCompaction?: LiveCompaction | null;
  /** Rewind to this message (#166). Given only for a message someone typed,
   * to someone who can send here, while nothing is running — so its absence
   * is the rule, decided by the list (lib/rewind.ts). Stable across renders,
   * and handed the message's id, so the memo below holds. */
  onRewind?: (messageId: string) => void;
  /** Answer the newest message again, on this reply only. */
  onRetry?: () => void;
  /** Pick this failed reply up where it stopped, keeping its steps. */
  onContinue?: () => void;
  /** On a reply that could not fit: put its message back to edit. */
  onEdit?: () => void;
  /** A progress note whose review card, above it in the thread, already says
   * what the run was told: the note shows the reviewer's reason alone. */
  noteOnCard?: boolean;
}

/** "photo.png" when the server knew a name, "An image"/"A file" when it didn't
 * — a bare ref would mean nothing to anyone. */
function describeOmitted(a: { mime: string; name?: string }): string {
  if (a.name) return `"${a.name}"`;
  return attachmentClass(a.mime) === 'image' ? 'An image' : 'A file';
}

/** Names every dropped file, capped so a pathological thread can't turn the
 * notice into a wall of text. */
function listOmitted(atts: { mime: string; name?: string }[], max = 4): string {
  const shown = atts.slice(0, max).map(describeOmitted).join(', ');
  const rest = atts.length - max;
  return rest > 0 ? `${shown} and ${String(rest)} more` : shown;
}

function MessageInner({ msg, onFork, liveThinking, elapsedSince, isNewest, liveCompaction, onRewind, onRetry, onContinue, onEdit, noteOnCard }: MessageProps) {
  // Hoisted above the summary early-return below: hooks can't be called
  // conditionally, and a summary card renders no attachments anyway.
  const { token, user } = useSession();
  const [viewerUri, setViewerUri] = useState<string | null>(null);
  const [previewAtt, setPreviewAtt] = useState<NonNullable<MessageType['attachments']>[number] | null>(null);
  const reuse = msg.usage ? promptReuse(msg.usage) : null;
  const mtp = msg.usage ? describeMtpAcceptance(msg.usage.draftTokens, msg.usage.draftAcceptedTokens) : null;
  const omitted = msg.usage?.omittedAttachments ?? [];
  const progressNote = msg.role === 'user' ? progressNoteView(msg) : null;

  // A compaction summary isn't a conversational turn from either party — it
  // renders as a divider card, not a bubble, and skips everything below
  // (avatar, usage row, copy/fork actions) that assumes one.
  if (msg.role === 'summary') {
    return (
      <CompactionCard
        id={msg.id}
        stats={msg.compaction}
        summaryText={msg.text || undefined}
        failed={msg.error}
        errorText={msg.errorText}
        stopped={msg.stopped}
        live={liveCompaction}
      />
    );
  }

  // What a progress review wrote into the run: the reviewer's reason, and
  // whether the run was told to change approach or to answer, unless the
  // review's card above already says which. Persisted as a user row so the
  // next turn replays it, but nobody typed it.
  if (progressNote) {
    return (
      <VStack testID="progress.note" className="items-center px-4 py-2">
        <Text testID="progress.note.reason" size="xs" className="text-center italic text-muted-foreground">
          {progressNote.reason}
        </Text>
        {noteOnCard ? null : (
          <Text testID="progress.note.outcome" size="2xs" className="text-center text-muted-foreground">
            {progressNote.outcome}
          </Text>
        )}
      </VStack>
    );
  }

  // The instruction the server wrote when an old step check-in was answered
  // with "answer now" (check-ins are gone; their rows stay). It is stored as
  // a user message because that is what replays identically into the next
  // prompt (see engine.ts) — but nobody typed it, so
  // rendering it as the user's own words would be a small lie in the
  // transcript, and a confusing one: it reads as the user interrupting.
  //
  // Matched on the exact exported text, since `origin` is "server" on every
  // row and so tells nothing apart. Someone could type this sentence
  // verbatim; if they ever do, their message renders as this notice, which is
  // cosmetic and beats the reverse.
  //
  // Who it is attributed to decides the wording — see lib/checkinNotice.ts.
  // It used to say "You asked" unconditionally, including when the check-in
  // had simply timed out with nobody there.
  if (msg.role === 'user' && msg.text === CHECKIN_ANSWER_NUDGE) {
    return (
      <Box testID="chat.message.checkinNudge" className="px-4 py-2">
        <Text size="xs" className="text-center italic text-muted-foreground">
          {answerNowNotice(msg.authorUserId, user?.id)}
        </Text>
      </Box>
    );
  }

  // The server's one reminder, in planning mode, that a turn ends in a plan or
  // questions (#199). Nobody typed it, so it is not a bubble.
  if (msg.role === 'user' && msg.text === PLAN_REQUIRED_NUDGE) {
    return (
      <Box testID="chat.message.planNudge" className="px-4 py-2">
        <Text size="xs" className="text-center italic text-muted-foreground">
          Asked the agent to finish with a plan or questions
        </Text>
      </Box>
    );
  }

  // Written by the server after a compaction in the middle of a run, so the
  // agent carries on from the summary (compactWithinRun). Nobody typed it.
  // The testID is on the Text: XCUITest does not expose a plain container
  // view's identifier.
  if (msg.role === 'user' && msg.text === COMPACTION_CONTINUE_NUDGE) {
    return (
      <Box className="px-4 py-2">
        <Text testID="chat.message.compactionNudge" size="xs" className="text-center italic text-muted-foreground">
          Compacted mid-reply — carrying on from the summary
        </Text>
      </Box>
    );
  }

  // Written by the server when someone pressed Continue under a failed reply
  // (conversations/continue.ts). Nobody typed it: the note has no author, so
  // the same words typed by a person stay their message.
  if (msg.role === 'user' && msg.text === RUN_CONTINUE_NUDGE && msg.authorUserId === null) {
    return (
      <Box className="px-4 py-2">
        <Text testID={`chat.message.continueNudge.${msg.id ?? ''}`} size="xs" className="text-center italic text-muted-foreground">
          Continued from where the reply stopped
        </Text>
      </Box>
    );
  }

  const isUser = msg.role === 'user';

  return (
    <>
      {/* Loxaic's, not the user's: the project's instructions changed before
          this run, and the agent was given the change ahead of this message. */}
      {isUser && msg.instructionsUpdate && (
        <Box className="px-4 pt-2">
          {/* The testID is on the Text, an assertion anchor: XCUITest does not
              expose a plain container view's identifier. */}
          <Text testID="chat.message.instructionsUpdate" size="xs" className="text-center italic text-muted-foreground">
            {instructionsUpdateLine(msg.instructionsUpdate)}
          </Text>
        </Box>
      )}
      {/* Loxaic's too: the skills changed since the model was last told, and it
          was given the change ahead of this message (#283). */}
      {isUser && msg.skillsUpdate && (
        <Box className="px-4 pt-2">
          <Text testID="chat.message.skillsUpdate" size="xs" className="text-center italic text-muted-foreground">
            {msg.skillsUpdate.summary}
          </Text>
        </Box>
      )}
      {/* A sub-agent's task. It is a user turn to the model, but no person
          typed it — the agent that started the sub-agent did — and drawn as
          the reader's own message it would say they had. */}
      {isUser && msg.fromAgent && (
        <Box className="px-4 pt-2">
          <Text testID="chat.message.fromAgent" size="xs" className="text-center italic text-muted-foreground">
            The task the agent gave this sub-agent
          </Text>
        </Box>
      )}
      <Box
        testID={`chat.message.${msg.role}`}
        className={`px-4 py-2 ${isUser ? 'bg-primary-tint' : ''}`}
      >
        <HStack space="sm" className="items-start">
          <Box
            className={`h-6 w-6 items-center justify-center rounded-full ${
              isUser ? 'bg-primary' : 'bg-muted'
            }`}
          >
            <Text size="xs" className={isUser ? 'text-primary-foreground' : 'text-foreground'}>
              {isUser ? (msg.fromAgent ? 'A' : 'U') : 'S'}
            </Text>
          </Box>
          <VStack className="flex-1 pl-0" space="xs">
            <HStack space="xs" className="items-center">
              {/* The skill this message ran: its instructions went to the
                  model ahead of the text, so the text alone is not all it was
                  given. */}
              {isUser && msg.skill && (
                <Box className="rounded-sm border border-border px-1.5 py-0.5">
                  <Text testID="chat.message.skill" size="2xs" className="text-muted-foreground">
                    {`Skill: ${msg.skill.name}${msg.skill.source === 'user' ? ' (yours)' : msg.skill.source === 'workspace' ? ' (workspace)' : ''}`}
                  </Text>
                </Box>
              )}
              {!isUser && msg.model && (
                // The reference with its provider prefix stripped. The slug is
                // an internal identifier the user never chose, and this line
                // is read most often on old messages — including ones whose
                // provider has since been removed.
                <Text size="xs" className="text-muted-foreground">
                  {displayModelRef(msg.model)}
                </Text>
              )}
            </HStack>

            {msg.thinking && <ThinkingBlock text={msg.thinking} live={liveThinking} since={elapsedSince} />}
            {msg.tools?.map((tool, i) => <ToolOrPlanCard key={i} tool={tool} />)}
            {isUser && !!msg.attachments?.length && (
              <AttachmentThumbs
                attachments={msg.attachments}
                token={token}
                onPress={(att) => {
                  if (attachmentClass(att.mime) === 'image') {
                    setViewerUri(att.localUri ?? (att.ref && token ? attachmentUrl(att.ref, token) : undefined) ?? null);
                  } else {
                    setPreviewAtt(att);
                  }
                }}
              />
            )}
            {msg.error ? (
              <VStack space="xs">
                {/* Whatever streamed before the failure is still real output,
                    so it stays readable above the reason rather than being
                    replaced by it. */}
                {!!msg.text && <Markdown text={msg.text} />}
                <HStack space="xs" className="items-start">
                  <Icon as={AlertCircle} size="xs" className="mt-0.5 text-destructive" />
                  {/* The fallback is for rows that predate the stored reason.
                      It deliberately guesses at nothing: an invented cause is
                      worse than admitting we were not told one. Plain Text,
                      never Markdown: the reason is an upstream error body,
                      stored and shown to every reader of the thread (see the
                      server's streams/error-text.ts). */}
                  <Text testID="chat.message.error" className="flex-1 text-destructive">
                    {msg.errorText ?? 'This response failed.'}
                  </Text>
                </HStack>
                {msg.errorCode === 'context_overflow' && (
                  <Text testID="chat.message.contextHint" size="xs" className="text-muted-foreground">
                    {CONTEXT_OVERFLOW_HINT}
                  </Text>
                )}
                {onEdit && (
                  // Too long for the model: the way out is a shorter message,
                  // so it goes back to the composer (#166).
                  <Pressable
                    testID="chat.message.editMessage"
                    onPress={onEdit}
                    className="flex-row items-center gap-1 self-start rounded-sm border border-border px-2 py-1 web:hover:bg-muted/50"
                  >
                    <Icon as={Undo2} size="xs" className="text-foreground" />
                    <Text size="xs" className="text-foreground">
                      Edit message
                    </Text>
                  </Pressable>
                )}
              </VStack>
            ) : isUser ? (
              // User bubbles stay plain: someone typing a literal `*` or `#`
              // should see exactly what they typed.
              <Text className="text-card-foreground">{msg.text}</Text>
            ) : (
              <Markdown text={msg.text} />
            )}

            {!isUser && msg.stopped && (
              <HStack space="xs" className="items-center pt-1">
                <Icon as={Square} size="xs" className="text-muted-foreground" />
                <Text size="xs" className="text-muted-foreground">
                  Stopped
                </Text>
              </HStack>
            )}

            {/* While reasoning is live, ThinkingBlock already shows this same
                elapsed readout next to its spinner — this row is for the
                phase after that (generating the answer text, before usage
                lands), where nothing else on screen is showing it. */}
            {!isUser && !msg.usage && !!elapsedSince && !liveThinking && (
              <HStack space="xs" className="items-center pt-1">
                <Box className="h-1.5 w-1.5 rounded-full bg-primary" />
                <LiveElapsed since={elapsedSince} testID="chat.message.elapsed" />
              </HStack>
            )}

            {!isUser && msg.usage && (
              <HStack space="md" className="flex-wrap pt-1">
                {!!msg.usage.totalMs && (
                  <Text size="xs" className="text-muted-foreground">
                    {(msg.usage.totalMs / 1000).toFixed(1)}s
                  </Text>
                )}
                {msg.usage.promptTps != null ? (
                  <Text testID="chat.usage.promptRate" size="xs" className="text-muted-foreground">
                    {Math.round(msg.usage.promptTps)} tok/s prompt
                  </Text>
                ) : msg.usage.ttftMs != null ? (
                  // No prompt rate to show: the backend didn't say how many
                  // prompt tokens it actually evaluated, and dividing the whole
                  // prompt by TTFT is not a speed once any of it was cached.
                  <Text testID="chat.usage.promptCost" size="xs" className="text-muted-foreground">
                    {(msg.usage.ttftMs / 1000).toFixed(1)}s prompt
                  </Text>
                ) : null}
                {msg.usage.tps > 0 && (
                  <Text size="xs" className="text-muted-foreground">
                    {Math.round(msg.usage.tps)} tok/s gen
                  </Text>
                )}
                <Text size="xs" className="text-muted-foreground">
                  {msg.usage.in.toLocaleString()} in
                </Text>
                <Text size="xs" className="text-muted-foreground">
                  {msg.usage.out.toLocaleString()} out
                </Text>
                {reuse && (
                  <Text testID="chat.usage.reuse" size="xs" className="text-muted-foreground">
                    {reuse.pct}% {reuse.measured ? 'cached' : 'reused'}
                  </Text>
                )}
                {mtp && (
                  // How many of the tokens an MTP head guessed the model kept.
                  <Text testID="chat.usage.mtp" size="xs" className="text-muted-foreground">
                    {mtp}
                  </Text>
                )}
              </HStack>
            )}

            {!isUser && isNewest && omitted.length > 0 && (
              // Next to the answer it explains, rather than on the thumbnail
              // upstream: the moment it matters is when a reply looks like it
              // ignored a file. The transcript still shows the attachment,
              // because it was genuinely sent — the model just couldn't be
              // given it.
              //
              // Newest message only. Being over budget is a standing condition,
              // re-derived over the whole replay every turn, so rendering it
              // per-message would staple the same sentence to every subsequent
              // reply — including ones the user attached nothing to.
              <Box
                testID="chat.usage.omittedAttachments"
                className="mt-1 rounded-md border border-border bg-muted/30 px-2.5 py-1.5"
              >
                <Text size="2xs" className="text-muted-foreground">
                  {/* Every file is named. "2 attachments weren't sent" leaves
                      the user unable to tell whether it dropped the
                      spreadsheet that mattered or the screenshot that didn't —
                      no better off than silence. */}
                  {omitted.length === 1
                    ? `${describeOmitted(omitted[0])} wasn't sent to the model: this conversation has more attachments than fit in its context.`
                    : `${String(omitted.length)} attachments weren't sent to the model — ${listOmitted(omitted)} — because this conversation has more attachments than fit in its context.`}
                  {' '}
                  {/* Deliberately not "re-attach it". Re-attaching does bring
                      that file back, but it pushes another out of the history
                      pool in its place: measured on four over-budget files, the
                      dropped file simply alternates and the notice never
                      clears. Compacting frees the budget for real, because the
                      replay then starts after the summary and the older
                      attachment turns are no longer counted. */}
                  Compacting the conversation or starting a new one will make room.
                </Text>
              </Box>
            )}

            {isUser && onRewind && !!msg.id && (
              <HStack space="sm" className="pt-1">
                <Pressable
                  testID={`chat.message.rewind.${msg.id ?? ""}`}
                  accessibilityLabel="Rewind to this message"
                  onPress={() => { if (msg.id) onRewind(msg.id); }}
                  className="flex-row items-center gap-1 rounded-sm p-1 web:hover:bg-muted/50"
                >
                  <Icon as={Undo2} size="xs" className="text-muted-foreground" />
                  <Text size="xs" className="text-muted-foreground">
                    Rewind
                  </Text>
                </Pressable>
              </HStack>
            )}

            {!isUser && (
              <HStack space="sm" className="pt-1">
                {onContinue && (
                  <Pressable
                    testID="chat.message.continue"
                    accessibilityLabel="Continue from where this reply stopped"
                    onPress={onContinue}
                    className="flex-row items-center gap-1 rounded-sm p-1 web:hover:bg-muted/50"
                  >
                    <Icon as={Play} size="xs" className="text-muted-foreground" />
                    <Text size="xs" className="text-muted-foreground">
                      Continue
                    </Text>
                  </Pressable>
                )}
                {onRetry && (
                  <Pressable
                    testID="chat.message.retry"
                    accessibilityLabel="Answer again"
                    onPress={onRetry}
                    className="flex-row items-center gap-1 rounded-sm p-1 web:hover:bg-muted/50"
                  >
                    <Icon as={RefreshCw} size="xs" className="text-muted-foreground" />
                    <Text size="xs" className="text-muted-foreground">
                      Retry
                    </Text>
                  </Pressable>
                )}
                <Pressable
                  onPress={() => { void Clipboard.setStringAsync(msg.text); }}
                  className="flex-row items-center gap-1 rounded-sm p-1 web:hover:bg-muted/50"
                >
                  <Icon as={Copy} size="xs" className="text-muted-foreground" />
                </Pressable>
                {onFork && (
                  <Pressable
                    onPress={onFork}
                    className="flex-row items-center gap-1 rounded-sm p-1 web:hover:bg-muted/50"
                  >
                    <Icon as={GitFork} size="xs" className="text-muted-foreground" />
                  </Pressable>
                )}
              </HStack>
            )}
          </VStack>
        </HStack>
      </Box>
      {isUser && <ImageViewer uri={viewerUri} onClose={() => { setViewerUri(null); }} />}
      {isUser && <DocumentPreview attachment={previewAtt} onClose={() => { setPreviewAtt(null); }} />}
    </>
  );
}

/**
 * Memoised deliberately. A long thread holds tens of thousands of pixels of
 * content, and during streaming only the final message actually changes —
 * without this, every token re-renders and re-lays-out the entire history,
 * which is what starves the ScrollView's own content measurement and leaves
 * the newest content unreachable behind the composer.
 */
export const Message = memo(
  MessageInner,
  (prev, next) =>
    prev.msg === next.msg &&
    prev.liveThinking === next.liveThinking &&
    prev.elapsedSince === next.elapsedSince &&
    prev.onFork === next.onFork &&
    // Compared because it changes *without* `msg` changing: when a newer reply
    // arrives, the previous one keeps its object and only stops being newest.
    // Left out, that reply went on showing its "wasn't sent to the model"
    // notice beside the new one — intermittently, whenever nothing else
    // happened to re-render it, which is what made attachment-budget.spec.ts
    // flaky.
    prev.isNewest === next.isNewest &&
    // The list memoises it, so it changes only when the run's state does.
    prev.liveCompaction === next.liveCompaction &&
    // Both appear and disappear without `msg` changing: a run starting hides
    // them, and a newer reply moves Retry off this one.
    prev.onRewind === next.onRewind &&
    prev.onRetry === next.onRetry &&
    prev.onContinue === next.onContinue &&
    prev.onEdit === next.onEdit &&
    // The reviews are read apart from the messages: after a reload the note
    // is drawn first, and its card arrives a moment later.
    prev.noteOnCard === next.noteOnCard,
);
