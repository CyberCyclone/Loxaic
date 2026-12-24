import { Button, ButtonText } from '@/components/ui/button';
import { HStack } from '@/components/ui/hstack';
import { useServerReachable } from '@/lib/connection';

/** Checking the call again, under why the last check gave no verdict. Nothing
 * at all where neither is on offer. */
export function CheckAgainActions({
  onRetry,
  onChange,
  disabled,
  testIDBase,
}: {
  onRetry?: () => void;
  onChange?: () => void;
  disabled: boolean;
  testIDBase: string;
}) {
  const held = !useServerReachable() || disabled;
  if (!onRetry && !onChange) return null;
  return (
    <HStack space="sm" className="flex-wrap items-center">
      {onRetry ? (
        <Button testID={`${testIDBase}.retry`} variant="outline" size="sm" onPress={onRetry} isDisabled={held}>
          <ButtonText>Retry check</ButtonText>
        </Button>
      ) : null}
      {onChange ? (
        <Button testID={`${testIDBase}.change`} variant="outline" size="sm" onPress={onChange} isDisabled={held}>
          <ButtonText>Change model</ButtonText>
        </Button>
      ) : null}
    </HStack>
  );
}
