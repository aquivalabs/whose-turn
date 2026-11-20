// What the window measures about itself for a report: counts and statuses, never text from the page. docs/mechanisms/report-diagnostics.md.

export interface WindowReport {
  console_errors: number;
  stream_reconnects: number;
  stream_last_event_minutes?: number;
  api_failures: number[];
}

interface WindowEnv {
  consoleErrors: number;
  reconnects: number;
  lastEventAt: number;
  now: number;
  apiFailures: number[];
}

const MAX_FAILURES = 10;
const MINUTE = 60000;
let failures: number[] = [];

/** Remembers the HTTP status of a refused API call; only the last ten are kept. */
export const trackApiFailure = (status: number) => {
  failures = [...failures, status].slice(-MAX_FAILURES);
};

/** The statuses of the last refused API calls, oldest first. */
export const recentApiFailures = (): number[] => failures;

/** The window's snapshot for a report, taken when the Report sheet opens. */
export const describeWindow = (env: WindowEnv): WindowReport => ({
  console_errors: env.consoleErrors,
  stream_reconnects: Math.max(0, env.reconnects - 1),
  ...(env.lastEventAt ? { stream_last_event_minutes: Math.floor((env.now - env.lastEventAt) / MINUTE) } : {}),
  api_failures: env.apiFailures,
});
