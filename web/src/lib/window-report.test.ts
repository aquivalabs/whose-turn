import { expect, it } from 'vitest';
import { describeWindow, recentApiFailures, trackApiFailure } from './window-report.ts';

const env = {
  consoleErrors: 1,
  reconnects: 3,
  lastEventAt: 1_000_000,
  now: 1_000_000 + 7 * 60000 + 5,
  apiFailures: [502],
};

it('describes the window: reconnects after the first connection and whole minutes since the last event', () => {
  expect(describeWindow(env)).toEqual({
    console_errors: 1,
    stream_reconnects: 2,
    stream_last_event_minutes: 7,
    api_failures: [502],
  });
  const quiet = describeWindow({ ...env, reconnects: 0, lastEventAt: 0 });
  expect(quiet.stream_reconnects).toBe(0);
  expect('stream_last_event_minutes' in quiet).toBe(false);
});

it('keeps only the last ten refused API calls', () => {
  for (let status = 400; status < 412; status += 1) {
    trackApiFailure(status);
  }
  expect(recentApiFailures()).toEqual([402, 403, 404, 405, 406, 407, 408, 409, 410, 411]);
});
