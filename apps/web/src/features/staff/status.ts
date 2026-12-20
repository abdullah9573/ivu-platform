import type { ModStatus } from '@/mocks/fixtures';

/** Words and tones for moderation statuses. */
export const STATUS: Record<
  ModStatus,
  readonly ['neutral' | 'info' | 'warning' | 'success', string]
> = {
  waiting: ['neutral', 'Waiting'],
  'in-review': ['info', 'In review'],
  held: ['warning', 'Held for second marker'],
  ready: ['success', 'Ready for release'],
  released: ['success', 'Released to student'],
};
