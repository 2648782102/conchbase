/**
 * Announces due reminders and starting calendar events.
 *
 * A reminder that only sits in SQLite is a note, not an assistant: nothing
 * wakes the user. This runner is the clock that turns a stored due time into a
 * Runtime-authored message in the Boss conversation.
 *
 * Three rules keep it safe to run on a timer:
 * - an item is marked fired only after the announcement succeeds, so a failed
 *   notification is retried on the next tick instead of being lost;
 * - completed or cancelled items are skipped;
 * - the store keeps `firedAt`, so a restart does not replay old reminders.
 */
import type { LocalTimeStore } from './local-time-store.js';

export interface LocalTimeDueRunnerOptions {
  readonly store: LocalTimeStore;
  readonly notify: (body: string) => Promise<void>;
  readonly now?: () => string;
  /** Announce events that started within this window, so a slow tick cannot miss them. */
  readonly lookbackMs?: number;
}

export interface LocalTimeDueResult {
  readonly kind: 'calendar' | 'reminder';
  readonly id: string;
  readonly title: string;
}

export interface LocalTimeDueRunner {
  runOnce(): Promise<readonly LocalTimeDueResult[]>;
}

const DEFAULT_LOOKBACK_MS = 5 * 60_000;

function formatInstant(value: string): string {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : value;
}

export function createLocalTimeDueRunner(options: LocalTimeDueRunnerOptions): LocalTimeDueRunner {
  const now = options.now ?? (() => new Date().toISOString());
  const lookbackMs = options.lookbackMs ?? DEFAULT_LOOKBACK_MS;

  async function runOnce(): Promise<readonly LocalTimeDueResult[]> {
    const at = now();
    const atMs = Date.parse(at);
    const announced: LocalTimeDueResult[] = [];

    const reminders = options.store.listReminders()
      .filter((item) => item.status !== 'completed' && item.firedAt === null && Date.parse(item.dueAt) <= atMs);
    for (const item of reminders) {
      try {
        await options.notify(
          `提醒：${item.title}（计划时间 ${formatInstant(item.dueAt)}）${item.note ? `\n${item.note}` : ''}`,
        );
        options.store.markFired('reminder', item.id, at);
        announced.push(Object.freeze({ kind: 'reminder', id: item.id, title: item.title }));
      } catch {
        // Leave it unfired: the next tick retries.
      }
    }

    const events = options.store.listCalendarEvents()
      .filter((item) => item.status === 'scheduled'
        && item.firedAt === null
        && Date.parse(item.startAt) <= atMs
        && Date.parse(item.startAt) >= atMs - lookbackMs);
    for (const item of events) {
      try {
        await options.notify(
          `日程开始：${item.title}（${formatInstant(item.startAt)}${item.location ? `，${item.location}` : ''}）`,
        );
        options.store.markFired('calendar', item.id, at);
        announced.push(Object.freeze({ kind: 'calendar', id: item.id, title: item.title }));
      } catch {
        // Leave it unfired: the next tick retries.
      }
    }

    return Object.freeze(announced);
  }

  return Object.freeze({ runOnce });
}
