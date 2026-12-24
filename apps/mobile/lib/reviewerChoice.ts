import {
  THINKING_LEVELS,
  displayModelRef,
  effectiveThinkingLevel,
  type ModelThinking,
  type ThinkingLevel,
} from '@loxaic/types';
import type { ModelInfo } from '@loxaic/api-client';
import { NO_THINKING_REASON, thinkingOptions } from '@/lib/thinking';

/**
 * The model and effort chosen for a review (the permission check, the
 * progress review), as Settings shows them. The server decides what is used
 * (apps/server/src/permissions/reviewer-choice.ts); this only says it.
 */

export interface EffortChip {
  value: ThinkingLevel | null;
  label: string;
  key: string;
}

export interface EffortView {
  chips: EffortChip[];
  /** Which chip is in force. */
  value: ThinkingLevel | null;
  /** Said under the chips, or in their place when there are none. */
  help: string;
}

/** The models a review may run on. One on someone else's device would let its
 * owner's model judge this person's runs, so the server refuses it. */
export function reviewerModels(models: readonly ModelInfo[], who: 'person' | 'server'): ModelInfo[] {
  return models.filter((m) => m.location !== 'device' || (who === 'person' && m.device_instance_id !== undefined));
}

/** A model's name: from the list while it is on it, else its reference with
 * the provider's internal prefix dropped. */
export function reviewerModelName(ref: string, models: readonly ModelInfo[]): string {
  return models.find((m) => m.id === ref)?.display_name ?? displayModelRef(ref);
}

/** What leaving a choice at its default falls back to: the server's setting,
 * or, for one chat's own choice, the person's saved one. */
export type DefaultSource = 'Server default' | 'My saved setting';

/** What null means for the model: whatever the server falls back to. */
export function defaultModelLabel(
  fallback: string | null | undefined,
  models: readonly ModelInfo[],
  source: DefaultSource = 'Server default',
): string {
  if (fallback) return `${source} (${reviewerModelName(fallback, models)})`;
  return source === 'Server default' ? "The run's own model" : `${source} (the run's own model)`;
}

/**
 * The effort chips.
 *
 * `thinking` is the model's own, in its own words: null for a model that takes
 * no level, undefined when which model it will be is not known (the run's own,
 * or one not on the list), and then every level is offered and the server
 * sends the nearest the model has. Null is the default: the server's, if it
 * set one for its default model, else the lowest the model offers.
 */
export function effortView(input: {
  effort: ThinkingLevel | null;
  thinking: ModelThinking | null | undefined;
  serverEffort?: ThinkingLevel | null;
  source?: DefaultSource;
}): EffortView {
  const { effort, thinking, serverEffort, source = 'Server default' } = input;
  if (thinking === null || thinking?.levels.length === 0) return { chips: [], value: null, help: NO_THINKING_REASON };
  const known = thinking ?? null;
  const options = known ? thinkingOptions(known) : THINKING_LEVELS.map((level) => ({ level, label: level === 'None' ? 'Off' : level }));
  const effective = (level: ThinkingLevel): ThinkingLevel => (known ? effectiveThinkingLevel(known, level) : level);
  const name = (level: ThinkingLevel): string => options.find((o) => o.level === effective(level))?.label ?? level;
  const lowest = effective('None');
  const fallback: EffortChip = serverEffort
    ? { value: null, label: `${source} (${name(serverEffort)})`, key: 'default' }
    : { value: null, label: known ? `Lowest (${name('None')})` : 'Lowest', key: 'default' };
  // With no server default the lowest is what null already means: one chip.
  const rest = options.filter((o) => (serverEffort ? true : o.level !== lowest)).map((o) => ({ value: o.level, label: o.label, key: o.level }));
  const wanted = effort === null ? null : effective(effort);
  return {
    chips: [fallback, ...rest],
    value: wanted === lowest && !serverEffort ? null : wanted,
    help: known
      ? 'More effort thinks for longer before answering. The lowest is usually enough, and much faster.'
      : 'More effort thinks for longer before answering. A model without the level you pick uses the nearest it has.',
  };
}
