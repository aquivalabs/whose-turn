/** Per source type, how its polls went over the last day, kept across a restart. docs/mechanisms/report-diagnostics.md § The source statistics, RMA-481. */
import { join } from 'node:path';
import { readJson, writeJson } from './store.mjs';
import { FAILURE_CODES } from './failure.mjs';
import { sourceType } from './diagnostics.mjs';
import { HOUR, MINUTE, intInRange, isObject } from './text.mjs';

const HOURS_KEPT = 24;

/**
 * Opens `<data>/source-stats.json`: `record(type, code)` after each poll of a source, an empty code when nothing failed;
 * `of(type)` gives `{polls, codes, lastOk, lastFail}` for the last 24 hours; `flush()` writes now, else a minute after a poll.
 */
export const openSourceStats = (dataDir, now = Date.now) => {
  const file = join(dataDir, 'source-stats.json');
  const counts = (value) => isObject(value) && Object.entries(value).every(([key, count]) => (key === 'polls' || FAILURE_CODES.includes(key)) && intInRange(count, 0, 1e9));
  const saved = readJson(file, {});
  let hours = (Array.isArray(saved.hours) ? saved.hours : []).filter((entry) => isObject(entry) && Number.isInteger(entry.hour) && isObject(entry.types) && Object.values(entry.types).every(counts));
  const last = isObject(saved.last) ? Object.fromEntries(Object.entries(saved.last).filter(([, times]) => isObject(times) && Object.values(times).every(Number.isFinite))) : {};
  let current = hours.at(-1);
  let timer;
  const flush = () => {
    clearTimeout(timer);
    timer = undefined;
    writeJson(file, { hours, last });
  };
  const since = () => Math.floor(now() / HOUR) - HOURS_KEPT;
  return {
    record: (type, code) => {
      const reported = sourceType(type);
      const hour = Math.floor(now() / HOUR);
      if (current?.hour !== hour) {
        current = { hour, types: {} };
        hours = [...hours.filter((entry) => entry.hour > since()), current];
      }
      const tally = (current.types[reported] ??= { polls: 0 });
      tally.polls += 1;
      const failed = code && (FAILURE_CODES.includes(code) ? code : 'UNKNOWN');
      if (failed) {
        tally[failed] = (tally[failed] || 0) + 1;
      }
      (last[reported] ??= {})[failed ? 'lastFail' : 'lastOk'] = now();
      timer ??= setTimeout(flush, MINUTE).unref();
    },
    of: (type) => {
      const codes = {};
      let polls = 0;
      for (const entry of hours.filter((candidate) => candidate.hour > since())) {
        const { polls: hourPolls = 0, ...failed } = entry.types[type] || {};
        polls += hourPolls;
        Object.entries(failed).forEach(([failedCode, count]) => { codes[failedCode] = (codes[failedCode] || 0) + count; });
      }
      return { polls, codes, lastOk: last[type]?.lastOk || 0, lastFail: last[type]?.lastFail || 0 };
    },
    flush,
  };
};
