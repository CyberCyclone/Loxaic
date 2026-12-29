import { useCallback, useEffect, useState } from 'react';
import { SETTLE_MS, edited, fieldText, received, settled } from '@/lib/fieldText';

interface FieldTextProps {
  value?: string;
  onChangeText?: (text: string) => void;
}

/**
 * `value` and `onChangeText` for a text field, safe inside a Modal or sheet
 * (lib/fieldText.ts says why). A field given no `value` is left uncontrolled.
 */
export function useFieldText({ value, onChangeText }: FieldTextProps): FieldTextProps {
  const [state, setState] = useState(() => fieldText(value ?? ''));
  // Taken during the render, so the field never commits the text in between.
  const current = value === undefined ? state : received(state, value);
  if (current !== state) setState(current);

  const { pending } = current;
  useEffect(() => {
    if (value === undefined || pending.length === 0) return;
    const timer = setTimeout(() => { setState(settled); }, SETTLE_MS);
    return () => { clearTimeout(timer); };
  }, [value, pending]);

  const change = useCallback(
    (text: string) => {
      setState((s) => edited(s, text));
      onChangeText?.(text);
    },
    [onChangeText],
  );

  return value === undefined ? { onChangeText } : { value: current.shown, onChangeText: change };
}
