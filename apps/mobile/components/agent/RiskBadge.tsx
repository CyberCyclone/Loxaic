import { View } from 'react-native';
import { Text } from '@/components/ui/text';
import type { RiskView } from '@/lib/permissionBar';

const TONE: Record<RiskView['tone'], { box: string; text: string }> = {
  error: { box: 'bg-destructive', text: 'text-on-status' },
  warning: { box: 'bg-warning-soft', text: 'text-warning' },
  success: { box: 'bg-success-soft', text: 'text-success' },
};

/** How risky auto mode's permission check judged a call, in its status
 * colour. Renders nothing when the check gave no risk. */
export function RiskBadge({ risk, testID }: { risk: RiskView | null; testID?: string }) {
  if (!risk) return null;
  const tone = TONE[risk.tone];
  return (
    <View
      testID={testID}
      aria-label={risk.label}
      className={`self-start shrink-0 rounded-sm px-1.5 py-0.5 ${tone.box}`}
    >
      <Text size="2xs" className={`font-medium ${tone.text}`}>
        {risk.label}
      </Text>
    </View>
  );
}
