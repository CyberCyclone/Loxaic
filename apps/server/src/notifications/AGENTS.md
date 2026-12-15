# apps/server/src/notifications

Telling somebody about a conversation they are not looking at: who may be told, what
they are told, and which transport carries it. `dispatch.ts` is the only path from a
trigger to a device; a caller hands it a `NotificationDraft` and forgets about it.

## What notifies

- Only the four things `runEvents.ts` names: a run finished, an approval is offered,
  a `get_location` question is asked, a plan or questions is handed over, and a
  routine completed or failed. Nothing else may notify — a new caller is a new rule
  and belongs in `copy.ts`'s trigger vocabulary.
- **A stop never notifies**: a person who pressed Stop knows. `notifyFinished`
  returns on any status but `complete`, and the routine scheduler already skipped
  `cancelled`.
- **A failure never notifies** in this feature's minimum set: the thread carries an
  error row, and a watching device already has the toast.
- `surfaceOf` refuses a kind no list shows, which is what keeps a sub-agent's own
  conversation and a compaction run out without a special case in every caller.

## Dedupe and suppression

- One notification per pending question: `needs_you` carries the request's `call_id`
  as its key, because the registry announces activity on every change and a mode
  switch under a waiting approval re-offers it. A finished run has no key and is
  never deduped — retrying a thread is two real events.
- `claimAnnouncement` is claimed **once**, before anything is sent; `planNotification`
  is told there is nothing left to claim. Claiming it in both places silently
  announces nothing at all.
- A person **looking at that thread on any device** is told nothing and marked
  nothing: `anyDeviceFocused` suppresses the whole person. Per-device wake-up was the
  first idea and the wrong one — a laptop on another thread buzzing about news already
  on the phone is noise, not reach.
- The dot is suppressed by the person's screens, **not** by the devices a transport can
  reach: a deployment with push off still has a phone open on the thread.
- A device with no id is never suppressed on its own account — an install that could not
  be named must still be woken rather than stay quiet forever.
- A device whose socket closes loses its focus. A phone shut while a run finished is
  exactly the phone that must hear about it.
- The dot does not depend on a channel being on: with both transports off the thread is
  still marked, because the list reads the dot.

## Content

- A preview leaves this process only for a person with `notifyPreviews` on, and the
  default is off: a push is relayed by a third party and stored on the device in the
  clear.
- ntfy is generic-only whatever that switch says — its topic is not encrypted to one
  reader.
- A truncated preview is `truncatePreview`'s alone, not a caller's `slice`.

## Transports

- All three are **off by default** (`serverSettings.ts`): sending means an outbound
  request to a third party carrying a person's notification, which an operator has
  to choose. Env > stored > default, read at call time.
- A channel never rejects into a run: `notify` swallows everything it catches and
  logs. A run that finished is finished.
- Only a registration the push service has *refused* is deleted: Expo's
  `DeviceNotRegistered`, a Web Push 404 or 410. A rate limit, a 5xx or a connection
  failure keeps the row — deleting on any error unregisters working phones.
- An admin is not a recipient. `resolveAccess` gives an admin a viewer of somebody
  else's thread for audit; waking them because a stranger ran a model would be noise
  on someone else's account.

## Read state

- `conversations.activity_at` is stamped by `markActivity` and never by the ordinary
  message path: `updatedAt` already moves on a person's own send, and a dot must not
  appear for that. It is **not backfilled** — null reads as read, so the migration
  does not light every thread up.
- `markRead` stamps a reader's mark with the conversation's `activity_at`, never with
  `now()`: reading must not be able to mark as read what a run wrote while the
  request was in flight.
- Unread is a dot, not a count. There is no per-message read state in Loxaic.
- The audience query mirrors `routes/files.ts`'s predicate, and the unread queries
  (`unread.ts`) are given the ids the caller already resolved — an access check run
  twice in one request can disagree with itself.
