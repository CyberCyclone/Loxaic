# Notifications

A chat that finished answering while you were elsewhere, and a run that stopped and
is waiting for you. This is what Loxaic does out of the box, and what it can also
do when the app is closed.

There are three layers, and each works without the others:

| Layer | Reaches | Needs |
|---|---|---|
| **A dot on the thread** | Every device, whenever it next looks | Nothing. It is a database column. |
| **A banner in the app** | A device with Loxaic open on another screen | Nothing. It rides the existing socket. |
| **Push** | A device that is closed | One of the three transports below |

## What tells you

Three things, each switchable on its own in **Settings → Notifications**:

- **A chat finished** — the moment a chat or agent run answers.
- **A run is waiting on you** — a tool that needs your approval, a question about
  your location, or a plan you were asked to accept.
- **A routine finished** — completed or failed. A routine you stopped yourself
  never notifies: you know.

Two things deliberately do not. A run that **failed** is not notified: the thread
carries an error row, and a device that was watching already has the toast. A run
**you stopped** is not news either.

A device **already looking at that thread** is never interrupted — the answer is on
its screen, and a banner there would cover it. Every other device of yours is told,
including a laptop on a different thread while your phone sits on the conversation
that finished.

## What a notification says

By default a notification says only **which conversation moved**, never anything the
model wrote. Turn on **Include what was said** in Settings and it carries the
question, or the last line of the reply.

That switch exists because a push leaves this server: it is relayed by a third party
and stored on the phone in the clear. It is off by default, and so is every
transport below.

## Push: choosing a transport

Your server is your own machine. It holds no Apple Developer key and no Firebase
project, and Loxaic operates no relay on anybody's behalf — so each transport is a
choice about who else sees the notification.

### Expo Push Service (the Loxaic app)

The app registers an Expo push token, and the server hands the notification to Expo,
which holds the APNs and FCM credentials. Nothing to run; one setup in the EAS
dashboard, once per project.

**What this means:** notification text travels through Expo's servers. With previews
off that is the conversation's title and the words "Chat finished" — but it does
travel, and it is stored on the device.

### Browser Web Push

The server generates its own VAPID keys and signs each send; the payload is encrypted
to the browser's own push service. Nothing Loxaic-related is in the path.

**What this means:** the least exposure of the three, but the most requirements —
HTTPS, and on iPhone the app installed to the home screen rather than open in a tab.

### ntfy (no credentials at all)

The server posts to a topic on an ntfy you run yourself. No third party, no keys, no
app from the App Store.

**What this means:** the notification arrives in the ntfy app rather than Loxaic, and
the topic is readable by anyone who guesses `loxaic-<user id>` — so it is generic
only, and never carries a preview.

## Turning push on

### Expo Push Service

1. In [EAS](https://expo.dev), open the Loxaic project → **Push notifications**.
2. **iOS**: upload an APNs key (`.p8`) from your Apple Developer account, and enable
   the **Push Notifications** capability on each bundle id Loxaic ships
   (`com.loxaic.app`, and the `.beta` and `.dev` variants).
3. **Android**: add **FCM** credentials (a service account with the
   Firebase Cloud Messaging API — note this is *not* the Play Store submission key,
   which is a different thing), then the generated `google-services.json` into the
   EAS file store as `google-services.json`.
4. Set `EXPO_PUSH_ENABLED=1` on the server, or an admin turns **Expo push** on in
   **Settings → Server → Notifications**.
5. **Build a new binary.** Push is a native module, and Loxaic's runtime version is
   fingerprinted, so an OTA update cannot deliver it to an install that predates it.
   Run `eas build` for each platform and variant you want to notify.

Until step 5 there is nothing to test against: the app in front of you has no
push module.

### Browser Web Push

1. Set `VAPID_SUBJECT` on the server to a `mailto:` address or an `https:` URL the
   push services can reach you at. The admin UI has no field for it.
2. Generate keys: **Generate keys** in **Settings → Server → Notifications**, or
   `POST /v1/admin/settings/notifications/vapid` as an admin. Nothing generates them
   for you, and web push refuses to switch on without them.
3. Turn **Web push** on in the same place.
4. Load the web app over **HTTPS**. A plain `http://` origin on a LAN address has no
   service worker and no push service; this is the browser's rule, not Loxaic's.
5. On iPhone, **Share → Add to Home Screen** first. A tab cannot be woken.

### ntfy

1. Run ntfy — `docker-compose.yml` ships one on port 4003.
2. Set `NTFY_URL` and turn **ntfy** on in **Settings → Server → Notifications**.
3. Subscribe your phone to `loxaic-<your user id>`.

## Checking it works

The screen that says whether any of this is live is **Settings → Notifications**: it
reports what the operating system was allowed to do, what this install registered,
and — the part that surprises people — whether the server is willing to send at all.
Both transports are off by default, so a device can be perfectly registered and
still hear nothing, and the screen says so rather than showing a green tick.

To test one notification: start a chat, switch to another screen, and wait. Or stop
a run mid-tool in Manual mode, which asks, and watch the phone.
