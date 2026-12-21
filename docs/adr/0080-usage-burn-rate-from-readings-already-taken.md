# 80. Usage burn rate comes from readings already taken

Status: accepted

Hovering or focusing a percentage Usage Meter shows how fast it is being used
and whether it is likely to run out before its reset. The figures come from
readings the app took for its own display. Nothing polls a provider to collect
them.

## Context

The period tick compares usage with elapsed time. It cannot show that a quiet
start was followed by a burst: 30% used with 90 minutes left of a 5-hour window
is well behind the tick, and still runs out early at 10% every ten minutes.
Answering that needs at least two readings.

Buildmesh reads usage when the Usage view opens, on Refresh, and when a phone
asks, with a five-minute cache in front. The endpoints are undocumented, and
users of Anthropic's `/api/oauth/usage` have reported persistent 429 responses
when polling it ([report 31637](https://claudeissues.com/issue/31637-bug-api-oauth-usage-endpoint-aggressively-rate-limits-making-usage-monitoring-un),
[report 30930](https://claudeissues.com/issue/30930-bug-api-oauth-usage-endpoint-returns-persistent-429-for-claude-max-users-retry-a)).
We found no published safe interval.

## Decision

1. **Every live reading is a sample.** The last-known store (ADR-0037) keeps
   `{ meter, at, usedPercent, resetsAt }` for 48 hours. `at` is when the provider
   answered. The five-minute cache keeps that time with the reading, so a cache
   hit is recorded as the same sample and does not read as a pause in usage.
   `ProviderMeters.readAt` carries the time of the percentage on screen.
2. **No background reads.** No timer, and no read on hover.
3. **Spans are reported as they are.** The card compares with the reading
   nearest an hour old and labels the actual gap ("Last 47m"). In a window of a
   day or less it also compares with one nearest 15 minutes old. Under five
   minutes is not compared, since providers may report whole percents.
4. **Only one window is compared.** A different reset time, or a percentage that
   fell, ends the comparison. The store is keyed by provider, so after an
   account switch this is also what separates the two accounts.
5. **The forecast matches the window's length.** A window of a day or less uses
   the faster of its recent rates, so an hour's average cannot hide a burst. A longer one uses a rate over at least six hours, so one busy
   hour is not extended across days. Without such a rate the forecast uses the
   window average and says so.

## Alternatives considered

- **Poll on a fixed or jittered interval.** Rejected: it risks the 429s above,
  which would also take away the reading the user asks for, to improve a detail
  shown on hover.
- **Read usage limits from the harness's own local output.** Claude Code passes
  `rate_limits` to a status line command and Codex records them in its rollout
  files. Neither costs a request. Deferred: each needs its own reader, which can
  add samples to the same store later.
- **Show the rate on the meter itself.** Deferred: the meter is already dense at
  240px, and the detail is needed only when the user asks.

## Consequences

- With no earlier reading in the window there is no recent rate. The card says
  so and asks for another refresh after five minutes. A long gap between
  readings averages out a burst inside it, which the labelled span makes
  visible.
- The store file grows with history, bounded to about one sample per meter per
  five minutes over 48 hours.
- `ProviderMeters.history` and `readAt` are additive. The mobile Usage screen
  receives them and does not show them.

## Verification

`last_known_history_tests.rs` covers persistence, expiry, spacing and files
written before history existed. `catalog_read_at_tests.rs` covers the time a
cache hit reports. `tests/unit/usage-burn.test.ts` covers the arithmetic, and
`tests/unit/usage-burn-card.test.tsx` the hover and keyboard behaviour.
