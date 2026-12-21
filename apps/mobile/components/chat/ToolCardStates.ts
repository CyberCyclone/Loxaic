import { createContext } from 'react';
import type { ToolCardState } from '@/lib/runPhase';

/**
 * The state of each call in the thread on screen that has no result yet
 * (`liveToolStates`, keyed by `cardKey`): under the permission check, waiting
 * for a person, running, or never going to run. A context because the card
 * sits under MessageList → Message → ToolOrPlanCard. Without a provider (a
 * sub-agent's transcript) a card says what it always did.
 */
export const ToolCardStatesContext = createContext<ReadonlyMap<string, ToolCardState> | null>(null);
