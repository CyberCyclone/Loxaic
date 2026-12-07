import { useStoredState } from './useStoredState';
import type { SmartRouting, ThinkingLevel } from '@/lib/types';

const DEFAULT_ROUTING: SmartRouting = {
  profile: 'server',
  planning: 'm1',
  heavyThinking: 'm2',
  simpleJobs: 'm3',
};

export function useSmartRouting() {
  return useStoredState<SmartRouting>('loxaic-smart-routing', DEFAULT_ROUTING);
}

export function useThinkingLevels() {
  return useStoredState<Record<string, ThinkingLevel>>('loxaic-thinking-levels', {});
}
