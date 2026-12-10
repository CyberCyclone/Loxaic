import { useEffect, useState } from 'react';
import { Check, ChevronDown, ChevronUp } from 'lucide-react-native';
import { HStack } from '@/components/ui/hstack';
import { VStack } from '@/components/ui/vstack';
import { Text } from '@/components/ui/text';
import { Input, InputField } from '@/components/ui/input';
import { Pressable } from '@/components/ui/pressable';
import { Icon } from '@/components/ui/icon';
import { Spinner } from '@/components/ui/spinner';
import { pickList, type PickerItem } from '@/lib/pickList';
import { TRUNCATE_TEXT } from '@/lib/truncate';

/**
 * One choice out of what could be hundreds. Closed, it is a single row naming
 * the choice; open, it is a search field over a few of the best matches,
 * with a line saying how many more there are (`pickList`). It opens in place:
 * this sits inside the workspace chooser, and a second modal over it is
 * never stacked.
 *
 * `testID` is the row that opens and closes it, `searchTestID` the field.
 */
export function SearchPicker({
  testID,
  searchTestID,
  items,
  selectedKey,
  selectedTitle,
  placeholder,
  searchPlaceholder,
  open,
  loading = false,
  onOpenChange,
  onSelect,
}: {
  testID: string;
  searchTestID: string;
  items: PickerItem[];
  selectedKey: string | null;
  /** Names the choice while it is not among `items` yet (still loading). */
  selectedTitle?: string;
  /** Said in the closed row while nothing is chosen. */
  placeholder: string;
  searchPlaceholder: string;
  open: boolean;
  /** The list is still on its way: said, rather than "No matches." */
  loading?: boolean;
  onOpenChange: (open: boolean) => void;
  onSelect: (key: string) => void;
}) {
  const [query, setQuery] = useState('');
  // A search belongs to one opening: closed any way (a pick, its row, a new
  // repository under the branch picker), it starts empty next time.
  useEffect(() => {
    if (!open) setQuery('');
  }, [open]);
  const selected = items.find((i) => i.key === selectedKey) ?? null;
  const title = selected?.title ?? selectedTitle ?? null;
  const list = pickList(items, query, { text: (i) => i.title, pinned: (i) => i.pinned === true });

  return (
    <VStack space="xs">
      <Pressable
        testID={testID}
        aria-expanded={open}
        onPress={() => { onOpenChange(!open); }}
        className={`min-w-0 flex-row items-center justify-between rounded-md border px-3 py-2 ${
          title !== null && !open ? 'border-primary bg-primary/10' : 'border-border bg-card'
        }`}
      >
        <VStack className="min-w-0 flex-1">
          <Text testID={`${testID}.value`} size="sm" className={title !== null ? 'text-foreground' : 'text-muted-foreground'} numberOfLines={1} style={TRUNCATE_TEXT}>
            {title ?? placeholder}
          </Text>
          {selected?.detail !== undefined && (
            <Text size="xs" className="text-muted-foreground" numberOfLines={1} style={TRUNCATE_TEXT}>
              {selected.detail}
            </Text>
          )}
        </VStack>
        <Icon as={open ? ChevronUp : ChevronDown} size="sm" className="shrink-0 text-muted-foreground" />
      </Pressable>

      {open && (
        <VStack space="xs">
          <Input className="border-border bg-card">
            <InputField
              testID={searchTestID}
              placeholder={searchPlaceholder}
              value={query}
              onChangeText={setQuery}
              autoCapitalize="none"
              autoCorrect={false}
            />
          </Input>
          {loading && (
            <HStack space="sm" className="items-center py-1">
              <Spinner size="small" />
              <Text testID={`${testID}.loading`} size="xs" className="text-muted-foreground">
                Loading…
              </Text>
            </HStack>
          )}
          {!loading && list.shown.map((item) => (
            <Pressable
              key={item.key}
              testID={item.testID}
              aria-selected={item.key === selectedKey}
              onPress={() => {
                onSelect(item.key);
                onOpenChange(false);
              }}
              className={`min-w-0 flex-row items-center justify-between rounded-md border px-3 py-2 ${
                item.key === selectedKey ? 'border-primary bg-primary/10' : 'border-border bg-card'
              }`}
            >
              <VStack className="min-w-0 flex-1">
                <Text size="sm" className="text-foreground" numberOfLines={1} style={TRUNCATE_TEXT}>
                  {item.title}
                </Text>
                {item.detail !== undefined && (
                  <Text size="xs" className="text-muted-foreground" numberOfLines={1} style={TRUNCATE_TEXT}>
                    {item.detail}
                  </Text>
                )}
              </VStack>
              {item.key === selectedKey && <Icon as={Check} size="sm" className="shrink-0 text-primary" />}
            </Pressable>
          ))}
          {!loading && list.note !== null && (
            <HStack>
              <Text testID={`${testID}.note`} size="xs" className="text-muted-foreground">
                {list.note}
              </Text>
            </HStack>
          )}
        </VStack>
      )}
    </VStack>
  );
}
