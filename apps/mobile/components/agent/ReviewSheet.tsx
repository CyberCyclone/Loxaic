import { type ReactNode, useMemo } from 'react';
import { Platform, ScrollView, useWindowDimensions, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { X, type LucideIcon } from 'lucide-react-native';
import {
  Actionsheet,
  ActionsheetBackdrop,
  ActionsheetContent,
  ActionsheetDragIndicator,
  ActionsheetDragIndicatorWrapper,
} from '@/components/ui/actionsheet';
import { ShellBridge, useShell } from '@/components/shell/AppShell';
import { Box } from '@/components/ui/box';
import { HStack } from '@/components/ui/hstack';
import { Icon } from '@/components/ui/icon';
import { Pressable } from '@/components/ui/pressable';
import { Text } from '@/components/ui/text';
import { VStack } from '@/components/ui/vstack';
import { closeThenOpen } from '@/lib/sheetExit';
import { TRUNCATE_TEXT } from '@/lib/truncate';
import { useKeyboardHeight } from '@/hooks/useKeyboardHeight';

interface ReviewSheetProps {
  open: boolean;
  /** Absent for a sheet that only an answer ends — a pending approval: no
   * close button, no drag handle, and the backdrop and Escape do nothing. */
  onClose?: () => void;
  /** e.g. `agent.plan` — the sheet is `<id>.panel`, the body `<id>.body`,
   * the close button `<id>.close`. */
  testIDBase: string;
  icon: LucideIcon;
  /** The small line above the title: "Proposed plan", "Questions". */
  eyebrow: string;
  title: string;
  /** Extra header buttons, before the close button. */
  headerActions?: ReactNode;
  /** Scrolls; the footer does not. */
  children: ReactNode;
  /** Fixed under the body. Null or absent leaves no footer bar at all. */
  footer?: ReactNode;
  /**
   * False when the body scrolls for itself — a message list, which is a
   * virtualised FlatList and cannot sit inside a ScrollView. The body is then
   * a plain flex view, `<id>.body` still, and its content fills it.
   */
  scroll?: boolean;
  /**
   * Fit the content, up to the full height, instead of always taking it: a
   * short request gets a short sheet. The cap is still set on the inner view,
   * for the reason in the notes below.
   */
  fit?: boolean;
}

const noop = () => undefined;

/**
 * The full-height sheet a plan or a set of questions is reviewed in (#199),
 * and a permission request is read and answered in (#267, `fit`).
 *
 * Shared because everything in it was learnt on devices, not on web, and a
 * second copy would have to learn it again:
 *
 * - **The height is set on a view inside, never by a class on the sheet.** On
 *   native the vendored sheet appends `height: snapPoints ? … : undefined`
 *   after the caller's styles, so an `h-[92%]` class was erased and the content
 *   pushed the footer off the screen, while web (which keeps the class) looked
 *   fine. snapPoints read the window height once, at module load, so a resized
 *   browser would keep the old one; useWindowDimensions does not.
 * - **The keyboard is padded for by hand.** The overlay is out of reach of the
 *   screen's KeyboardAvoidingView, and one inside mis-measures the sheet (it is
 *   placed by a transform), leaving a text box under the keyboard on Android.
 * - **Selectable text** — the base style's `web:select-none` suits a menu, not
 *   a document someone may want to quote back.
 * - **The shell is handed in.** gluestack's overlay mounts the sheet at its
 *   root, above `AppShell`, where `useShell()` in anything inside (a tool
 *   card in a sub-agent's transcript) would throw and blank the whole app.
 *   Its Settings links close the sheet first and open Settings once the sheet
 *   has gone: no overlay goes over a sheet.
 */
export function ReviewSheet({
  open,
  onClose,
  testIDBase,
  icon,
  eyebrow,
  title,
  headerActions,
  children,
  footer,
  scroll = true,
  fit = false,
}: ReviewSheetProps) {
  const { height: windowHeight } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  // 92% of the window, but never into the status bar or the notch: the sheet
  // adds its own bottom safe-area padding below this, and its top must clear
  // the top inset with a sliver of backdrop left to show it is a sheet.
  const sheetHeight = Math.round(Math.min(windowHeight * 0.92, windowHeight - insets.top - insets.bottom - 16));
  const keyboardHeight = useKeyboardHeight();
  const appShell = useShell();
  const shell = useMemo(
    () => (onClose ? { ...appShell, openSettings: closeThenOpen(onClose, appShell.openSettings) } : appShell),
    [appShell, onClose],
  );

  return (
    <Actionsheet
      isOpen={open}
      onClose={onClose ?? noop}
      closeOnOverlayClick={onClose !== undefined}
      isKeyboardDismissable={onClose !== undefined}
    >
      <ActionsheetBackdrop />
      <ActionsheetContent testID={`${testIDBase}.panel`} className="max-h-full px-0 pt-0 web:select-text">
        <ShellBridge value={shell}>
        <View
          style={{
            ...(fit ? { maxHeight: sheetHeight } : { height: sheetHeight }),
            width: '100%',
            // The keyboard lifts the footer rather than covering it; the body
            // gives up the height. On iOS the keyboard's height includes the
            // home-indicator inset the sheet already pads for; Android's stops
            // short of the navigation bar, so it is taken whole there
            // (subtracting it clipped the buttons by the inset).
            paddingBottom: Math.max(0, keyboardHeight - (Platform.OS === 'ios' ? insets.bottom : 0)),
          }}
        >
          {/* The drag handle is what closes a sheet by dragging; without it
              nothing can. */}
          {onClose ? (
            <ActionsheetDragIndicatorWrapper>
              <ActionsheetDragIndicator />
            </ActionsheetDragIndicatorWrapper>
          ) : null}
          <HStack space="sm" className={`min-w-0 items-center border-b border-border px-4 pb-3 ${onClose ? '' : 'pt-4'}`}>
            <Icon as={icon} size="sm" className="text-primary" />
            <VStack className="min-w-0 flex-1">
              <Text testID={`${testIDBase}.eyebrow`} size="2xs" className="uppercase text-muted-foreground">
                {eyebrow}
              </Text>
              <Text size="sm" className="font-semibold text-foreground" numberOfLines={1} style={TRUNCATE_TEXT}>
                {title}
              </Text>
            </VStack>
            {headerActions}
            {onClose ? (
              <Pressable
                testID={`${testIDBase}.close`}
                accessibilityLabel="Close"
                onPress={onClose}
                className="rounded-sm p-1.5 web:hover:bg-muted/50"
              >
                <Icon as={X} size="sm" className="text-muted-foreground" />
              </Pressable>
            ) : null}
          </HStack>

          {/* flex:1 + minHeight:0, the Inspector's pattern: gluestack's min-h-0
              on every Box lets a flex column compress its children into each
              other instead of overflowing, so the body has to be the thing
              that scrolls — and the footer stays outside it. */}
          {scroll ? (
            <ScrollView
              testID={`${testIDBase}.body`}
              // Fitting, the body takes only what it needs and gives it up
              // (shrinks, then scrolls) once the sheet reaches its cap.
              style={fit ? { flexGrow: 0, flexShrink: 1, minHeight: 0, width: '100%' } : { flex: 1, minHeight: 0, width: '100%' }}
              contentContainerStyle={{ padding: 16 }}
              keyboardShouldPersistTaps="handled"
            >
              {children}
            </ScrollView>
          ) : (
            <View testID={`${testIDBase}.body`} style={{ flex: 1, minHeight: 0, width: '100%' }}>
              {children}
            </View>
          )}

          {footer ? <Box className="border-t border-border px-4 pb-4 pt-3">{footer}</Box> : null}
        </View>
        </ShellBridge>
      </ActionsheetContent>
    </Actionsheet>
  );
}
