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
project, so each transport is a choice about who else sees the notification.

### Expo Push Service (the Loxaic app)

The app registers an Expo push token, and the server hands the notification to Expo.
Expo delivers it through Apple and Google with the push credentials of the app's own
EAS project. With the app from the App Store or Play Store those credentials are
already in place: your server needs a switch, not an Expo account.

**What this means:** notification text travels through Expo's servers, and through
Apple's or Google's. With previews off that is the conversation's title and the
words "Chat finished" — but it does travel, and it is stored on the device.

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

#### With the app from the App Store or Play Store

1. Set `EXPO_PUSH_ENABLED=1` on the server, or an admin turns **Expo push** on in
   **Settings → Server → Notifications**.
2. Let the server reach `https://exp.host` over the internet. A server with no route
   out cannot use this transport; ntfy is the one that never leaves your network.

That is all. You need no Expo account, no Apple Developer key and no Firebase
project: the token the app registers belongs to the published Loxaic app, and Expo
sends with the credentials its publisher set up once for every server.

#### If you build the app yourself

A push token belongs to the EAS project that built the binary, so an app you build
needs push credentials of its own. This is also the one-time setup behind the store
apps.

Two of the files involved are secrets: the APNs key and the FCM service account
key. Neither is ever committed (`.gitignore` refuses `*.p8`, Firebase's
`*firebase-adminsdk*.json` and `google-services.json`), and the steps below keep
the APNs key off your disk entirely.

1. **EAS project.** A fork needs one of its own first: `npx eas-cli init` in
   `apps/mobile` (see "If you fork this" in the README).
2. **iOS: the APNs key.** In `apps/mobile`, run `npx eas-cli credentials -p ios`,
   pick a build profile, then **Push Notifications: Manage your Apple Push
   Notifications Key** and let it generate a new key with your Apple login. EAS
   keeps the key; you never download the `.p8`. Repeat for each profile
   (`production`, `beta`, `dev`) and reuse the same key: Apple allows two per
   account, and one serves every bundle id.
3. **iOS: the capability.** Do the first iOS build of each profile from your own
   machine, interactively and signed in to Apple
   (`npx eas-cli build -p ios --profile beta`), so EAS can turn on **Push
   Notifications** for the bundle id and issue a provisioning profile that carries
   it. The release workflow builds `--non-interactive` and has no Apple login to do
   that with.
4. **Android: `google-services.json`.** In the Firebase console, create a project
   and add an Android app for each package: `com.loxaic.app`, `com.loxaic.app.beta`
   and `com.loxaic.app.dev`. Download `google-services.json`, which then covers all
   three. It holds public identifiers rather than secrets, but restrict its API key
   in Google Cloud Console to the FCM Registration and Firebase Installations APIs.
   Hand it to EAS as a secret file variable in every environment:

   ```bash
   npx eas-cli env:set --name GOOGLE_SERVICES_JSON --type file --value ./google-services.json --visibility secret --environment production --environment preview --environment development
   ```

   An EAS Android build without it fails on purpose (`app.config.js`): it would
   otherwise build an app that never gets a push token.
5. **Android: the FCM key.** In Firebase, **Project settings → Service accounts →
   Generate new private key**. This file is the secret. Run
   `npx eas-cli credentials -p android`, pick a profile, then **Google Service
   Account → Manage your Google Service Account Key for Push Notifications (FCM
   V1) → Set up → Upload a new service account key**. Repeat for each profile,
   choosing the key already uploaded, then **delete the downloaded file**.
6. Leave Expo's enhanced push security off. It is an account setting, on
   [Access tokens](https://expo.dev/settings/access-tokens), and off unless someone
   turned it on. With it on, Expo refuses every send that lacks an access token
   (`UNAUTHORIZED`), and the servers using your app do not have one.
7. **Build a new binary.** Push is a native module, and Loxaic's runtime version is
   fingerprinted, so an OTA update cannot deliver it to an install that predates it.
   Run `eas build` for each platform and variant you want to notify.

Until step 7 there is nothing to test against: the app in front of you has no
push module. Then turn the server on as in the section above.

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
