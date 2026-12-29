import { Box } from '@/components/ui/box';
import { Text } from '@/components/ui/text';
import { VStack } from '@/components/ui/vstack';
import { DeadlineCountdown } from '@/components/chat/DeadlineCountdown';
import { DisconnectedNote } from '@/components/shell/DisconnectedNote';
import { RiskBadge } from '@/components/agent/RiskBadge';
import type { PermissionBarView } from '@/lib/permissionBar';
import type { WaitDeadline } from '@/lib/pendingWaits';
import { clampLines } from '@/lib/truncate';

/**
 * "Agent wants to run `bash` — <summary>": the request in one sentence, the
 * same on the bar and in the sheet (#267). The bar adds a one-line summary
 * and clamps to two lines; the sheet lists the whole call under it instead.
 */
export function ApprovalRequestLine({
  tool,
  view,
  source,
  summary,
  testID,
}: {
  tool: string;
  view: PermissionBarView;
  source?: string;
  summary?: string;
  testID?: string;
}) {
  const { mcp } = view;
  return (
    <Text
      testID={testID}
      size="sm"
      className="text-foreground"
      numberOfLines={summary === undefined ? undefined : 2}
      style={summary === undefined ? undefined : clampLines(2)}
    >
      {mcp ? (
        <>
          MCP server <Text size="sm" className="font-mono text-warning">{mcp.server}</Text> wants to run{' '}
          <Text size="sm" className="font-mono text-warning">{mcp.tool}</Text>
        </>
      ) : (
        <>
          {source ? 'It wants' : 'Agent wants'} to run <Text size="sm" className="font-mono text-warning">{tool}</Text>
        </>
      )}
      {summary === undefined ? null : (
        <>
          {' — '}
          <Text size="sm" className="font-mono text-muted-foreground">{summary}</Text>
        </>
      )}
    </Text>
  );
}

/**
 * Each script the call runs, as the permission check read it: where it came
 * from, then what is in it. Inside the Details sheet, which scrolls.
 */
function CheckScripts({ view, testIDBase }: { view: PermissionBarView; testIDBase: string }) {
  if (view.scripts.length === 0) return null;
  return (
    <VStack space="sm" testID={`${testIDBase}.scripts`}>
      <Text size="2xs" className="uppercase text-muted-foreground">
        {view.scripts.length === 1 ? 'Script it runs' : 'Scripts it runs'}
      </Text>
      {view.scripts.map((s, i) => (
        <VStack key={s.key} space="xs">
          <Text size="xs" className="font-mono text-foreground">
            {s.title}
          </Text>
          <Text size="2xs" className={s.byAgent ? 'text-warning' : 'text-muted-foreground'}>
            {s.origin}
          </Text>
          {s.changedFirst ? (
            <Text size="2xs" className="text-warning">
              {s.changedFirst}
            </Text>
          ) : null}
          <Box className="rounded-sm bg-muted px-2 py-1">
            <Text
              testID={`${testIDBase}.scripts.${String(i)}.content`}
              size="2xs"
              selectable
              className={s.hasContent ? 'font-mono text-foreground' : 'text-muted-foreground'}
            >
              {s.content}
            </Text>
          </Box>
        </VStack>
      ))}
    </VStack>
  );
}

/**
 * What else a person should know before answering — the run's mode, why the
 * permission check asked, what "Allow always" records, when the request
 * stops waiting, and that answers need the server — the same on the bar and
 * in the sheet, under `<testIDBase>.mode` and so on.
 */
export function ApprovalNotes({
  view,
  offerAlways,
  deadline,
  testIDBase,
  scripts = 'note',
}: {
  view: PermissionBarView;
  offerAlways: boolean;
  deadline?: WaitDeadline;
  testIDBase: string;
  /** The bar names the scripts in a line; the Details sheet shows each. */
  scripts?: 'note' | 'full';
}) {
  return (
    <>
      {view.modeNote ? (
        <Text testID={`${testIDBase}.mode`} size="2xs" className="text-muted-foreground">
          {view.modeNote}
        </Text>
      ) : null}
      <RiskBadge risk={view.risk} testID={`${testIDBase}.risk`} />
      {/* Why it is asking comes first, then what it would do. */}
      {view.askNote ? (
        <Text testID={`${testIDBase}.askNote`} size="2xs" className="text-foreground">
          {view.askNote}
        </Text>
      ) : null}
      {view.checkNote ? (
        <Text testID={`${testIDBase}.checkNote`} size="2xs" className="text-foreground">
          {view.checkNote}
        </Text>
      ) : null}
      {view.checkedBy ? (
        <Text testID={`${testIDBase}.checkedBy`} size="2xs" className="text-muted-foreground">
          {view.checkedBy}
        </Text>
      ) : null}
      {view.effectNote ? (
        <Text testID={`${testIDBase}.effectNote`} size="2xs" className="text-foreground">
          {view.effectNote}
        </Text>
      ) : null}
      {view.servesNote ? (
        <Text
          testID={`${testIDBase}.serves`}
          size="2xs"
          className={view.servesNote.warn ? 'text-warning' : 'text-muted-foreground'}
        >
          {view.servesNote.text}
        </Text>
      ) : null}
      {view.unsureNote ? (
        <Text testID={`${testIDBase}.unsure`} size="2xs" className="text-muted-foreground">
          {view.unsureNote}
        </Text>
      ) : null}
      {view.recommend ? (
        <Text
          testID={`${testIDBase}.recommend`}
          size="2xs"
          className={`font-medium ${view.recommend.action === 'deny' ? 'text-destructive' : 'text-foreground'}`}
        >
          {view.recommend.text}
        </Text>
      ) : null}
      {scripts === 'note' && view.scriptsNote ? (
        <Text testID={`${testIDBase}.scriptsNote`} size="2xs" className="text-muted-foreground">
          {view.scriptsNote}
        </Text>
      ) : null}
      {scripts === 'full' ? <CheckScripts view={view} testIDBase={testIDBase} /> : null}
      {view.notReadNote ? (
        <Text testID={`${testIDBase}.notRead`} size="2xs" className="text-warning">
          {view.notReadNote}
        </Text>
      ) : null}
      {offerAlways && view.note ? (
        <Text testID={`${testIDBase}.alwaysNote`} size="2xs" className="text-muted-foreground">
          {view.note}
        </Text>
      ) : null}
      <DeadlineCountdown deadline={deadline} testID={`${testIDBase}.deadline`} />
      <DisconnectedNote testID={`${testIDBase}.reconnecting`} />
    </>
  );
}
