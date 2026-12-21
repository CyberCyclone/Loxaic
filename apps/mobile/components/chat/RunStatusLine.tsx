import { useEffect, useState } from 'react';
import { HStack } from '@/components/ui/hstack';
import { Box } from '@/components/ui/box';
import { Text } from '@/components/ui/text';
import { Spinner } from '@/components/ui/spinner';
import { formatPhaseElapsed, type RunPhaseView } from '@/lib/runPhase';
import { TRUNCATE_TEXT } from '@/lib/truncate';

interface RunStatusLineProps {
  /** From `runPhase`; nothing is shown for null (no run going). */
  view: RunPhaseView | null;
}

/** How long the phase on screen has lasted. Keyed by the phase, so it starts
 * again at each new one. */
function PhaseTimer({ testID }: { testID: string }) {
  const [since] = useState(() => Date.now());
  const [now, setNow] = useState(since);
  useEffect(() => {
    const id = setInterval(() => { setNow(Date.now()); }, 1000);
    return () => { clearInterval(id); };
  }, []);
  return (
    <Text testID={testID} size="xs" className="shrink-0 text-muted-foreground">
      {formatPhaseElapsed(now - since)}
    </Text>
  );
}

/**
 * What the run on screen is doing or waiting for, right above the composer,
 * for as long as it is going. A spinner while the run works; a still dot
 * while it waits on a person, a queue or the network. The bars under it
 * (permission, location, plan) are how to answer; this line is why the run
 * has stopped.
 */
export function RunStatusLine({ view }: RunStatusLineProps) {
  if (!view) return null;
  return (
    <HStack testID="run.status" space="sm" className="min-w-0 items-center border-t border-border px-4 py-1.5">
      {view.working ? (
        <Spinner size="small" className="shrink-0 text-muted-foreground" />
      ) : (
        <Box className="h-2 w-2 shrink-0 rounded-full bg-warning" />
      )}
      <Text testID={`run.status.${view.phase}`} size="xs" className="min-w-0 shrink text-foreground" numberOfLines={1} style={TRUNCATE_TEXT}>
        {view.text}
      </Text>
      <PhaseTimer key={`${view.phase}:${view.text}`} testID="run.status.elapsed" />
    </HStack>
  );
}
