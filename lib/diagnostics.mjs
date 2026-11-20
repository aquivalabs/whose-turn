/** A report's machine-collected context: closed keys, closed values and exact counts, never a name, key, title, link or error text. docs/mechanisms/report-diagnostics.md, RMA-481. */
import { join } from 'node:path';
import { readJson, writeJson } from './store.mjs';
import { FAILURE_CODES, GENERIC_CLASSES, bySeverity, isFailure } from './failure.mjs';
import { CONNECTORS } from '../connectors/index.mjs';
import { VERSION as SEMVER } from './update.mjs';
import { HOUR, MINUTE, intInRange, isObject } from './text.mjs';

const CHANNELS = ['window', 'api', 'mcp:claude-code', 'mcp:claude-desktop', 'mcp:other'];
/** The plugin's MCP tool names a report may carry; `scripts/skill-knows-release.mjs` refuses a release while they differ from the plugin's. */
export const AGENT_TOOLS = ['whose_turn_summary', 'whose_turn_state', 'whose_turn_inbox', 'whose_turn_todos', 'whose_turn_mark_handled', 'whose_turn_unmark_handled', 'whose_turn_mark_read', 'whose_turn_refresh', 'whose_turn_update', 'whose_turn_restart', 'whose_turn_quit', 'whose_turn_start', 'whose_turn_config', 'whose_turn_workspace_visibility', 'whose_turn_notifications', 'whose_turn_settings', 'whose_turn_whats_new', 'whose_turn_feedback', 'whose_turn_reports'];
/** The tools a report is filed and read with, which say nothing about what went wrong before it. */
const SELF_TOOLS = ['whose_turn_feedback', 'whose_turn_reports'];

const MAX_LIST = 10;
const WRITE_DELAY = 1000;
const MAX_KEYS = 60;
const KEY = /^[a-z][a-z0-9_.]{0,39}$/;
const TEXT = /^[A-Za-z0-9_.:+-]{0,64}$/;

/** A connector type as a report may name it: a type that declares itself reportable, else `other`, the user's own sources included. */
export const sourceType = (type) => (Object.hasOwn(CONNECTORS, type) && CONNECTORS[type].reportable ? type : 'other');

/** A failure as one report token, `type:CODE[:part][:partCODE][:status][:class][:limit][:resetNm]`: closed values and numbers only, never a message. RMA-483. */
export const failureToken = (type, code, detail = {}) => {
  const reported = sourceType(type);
  const { part, ...rest } = isObject(detail) ? detail : {};
  const failure = /** @type {{ code?: string, status?: number, error?: string, limit?: string, reset_min?: number }} */ (isFailure(rest) ? rest : {});
  const named = part === undefined ? undefined : part === 'contract' || CONNECTORS[reported]?.parts?.includes(part) ? part : 'other';
  return [
    reported,
    FAILURE_CODES.includes(code) ? code : 'UNKNOWN',
    named,
    named && failure.code,
    failure.status,
    GENERIC_CLASSES.includes(failure.error) || failure.error === 'other' ? undefined : failure.error,
    failure.limit,
    failure.reset_min === undefined ? undefined : `reset${failure.reset_min}m`,
  ].filter((value) => value !== undefined).join(':');
};

const HOURS_KEPT = 24;
const MAX_FAIL_TOKENS = 2;

/** Per source type, how its polls went: the last fully good and the last failed poll, and polls and failure codes per hour for a day, kept in `<data>/source-stats.json` across a restart. RMA-481. */
export const openSourceStats = (dataDir, now = Date.now) => {
  const file = join(dataDir, 'source-stats.json');
  const counts = (value) => isObject(value) && Object.entries(value).every(([key, count]) => (key === 'polls' || FAILURE_CODES.includes(key)) && intInRange(count, 0, 1e9));
  const saved = readJson(file, {});
  let hours = (Array.isArray(saved.hours) ? saved.hours : []).filter((entry) => isObject(entry) && Number.isInteger(entry.hour) && isObject(entry.types) && Object.values(entry.types).every(counts));
  let last = isObject(saved.last) ? Object.fromEntries(Object.entries(saved.last).filter(([, times]) => isObject(times) && Object.values(times).every(Number.isFinite))) : {};
  let timer;
  const flush = () => {
    clearTimeout(timer);
    timer = undefined;
    writeJson(file, { hours, last });
  };
  const recent = () => hours.filter((entry) => entry.hour > Math.floor(now() / HOUR) - HOURS_KEPT);
  return {
    /** One poll of one source: an empty code when nothing in it failed. */
    record: (type, code) => {
      const reported = sourceType(type);
      const hour = Math.floor(now() / HOUR);
      hours = recent();
      let entry = hours.find((candidate) => candidate.hour === hour);
      if (!entry) {
        entry = { hour, types: {} };
        hours = [...hours, entry];
      }
      const tally = (entry.types[reported] ??= { polls: 0 });
      tally.polls += 1;
      const failed = code ? (FAILURE_CODES.includes(code) ? code : 'UNKNOWN') : '';
      if (failed) {
        tally[failed] = (tally[failed] || 0) + 1;
      }
      last = { ...last, [reported]: { ...last[reported], [failed ? 'fail' : 'ok']: now() } };
      timer ??= setTimeout(flush, WRITE_DELAY).unref();
    },
    /** The last day of one source type: `{polls, codes, lastOk, lastFail}`. */
    of: (type) => {
      const codes = {};
      let polls = 0;
      for (const entry of recent()) {
        const { polls: hourPolls = 0, ...failed } = entry.types[type] || {};
        polls += hourPolls;
        Object.entries(failed).forEach(([code, count]) => { codes[code] = (codes[code] || 0) + count; });
      }
      return { polls, codes, lastOk: last[type]?.ok || 0, lastFail: last[type]?.fail || 0 };
    },
    flush,
  };
};

/** The channel a report came from: the window when it sent its own description, else the MCP client mapped to a closed name, else the API. */
export const channelOf = ({ client, from }) => {
  if (isObject(client)) {
    return 'window';
  }
  const name = String(from || '');
  if (!name.startsWith('mcp:')) {
    return 'api';
  }
  const known = { 'mcp:claude-code': 'mcp:claude-code', 'mcp:claude-ai': 'mcp:claude-desktop' };
  return known[name] || 'mcp:other';
};

const minutesSince = (at, now) => (at ? Math.max(0, Math.floor((now - at) / MINUTE)) : 'none');

const setupBlock = (facts) => ({
  'setup.workspaces': facts.length,
  'setup.parked': facts.filter((fact) => fact.hidden === 'parked').length,
  'setup.paused': facts.filter((fact) => fact.hidden === 'paused').length,
  'setup.custom_rules': facts.filter((fact) => fact.customRules).length,
  'setup.workflow_runs_off': facts.reduce((sum, fact) => sum + fact.workflowRunsOff, 0),
});

const sourcesBlock = (facts, stats, now) => {
  const polled = facts.filter((fact) => fact.hidden !== 'paused');
  const types = [...new Set(polled.flatMap((fact) => fact.sources.map(sourceType)))].sort();
  return Object.fromEntries(types.flatMap((type) => {
    const failing = polled.flatMap((fact) => fact.failures).filter((failure) => sourceType(failure.type) === type);
    const codes = [...new Set(failing.map((failure) => failure.code))].sort(bySeverity);
    const day = stats ? stats.of(type) : { polls: 0, codes: {}, lastOk: 0, lastFail: 0 };
    return Object.entries({
      count: polled.reduce((sum, fact) => sum + fact.sources.filter((source) => sourceType(source) === type).length, 0),
      state: codes[0] || 'ok',
      failing: failing.length,
      last_ok_min: minutesSince(day.lastOk, now),
      last_fail_min: minutesSince(day.lastFail, now),
      polls_24h: day.polls,
      codes_24h: Object.entries(day.codes).sort(([left], [right]) => bySeverity(left, right)).map(([code, count]) => `${code}:${count}`),
      ...(failing.length ? { fail: [...new Set(failing.map((failure) => failureToken(failure.type, failure.code, failure.detail)))].sort().slice(0, MAX_FAIL_TOKENS) } : {}),
    }).map(([key, value]) => [`sources.${type}.${key}`, value]);
  }));
};

const updateBlock = (status) => ({
  ...(status.state && status.state !== 'idle' ? { 'update.state': ['installing', 'restarting', 'failed'].includes(status.state) ? status.state : 'other' } : {}),
  ...(status.pinned ? { 'update.pinned': SEMVER.test(status.pinned) ? status.pinned : 'other' } : {}),
});

const settingsBlock = (settings, defaults) => Object.fromEntries(Object.keys(defaults)
  .filter((key) => Number.isFinite(settings[key]) && settings[key] !== defaults[key])
  .map((key) => [`settings.${key}`, settings[key]]));

const windowBlock = (window) => {
  if (!isObject(window)) {
    return {};
  }
  const count = (value) => (intInRange(value, 0, 100000) ? value : undefined);
  const block = {
    'window.console_errors': count(window.console_errors),
    'window.stream_reconnects': count(window.stream_reconnects),
    'window.stream_last_event_minutes': count(window.stream_last_event_minutes),
    'window.api_failures': Array.isArray(window.api_failures) ? window.api_failures.filter((code) => intInRange(code, 100, 599)).slice(-MAX_LIST).map(String) : undefined,
  };
  return Object.fromEntries(Object.entries(block).filter(([, value]) => value !== undefined));
};

const versionsBlock = ({ version, channel, plugin }) => {
  const agent = channel.startsWith('mcp:');
  const seen = SEMVER.test(String(plugin.seen || '')) ? plugin.seen : '';
  return {
    'versions.monitor': SEMVER.test(String(version || '')) ? version : 'unknown',
    ...(seen || agent ? { 'versions.plugin': seen || 'old_no_header' } : {}),
    ...(seen && SEMVER.test(String(plugin.knows || '')) ? { 'versions.plugin_knows': plugin.knows } : {}),
  };
};

const agentBlock = (agent) => ({
  'agent.tools': (Array.isArray(agent?.tools) ? agent.tools : []).filter((tool) => AGENT_TOOLS.includes(tool) && !SELF_TOOLS.includes(tool)).slice(-5),
  ...(intInRange(agent?.errors, 0, 1000) ? { 'agent.errors': agent.errors } : {}),
});

/** Throws away every key or value the relay would refuse, so a diagnostics block can never sink a report. */
export const fitForRelay = (diagnostics) => {
  const fits = (value) => typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value)) || (typeof value === 'string' && TEXT.test(value));
  const entries = Object.entries(diagnostics)
    .filter(([key]) => KEY.test(key))
    .map(([key, value]) => [key, Array.isArray(value) ? value.filter((item) => typeof item === 'string' && TEXT.test(item)).slice(0, MAX_LIST) : value])
    .filter(([, value]) => Array.isArray(value) || fits(value));
  return Object.fromEntries(entries.slice(0, MAX_KEYS));
};

/**
 * Builds the diagnostics of one report from in-memory state; a block that throws becomes `diag.error`. docs/mechanisms/report-diagnostics.md.
 * @example buildDiagnostics({ version, channel: 'window', workspaces, sourceStats, update, settings, defaults, window, agent, plugin, clientAt, startedAt })
 */
export const buildDiagnostics = ({ version, channel, workspaces = () => [], sourceStats = null, update = () => ({}), settings = {}, defaults = {}, window, agent, plugin = {}, clientAt = 0, startedAt = 0, now = Date.now() }) => {
  const errors = [];
  const safely = (name, collect) => {
    try {
      return collect();
    } catch {
      errors.push(name);
      return {};
    }
  };
  const reported = CHANNELS.includes(channel) ? channel : 'api';
  const facts = safely('workspaces', () => ({ list: workspaces() })).list || [];
  const diagnostics = {
    channel: reported,
    ...safely('versions', () => versionsBlock({ version, channel: reported, plugin })),
    ...(startedAt ? { 'monitor.uptime_min': minutesSince(startedAt, now) } : {}),
    ...(reported === 'window' ? {} : { 'client.age_min': minutesSince(clientAt, now) }),
    ...safely('update', () => updateBlock(update())),
    ...safely('settings', () => settingsBlock(settings, defaults)),
    ...safely('setup', () => setupBlock(facts)),
    ...safely('sources', () => sourcesBlock(facts, sourceStats, now)),
    ...safely('window', () => (reported === 'window' ? windowBlock(window) : {})),
    ...safely('agent', () => (reported.startsWith('mcp:') ? agentBlock(agent) : {})),
  };
  return fitForRelay(errors.length ? { ...diagnostics, 'diag.error': errors } : diagnostics);
};
