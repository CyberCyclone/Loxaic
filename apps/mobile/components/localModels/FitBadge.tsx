import type { FitLabel } from '@loxaic/api-client';
import { Text } from '@/components/ui/text';
import { FIT_CLASS, fitBadgeText } from '@/lib/localModels';

/**
 * "Will fit" / "Might fit" / "Won't fit" — computed by the server, so every
 * place a model appears says the same thing. Words as well as colour, always,
 * and "(estimate)" when the label was worked out from the file size rather
 * than measured by llama.cpp.
 */
export function FitBadge({
  label,
  testID,
  suffix,
  estimate,
  pending,
}: {
  label: FitLabel;
  testID?: string;
  suffix?: string;
  estimate?: boolean;
  pending?: boolean;
}) {
  return (
    <Text testID={testID} size="2xs" className={`shrink-0 rounded-full px-2 py-0.5 ${FIT_CLASS[label]}`}>
      {fitBadgeText(label, { suffix, estimate, pending })}
    </Text>
  );
}
