# apps/mobile/components

UI components, including the vendored gluestack primitives in `ui/`. These rules cover overlays, keyboards, web-only quirks of the vendored components, and component-level rules that new components must follow.

## Vendored gluestack (`ui/`)

- `box`, `heading`, `hstack`, `vstack` and `text` `index.web.tsx` are hand-patched to emit `data-testid={testID}`; re-apply the patch if gluestack is ever re-vendored.
- Never put a testID on an `Icon` (its web layer is unpatched); put it on the wrapping `Pressable`/`Button`.
- Never pass a `withUniwind` component a `className` that is present but undefined (styleq error toast); omit the prop. A `tva({})` with no base classes returns undefined.
- On web a raw RN `Text` inside a gluestack `Text` does not inherit its style (the gluestack web `Text` is a `<span>`); wrap the inlines in one RN `Text` styled `inherit`, as `renderInlineRun` does.
- Overlays animate with reanimated `entering`/`exiting` layout animations (`ui/modal`, `menu`, `popover`, `actionsheet/animated.tsx`). On web `entering` must be a built-in animation, never `.withInitialValues(...)`: a custom one writes inline position and size that freezes the modal at its loading size. `ModalContent`/`Menu` use `FadeIn` on web, zoom on native.

- Every font family a vendored component asks for must exist in `global.css` (`font-body`, `font-heading`): an undefined one silently drops native text to the system font. Never put a bold weight on a single-weight face; Android then draws Roboto.

## Desktop title bar (`shell/`)

- A row along the window's top edge pads its left by `useTitleBarInset()` (the macOS window buttons sit over the page) and is `web:app-drag`; anything clickable inside it is `web:app-no-drag` or it never receives the click.

## Modals and sheets

- Any modal that can grow past a handful of rows needs both `max-h-[85%]` on `ModalContent` and `scrollEnabled` on `<ModalBody>` — the vendored `ModalBody` hardcodes `scrollEnabled={false}` (a caller prop wins). Check both halves whenever you add a row.
- A modal whose rows are a long, growing list (`ChangelogModal`) uses a virtualised list with `flexShrink: 1` in place of `ModalBody`, under the same `max-h-[85%]`; full screen on a phone, `h-full w-full` replaces the cap.
- Never stack modals. Swap one for another as siblings rendered by the screen (`ModelModal` beside `RoutineModal` or the plan panel); on iOS open the second `SHEET_EXIT_MS` after the first starts closing. Never put a dialog over a sheet (wait for it with `useOverlayGone`).
- Size an Actionsheet with an inner view from `useWindowDimensions()` and safe-area insets — a height class on `ActionsheetContent` is erased on native and `snapPoints` is read once at load. `McpToolsSheet` gives its list a height up front on native for the same reason.
- gluestack overlays (`Actionsheet`, `Modal`, `Overlay`) mount above `AppShell`, where `useShell()` throws and blanks the app: wrap what renders inside one in `ShellBridge`, with `openSettings` wrapped in `closeThenOpen` (`lib/sheetExit.ts`) so the sheet goes first (`ReviewSheet` does both for every sheet built on it).
- Settings is `SettingsPanel`, rendered once in `AppShell` through gluestack's `Overlay` (not a `Modal`), so a page's own dialogs open over it. Anything inside it gets the shell and the panel from `ShellBridge`/`SettingsPanelContext` re-provided inside the overlay: its portal mounts above AppShell.
- A settings page lives in `settings/pages/` and is opened with `useShell().openSettings(page)` or the panel's `push`, never `router.push`; its header is `SettingsPageHeader` (Back, scope chip, `settings.page.close`). The old routes in `app/(app)/` only redirect (`SettingsRedirect`).
- The panel handles Escape and Android's back itself (`isKeyboardDismissable={false}`): gluestack's overlay sends Escape to every open overlay at once on the web.
- Any Modal or Actionsheet with server-backed buttons carries a `DisconnectedNote`: portals render above `ConnectionBanner`. The settings panel draws the banner itself (`settings.offlineBanner`), so its pages need no note.
- Every text field is `InputField` or `TextareaInput`, never React Native's `TextInput`: an overlay's contents re-render one commit late, and only `useFieldText` inside those two keeps the cursor and fast typing right there (re-apply it if gluestack is ever re-vendored).
- A sheet's draft is built from a snapshot of the row it opened on, never the polled object — each poll would reset the draft (model settings sheet).

## Keyboard

- Any modal or sheet with number or URL fields uses `keyboardDismissMode="on-drag"` on its scroll body: iOS number pads and URL keyboards have no close key, and `closeKeyboard()` in e2e relies on the drag.
- Lists inside a modal with a search field use `keyboardShouldPersistTaps="handled"`, or the first tap only closes the keyboard.
- Long sheets with text fields near the bottom set `automaticallyAdjustKeyboardInsets`.
- The permission bar dismisses the keyboard on mount, native only (on web it would steal focus from typing). Key it by the question (`approvalKey`) so it remounts for a new one.
- A run's waits render inline above the composer (`RunStatusLine`, then `PermissionBar` or `LocationPrompt`) on chat, agent and routine screens alike, never as a sheet that opens by itself: a sheet has to wait for every other overlay and can stay unseen.

## Chat thread and composer

- Nudges and notices nobody typed (compaction nudge `chat.message.compactionNudge`, a retry's note `chat.message.retryNote.<id>` (null author only), plan nudge, an old check-in nudge, a progress note `progress.note` via `progressNoteView` (only a row with a null author: its words typed by a person are a user bubble), a sub-agent's `fromAgent` turns) render as notices, not user bubbles.

## Plan review and sub-agents

- A sub-agent's card and a progress review's card (`review.card.<id>`, `RunReviewCard`) are both drawn by `chat/ThreadCard`; never copy it. The review's card is the review; the `progress.note` under it is what the run was told.
- A review opens in `RunReviewPanel` on a thread. Inside a sub-agent's panel it replaces that panel's transcript (`subagent.panel.review`, with a way back), never a second sheet; both show `RunReviewDetails`.
- One bar sits above the composer, chosen by `shownWait` (`lib/permissionChecks.ts`): a question, or a check under way. Draw it with `WaitBar` on every screen, from `usePermissionChecks`.
- A permission check opens in `SubAgentPanel` with its actions as the footer. Its Change sheet (`ChangeCheckSheet`) opens only once that panel has closed.
- `ReviewStatus` (`run.review.status`) renders only through `reviewLineMode`: a review with a card has no quiet line.

- Plan and questions panels share `ReviewSheet`; never duplicate it. A panel's draft (and its chosen model) is keyed to its call id, never reset in an effect — panels stay mounted while closed.

## Markdown

- Model-card HTML is converted to markdown (`markdown/html.ts`, via `<Markdown html />`, details sheet only), never rendered as HTML. Code is untouched, unknown tags stay literal, images are not fetched.
- Only http(s) and mailto links survive, in the converter and in `openLink` for every markdown link.

## Host models and providers

- The provider API key field is never seeded: empty means keep; removal is an explicit Remove control sending `apiKey: null`. Warn when a keyed provider's address changes, and derive the plain-http warning from the stored key as well as the field.
- The provider allowlist editor guards every state write (spinner included) with a request counter and retires the in-flight request on close — otherwise one provider's list is saved as another's allowlist.

