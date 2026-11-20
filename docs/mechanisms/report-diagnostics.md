# Report diagnostics

## What it is

Every report carries `diagnostics`: one flat object the server builds from what it holds, so the
maintainer can tell from a report which versions run, how the sources are doing and what the window saw.
Keys and values are closed: a key from the list below, a value that is a flag, an exact count, a version,
a closed code or a short list of those. No workspace, source, row, person, account, link or error text
ever goes in. The relay renders the block grouped by the key's first segment, `channel` first. RMA-383
built the first block; RMA-481 replaced it with this one.

## Where it lives

| File | Role |
|---|---|
| `lib/diagnostics.mjs` | `buildDiagnostics`, the block itself; `failureToken`, `channelOf`, `sourceType`, `fitForRelay` |
| `lib/source-stats.mjs` | `openSourceStats`, the per-type poll record |
| `lib/api.mjs` | `POST /api/feedback` builds the block for a preview and a send; `POST /api/client` keeps the window's last description |
| `lib/workspace.mjs` | `diagnosticFacts()` per workspace, and `onPoll(type, code)` after every poll of every source |
| `server.mjs` | opens the source statistics and flushes them on quit and restart |
| `web/src/lib/window-report.ts` | `describeWindow`: the window's counts for a report |
| `web/src/lib/client-report.ts` | `describeClient`: browser, display, locale, time zone, theme and mode |
| `web/src/store.ts` | `clientHere`, sent to `POST /api/client` on every stream connection |

## The keys

| Group | Keys | When |
|---|---|---|
| `channel` | `window`, `api`, `mcp:claude-code`, `mcp:claude-desktop`, `mcp:other` | always |
| `versions` | `monitor`; `plugin` (the last `X-Whose-Turn-Plugin` header, `old_no_header` on a Claude report without one); `plugin_knows` (the monitor version the skill knows) | `plugin` from Claude or once seen |
| `monitor` | `uptime_min` | always |
| `client` | `age_min`: minutes since the window description this report carries, `none` without one | not from the window |
| `update` | `state` when not idle; `pinned` | when set |
| `settings` | each of the four monitor settings that differs from its default | when changed |
| `setup` | `workspaces`, `parked`, `paused`, `custom_rules`, `workflow_runs_off` | always |
| `sources.<type>` | `count`, `state` (`ok` or the worst current code), `failing`, `last_ok_min`, `last_fail_min`, `polls_24h`, `codes_24h` (`CODE:n`, worst first), `fail` (at most two failure tokens) | per type with a source in a workspace that is not paused |
| `window` | `console_errors`, `stream_reconnects`, `stream_last_event_minutes`, `api_failures` | from the window |
| `agent` | `tools` (the plugin's own tools, the report and reports tools left out), `errors` | from Claude |
| `diag` | `error`: the blocks that threw | when one did |

A source type is a built-in connector type or `other`. A failure token is
`type:CODE[:part][:partCODE][:status][:class][:limit][:resetNm]` (ADR 0017). Every count is exact.

## How it behaves

**The source statistics.** `openSourceStats` keeps, per source type, the time of the last poll that
failed in nothing and of the last that failed in anything, a partial failure included, plus the polls and
failure codes of each hour for the last 24 hours. They sit in `<data>/source-stats.json`, written a
minute after a poll and on quit or restart, and a damaged entry is dropped on load.

**The window client.** The window posts `clientHere()` to `POST /api/client` each time its stream opens.
The server keeps the last one in memory. A report from the window carries the description the window
sends with it. Any other report carries the kept one with its age in `client.age_min`, and leaves it out
when it is older than a day or no window has connected since the server started. The description goes
into the report's `environment`, checked field by field by `clientOf` in `lib/feedback.mjs`.

**Fitting the relay.** `fitForRelay` drops any key or value the relay would refuse and cuts lists to ten
and keys to sixty, so a block never sinks a report. With every built-in type failing at once the block
stays under sixty keys; a test holds that.

**Preview.** A preview builds the block once and hands back a token; a send with that token within
fifteen minutes carries exactly the previewed block, which is what the Report sheet shows under What is
sent.

**Not yet in the block.** The Claude Code version and the call kind wait for the plugin to send them
(RMA-482). The rule id and facts of a row wait for a way to report from a row (RMA-485).

## What obliges an update

A key added, renamed or dropped; a change to what a value may hold; a change to where the window
description comes from or how long it is kept; a change to how the source statistics count.
