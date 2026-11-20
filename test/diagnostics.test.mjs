import { mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { fakeSource } from './fixtures/fake-source.mjs';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildDiagnostics, channelOf, fitForRelay, sourceType } from '../lib/diagnostics.mjs';
import { openSourceStats } from '../lib/source-stats.mjs';
import { RateLimited, failureCode } from '../lib/failure.mjs';
import { ContractError } from '../lib/contract.mjs';
import { createWorkspace } from '../lib/workspace.mjs';
import { CONNECTORS } from '../connectors/index.mjs';
import { DEFAULT_RULES } from '../lib/config.mjs';
import { DEFAULT_LIMITS } from '../lib/health.mjs';
import './fixtures/demo-connector.mjs';
import { scratchDir } from './fixtures/scratch.mjs';

const MINUTE = 60000;
const NOW = Date.parse('2026-11-06T12:00:00Z');
const KEY = /^[a-z][a-z0-9_.]{0,39}$/;
const TEXT = /^[A-Za-z0-9_.:+-]{0,64}$/;

const fact = (extra = {}) => ({ hidden: '', failures: [], sources: ['github'], customRules: false, workflowRunsOff: 0, ...extra });
const DEFAULTS = { poll_seconds: 60, history_days: 14, stale_minutes: 15, failing_polls: 3 };

const relayAccepts = (diagnostics) => {
  assert.ok(Object.keys(diagnostics).length <= 60);
  for (const [key, value] of Object.entries(diagnostics)) {
    assert.match(key, KEY);
    const values = Array.isArray(value) ? value : [value];
    assert.ok(values.length <= 10, key);
    for (const item of values) {
      assert.ok(typeof item === 'boolean' || Number.isFinite(item) || (typeof item === 'string' && TEXT.test(item)), `${key}: ${item}`);
    }
  }
};

test('a failed poll is named by a closed code from its class and upstream status, never from its text', () => {
  const status = (code) => Object.assign(new Error('secret-host.example said no'), { upstreamStatus: code });
  assert.equal(failureCode(new RateLimited('429')), 'RATE_LIMITED');
  assert.deepEqual([401, 403, 404, 500, 503, 418].map((code) => failureCode(status(code))), ['UNAUTHENTICATED', 'FORBIDDEN', 'NOT_FOUND', 'UPSTREAM_5XX', 'UPSTREAM_5XX', 'UNKNOWN']);
  assert.equal(failureCode(Object.assign(new Error('x'), { name: 'TimeoutError' })), 'TIMEOUT');
  assert.equal(failureCode(new SyntaxError('Unexpected token')), 'PARSE_FAILED');
  assert.equal(failureCode(new ContractError('Adapter board', ['id must be a string'])), 'PARSE_FAILED');
  assert.equal(failureCode(new Error('UNAUTHENTICATED')), 'UNKNOWN');
  assert.equal(failureCode(undefined), 'UNKNOWN');
});

test('a source type is a built-in connector or other', () => {
  assert.equal(sourceType('github'), 'github');
  assert.equal(sourceType('acme-internal'), 'other');
  assert.equal(sourceType('module'), 'other');
  assert.equal(sourceType('file'), 'other');
  assert.equal(sourceType('constructor'), 'other');
});

test('the channel is the window, a known Claude client, another MCP client, or the API, and never the raw client name', () => {
  assert.equal(channelOf({ client: { theme: 'dark' }, from: 'mcp:claude-code' }), 'window');
  assert.equal(channelOf({ from: 'mcp:claude-code' }), 'mcp:claude-code');
  assert.equal(channelOf({ from: 'mcp:claude-ai' }), 'mcp:claude-desktop');
  assert.equal(channelOf({ from: 'mcp:acme-bot' }), 'mcp:other');
  assert.equal(channelOf({ from: 'caller' }), 'api');
  assert.equal(channelOf({}), 'api');
});

test('source statistics keep a day of polls and codes per type, the last good and failed poll, and survive a restart', () => {
  // Setup
  const dir = scratchDir('wt-diag-');
  let clock = NOW - 30 * 60 * MINUTE;
  const stats = openSourceStats(dir, () => clock);
  // Exercise
  stats.record('github', 'RATE_LIMITED');
  clock = NOW - 2 * 60 * MINUTE;
  stats.record('github', '');
  stats.record('github', 'PARTIAL');
  stats.record('acme-internal', 'made-up');
  clock = NOW - 10 * MINUTE;
  stats.record('github', 'PARTIAL');
  stats.flush();
  clock = NOW;
  const reopened = openSourceStats(dir, () => clock);
  // Verify
  assert.deepEqual(reopened.of('github'), { polls: 3, codes: { PARTIAL: 2 }, lastOk: NOW - 120 * MINUTE, lastFail: NOW - 10 * MINUTE });
  assert.deepEqual(reopened.of('other'), { polls: 1, codes: { UNKNOWN: 1 }, lastOk: 0, lastFail: NOW - 120 * MINUTE });
  assert.deepEqual(reopened.of('jira'), { polls: 0, codes: {}, lastOk: 0, lastFail: 0 });
});

test('source statistics ignore a damaged file and reach the disk a minute after a poll without a flush', () => {
  // Setup
  mock.timers.enable({ apis: ['setTimeout'] });
  const dir = scratchDir('wt-diag-');
  const file = join(dir, 'source-stats.json');
  writeFileSync(file, JSON.stringify({ hours: [{ hour: 'x' }, { hour: 1, types: { github: { polls: -1 } } }], last: { github: { ok: 'yesterday' } } }));
  const stats = openSourceStats(dir, () => NOW);
  // Exercise
  stats.record('jira', 'TIMEOUT');
  const before = JSON.parse(readFileSync(file, 'utf8')).hours.length;
  mock.timers.tick(60000);
  // Verify
  assert.equal(before, 2);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { hours: [{ hour: Math.floor(NOW / 3600000), types: { jira: { polls: 1, TIMEOUT: 1 } } }], last: { jira: { lastFail: NOW } } });
  assert.equal(existsSync(file), true);
  mock.timers.reset();
});

test('a window report carries versions, uptime, changed settings, setup counts, each source type and the window counts, all in the relay limits', () => {
  // Setup
  const stats = { of: (type) => (type === 'jira' ? { polls: 40, codes: { TIMEOUT: 1, UNAUTHENTICATED: 3 }, lastOk: NOW - 3 * 60 * MINUTE, lastFail: NOW - MINUTE } : { polls: 50, codes: {}, lastOk: NOW - MINUTE, lastFail: 0 }) };
  // Exercise
  const diagnostics = buildDiagnostics({
    version: '1.0.0-beta.1', channel: 'window', now: NOW, startedAt: NOW - 95 * MINUTE, sourceStats: stats, defaults: DEFAULTS,
    plugin: { seen: '1.0.13', knows: '1.0.0-beta.1' },
    update: () => ({ current: '1.0.0-beta.1', latest: '1.0.0-beta.2', available: true, state: 'failed', reason: 'npm ERR! /Users/pat/secret' }),
    settings: { poll_seconds: 120, history_days: 14, stale_minutes: 15, failing_polls: 3, extra: 'x' },
    workspaces: () => [
      fact({ sources: ['github', 'jira', 'jira'], failures: [{ id: 'my-work-jira', type: 'jira', code: 'UNAUTHENTICATED' }], customRules: true, workflowRunsOff: 1 }),
      fact({ hidden: 'parked' }),
      fact({ hidden: 'paused', sources: ['linear'] }),
    ],
    window: { panel: 'dashboard', console_errors: 2, stream_reconnects: 1, stream_last_event_minutes: 0, api_failures: [502, 'x', 99, 404], scroll: { feed: 40 } },
  });
  // Verify
  relayAccepts(diagnostics);
  assert.deepEqual(diagnostics, {
    channel: 'window', 'versions.monitor': '1.0.0-beta.1', 'versions.plugin': '1.0.13', 'versions.plugin_knows': '1.0.0-beta.1', 'monitor.uptime_min': 95,
    'update.state': 'failed', 'settings.poll_seconds': 120,
    'setup.workspaces': 3, 'setup.parked': 1, 'setup.paused': 1, 'setup.custom_rules': 1, 'setup.workflow_runs_off': 1,
    'sources.github.count': 2, 'sources.github.state': 'ok', 'sources.github.failing': 0, 'sources.github.last_ok_min': 1, 'sources.github.last_fail_min': 'none', 'sources.github.polls_24h': 50, 'sources.github.codes_24h': [],
    'sources.jira.count': 2, 'sources.jira.state': 'UNAUTHENTICATED', 'sources.jira.failing': 1, 'sources.jira.last_ok_min': 180, 'sources.jira.last_fail_min': 1, 'sources.jira.polls_24h': 40, 'sources.jira.codes_24h': ['UNAUTHENTICATED:3', 'TIMEOUT:1'], 'sources.jira.fail': ['jira:UNAUTHENTICATED'],
    'window.console_errors': 2, 'window.stream_reconnects': 1, 'window.stream_last_event_minutes': 0, 'window.api_failures': ['502', '404'],
  });
  assert.doesNotMatch(JSON.stringify(diagnostics), /secret|my-work|npm|linear/);
});

test('an agent report carries the plugin version, the age of the window description, and the tools it used before the report', () => {
  // Exercise
  const diagnostics = buildDiagnostics({
    version: '1.0.0', channel: 'mcp:claude-code', now: NOW, clientAt: NOW - 42 * MINUTE, plugin: { seen: '1.0.13' },
    workspaces: () => [fact()],
    window: { console_errors: 9 },
    agent: { tools: ['whose_turn_state', 'Bash', 'whose_turn_inbox', 'whose_turn_state', 'whose_turn_todos', 'whose_turn_refresh', 'whose_turn_config', 'whose_turn_feedback', 'whose_turn_reports'], errors: 2 },
  });
  const old = buildDiagnostics({ version: 'dev build', channel: 'mcp:other', plugin: { seen: 'latest' } });
  // Verify
  relayAccepts(diagnostics);
  assert.equal(diagnostics['versions.plugin'], '1.0.13');
  assert.equal('versions.plugin_knows' in diagnostics, false);
  assert.equal(diagnostics['client.age_min'], 42);
  assert.deepEqual(diagnostics['agent.tools'], ['whose_turn_inbox', 'whose_turn_state', 'whose_turn_todos', 'whose_turn_refresh', 'whose_turn_config']);
  assert.equal(diagnostics['agent.errors'], 2);
  assert.equal('window.console_errors' in diagnostics, false);
  assert.equal(diagnostics['sources.github.last_ok_min'], 'none');
  assert.equal(old['versions.plugin'], 'old_no_header');
  assert.equal(old['versions.monitor'], 'unknown');
  assert.equal(old['client.age_min'], 'none');
  assert.deepEqual(old['agent.tools'], []);
});

test('an API report without a plugin carries no plugin version, and an idle update and default settings say nothing', () => {
  // Exercise
  const diagnostics = buildDiagnostics({ version: '1.0.0', channel: 'api', now: NOW, defaults: DEFAULTS, settings: DEFAULTS, update: () => ({ state: 'idle', available: true }) });
  // Verify
  assert.deepEqual(Object.keys(diagnostics).filter((key) => /^(versions\.plugin|update|settings)/.test(key)), []);
  assert.equal(diagnostics['setup.workspaces'], 0);
});

test('a block that throws becomes diag.error and the rest of the report still goes', () => {
  // Exercise
  const diagnostics = buildDiagnostics({
    version: '1.0.0', channel: 'made-up',
    workspaces: () => { throw new Error('/Users/pat/work broke'); },
    update: () => { throw new Error('no'); },
  });
  // Verify
  relayAccepts(diagnostics);
  assert.deepEqual(diagnostics['diag.error'], ['workspaces', 'update']);
  assert.equal(diagnostics.channel, 'api');
});

test('fitting for the relay drops bad keys and values, cuts lists to ten and keys to sixty', () => {
  const many = Object.fromEntries(Array.from({ length: 70 }, (_, index) => [`k${index}`, index]));
  assert.equal(Object.keys(fitForRelay(many)).length, 60);
  assert.deepEqual(fitForRelay({ Bad: 1, 'ok.key': 'has space', list: ['a', 'b c', ...'cdefghijklmn'], inf: Infinity, flag: false, obj: {} }), { list: ['a', ...'cdefghijk'], flag: false });
});

test('every built-in source type failing at once still fits the relay key limit', () => {
  // Setup
  const types = Object.keys(CONNECTORS).filter((type) => CONNECTORS[type].reportable);
  const failures = types.map((type) => ({ id: type, type, code: 'PARTIAL', detail: { part: 'other', code: 'RATE_LIMITED', error: 'RateLimited', status: 403, limit: 'search', reset_min: 5 } }));
  // Exercise
  const diagnostics = buildDiagnostics({
    version: '1.0.0', channel: 'mcp:claude-code', now: NOW, startedAt: NOW, defaults: DEFAULTS, settings: { poll_seconds: 15, history_days: 1, stale_minutes: 1, failing_polls: 1 },
    update: () => ({ state: 'failed', pinned: '1.0.0' }), plugin: { seen: '1.0.13', knows: '1.0.0' },
    workspaces: () => [fact({ sources: [...types, 'acme'], failures: [...failures, { id: 'acme', type: 'acme', code: 'TIMEOUT' }] })],
    agent: { tools: ['whose_turn_state'], errors: 1 },
  });
  // Verify
  relayAccepts(diagnostics);
  assert.equal('diag.error' in diagnostics, false);
  assert.ok(Object.keys(diagnostics).length < 60, `${Object.keys(diagnostics).length} keys`);
  assert.equal(diagnostics['sources.other.state'], 'TIMEOUT');
  assert.equal(diagnostics['agent.errors'], 1);
});

test('a workspace reports its facts and tells every poll of every source, good ones included', async () => {
  // Setup
  process.env.GH_TOKEN = 'stub';
  const recorded = [];
  CONNECTORS.diagflaky = fakeSource({ id: 'diagflaky', poll: async () => { throw Object.assign(new Error('pat@acme said no'), { upstreamStatus: 401 }); } });
  const built = createWorkspace(
    { id: 'n', name: 'Northwind', key_pattern: 'NW-\\d+', rules: DEFAULT_RULES, connectors: [{ type: 'demo', id: 'demo', scenario: 'northwind' }, { type: 'diagflaky', id: 'mine' }, { type: 'github', id: 'gh', workflow_runs: false, repos: [] }] },
    { dataDir: scratchDir('whose-turn-'), historyDays: 14, limits: () => DEFAULT_LIMITS, notify: () => {}, http: { fetchJson: async () => { throw Object.assign(new Error('x'), { upstreamStatus: 503 }); } }, secrets: { get: async () => 'token' }, onPoll: (type, code) => recorded.push(`${type}:${code}`) },
  );
  // Exercise
  await built.poll();
  await built.poll();
  const facts = built.diagnosticFacts();
  // Verify
  assert.deepEqual(facts.failures.map((failure) => `${failure.type}:${failure.code}`), ['diagflaky:UNAUTHENTICATED', 'github:UPSTREAM_5XX']);
  assert.deepEqual(recorded, ['demo:', 'diagflaky:UNAUTHENTICATED', 'github:UPSTREAM_5XX', 'demo:', 'diagflaky:UNAUTHENTICATED', 'github:UPSTREAM_5XX']);
  assert.deepEqual(facts.sources, ['demo', 'diagflaky', 'github']);
  assert.equal(facts.workflowRunsOff, 1);
  assert.equal(facts.customRules, false);
  delete CONNECTORS.diagflaky;
});

test('a failing source of a type that is not built in is reported as other, never by its own name (RMA-291)', () => {
  // Setup
  const facts = [fact({ sources: ['acme-internal-tracker'], failures: [{ id: 'x', type: 'acme-internal-tracker', code: 'UNKNOWN' }] })];
  // Exercise
  const diagnostics = buildDiagnostics({ version: '1.0.0', channel: 'api', now: NOW, workspaces: () => facts });
  // Verify
  assert.deepEqual(diagnostics['sources.other.fail'], ['other:UNKNOWN']);
  assert.doesNotMatch(JSON.stringify(diagnostics), /acme/);
});
