import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ApiError, previewRewind, rewindConversation, type RewindResult, type RewindScope } from '@loxaic/api-client';
import type { RewindDialog } from '@/components/chat/RewindModal';
import type { MessageActions } from '@/components/chat/MessageList';
import { useToastHelper } from '@/hooks/useToastHelper';
import { describeRequestError } from '@/lib/connection';
import { ATTACHMENTS_WITHHELD, PendingSeeds, restoreReportLine, retryAsContinue, type ComposerSeed } from '@/lib/rewind';
import type { Message } from '@/lib/types';

export type { ComposerSeed };

/**
 * Rewind and Retry for one screen (#166): the message actions, the dialog's
 * state, and what happens on each answer. Shared by Chat, Agent and a
 * routine's chat, which differ only in how a retry is sent.
 *
 * The actions handed to the list are stable for the life of the screen —
 * every message's memo compares them — so everything they need is read
 * through a ref.
 */
export function useRewindRetry(opts: {
  conversationId: string | null;
  messages: Message[] | undefined;
  /** The thread has older history than `messages` still on the server
   * (`retryIndex`). */
  olderUnloaded: boolean;
  /** Whether this person may act here at all (an editor, online). */
  enabled: boolean;
  /** Sends the retry (`*.retry`); false when it could not be sent (already
   * said). */
  retry: () => boolean;
  /** Sends it as `*.continue`, for a failed reply (`retryAsContinue`);
   * false as for `retry`. */
  continueRun: () => boolean;
  applyLocalRewind: (convId: string, messageId: string, removedIds: string[]) => void;
  /** Puts a rewound message back in the composer. */
  onSeed: (seed: ComposerSeed) => void;
}) {
  const { showToast } = useToastHelper();
  const [dialog, setDialog] = useState<RewindDialog | null>(null);
  const optsRef = useRef(opts);
  optsRef.current = opts;
  // Answers that land after the person moved on change nothing.
  const asked = useRef(0);
  // The thread the open dialog is about.
  const dialogConv = useRef<string | null>(null);
  // A rewound message goes back to its own thread's composer, whenever that
  // thread is on screen — never to whichever composer is showing when the
  // answer lands (lib/rewind.ts's PendingSeeds).
  const seeds = useRef(new PendingSeeds());
  useEffect(() => {
    const seed = seeds.current.take(opts.conversationId);
    if (seed) optsRef.current.onSeed(seed);
  }, [opts.conversationId]);
  const seedFrom = useCallback((convId: string, result: RewindResult) => {
    const seed = seeds.current.deliver(
      convId,
      { token: Date.now(), text: result.text, ...(result.attachments.length > 0 ? { attachments: result.attachments } : {}) },
      optsRef.current.conversationId,
    );
    if (seed) optsRef.current.onSeed(seed);
  }, []);

  const onRewind = useCallback((messageId: string) => {
    const convId = optsRef.current.conversationId;
    if (!convId) return;
    const ask = ++asked.current;
    dialogConv.current = convId;
    setDialog({ kind: 'rewind', messageId, preview: null });
    previewRewind(convId, messageId)
      .then((preview) => {
        if (asked.current !== ask) return;
        setDialog((d) => (d?.kind === 'rewind' && d.messageId === messageId ? { ...d, preview } : d));
      })
      .catch((err: unknown) => {
        if (asked.current !== ask) return;
        setDialog(null);
        showToast(describeRequestError(err, 'Could not rewind this message'), 6000);
      });
  }, [showToast]);

  // Nothing to ask. Retry never removes a step the run finished, so never the
  // files its tools edited (putting those back is Rewind's): with a finished
  // step only the last step is redone, and before one no tool has run.
  // Sent as `*.continue` where a server from before that would otherwise
  // remove the steps (`retryAsContinue`).
  const onRetry = useCallback(() => {
    const { conversationId: convId, messages, olderUnloaded } = optsRef.current;
    if (!convId) return;
    if (retryAsContinue(messages ?? [], olderUnloaded)) optsRef.current.continueRun();
    else optsRef.current.retry();
  }, []);

  const confirm = useCallback((scope: RewindScope) => {
    const current = dialog;
    setDialog(null);
    asked.current += 1;
    const convId = dialogConv.current;
    if (!current || !convId) return;
    rewindConversation(convId, current.messageId, scope)
      .then((result) => {
        if (scope !== 'files') {
          optsRef.current.applyLocalRewind(convId, current.messageId, result.removed_ids);
          seedFrom(convId, result);
        }
        const said = [restoreReportLine(result.files), result.attachments_withheld ? ATTACHMENTS_WITHHELD : null].filter(Boolean);
        if (said.length > 0) showToast(said.join(' '), 8000);
      })
      .catch((err: unknown) => {
        const busy = err instanceof ApiError && err.code === 'conversation_busy';
        showToast(busy ? 'Stop the reply in progress, then rewind.' : describeRequestError(err, 'Could not rewind'), 6000);
      });
  }, [dialog, showToast, seedFrom]);

  /** "Edit message": straight back to the composer, conversation only — the
   * reply failed before doing anything, so there is nothing else to ask. */
  const onEdit = useCallback((messageId: string) => {
    const convId = optsRef.current.conversationId;
    if (!convId) return;
    rewindConversation(convId, messageId, 'conversation')
      .then((result) => {
        optsRef.current.applyLocalRewind(convId, messageId, result.removed_ids);
        seedFrom(convId, result);
        if (result.attachments_withheld) showToast(ATTACHMENTS_WITHHELD, 6000);
      })
      .catch((err: unknown) => {
        const busy = err instanceof ApiError && err.code === 'conversation_busy';
        showToast(busy ? 'Stop the reply in progress, then edit.' : describeRequestError(err, 'Could not take the message back'), 6000);
      });
  }, [showToast, seedFrom]);

  const cancel = useCallback(() => {
    asked.current += 1;
    setDialog(null);
  }, []);

  const actions: MessageActions | null = useMemo(() => ({ onRewind, onRetry, onEdit }), [onRewind, onRetry, onEdit]);

  return {
    /** For the message list; null when this person cannot act here. */
    actions: opts.enabled && opts.conversationId ? actions : null,
    dialog,
    confirm,
    cancel,
  };
}
