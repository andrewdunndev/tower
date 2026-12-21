# Changelog

## Unreleased

- An http check must say what a healthy answer is: at least one of `expect_status`, `contains` or `json`. A config with an http check that has none, or only `absent`, fails validation, so it must be fixed before the next deploy. `"expect_status": 200` keeps what such a check did until now. A check without `expect_status` still expects 200.
- A `DOWN` mail names the cause in its subject when the failure reason shows one (`DOWN: web.example.com, origin TLS failed`), and the body says how many other checks are up and which are down. When two or more checks failed the same way within 10 minutes, the mail opens with the likely shared cause and what to look at. The `DIGEST` adds a line under each down check with its cause, reason and start. A mail names only the checks routed to its own address and counts the others; in the `DIGEST`, which goes to `alert.to`, a check whose `to` leaves that address out is now counted instead of named. When mail is sent does not change, and neither do the page and `/api/status`.
- `npm run deploy` tags each Worker version with the instance's commit, ending in `-dirty` when deployed files have uncommitted edits, and names the tower commit in the version message. An instance outside git gets no tag.
- New `npm run plan -- <instance>` compares what is live with the working tree: tower commits, the config diff, pending migrations and check ids that gain or lose history. It only reads. `--from <commit>[:<tower commit>]` compares with named commits and needs no credentials. Versions deployed before this release have no tag; use `--from` until the next deploy.
- New optional `recovery` (default `true`) on a check and on a relay. `"recovery": false` mails the `DOWN` or firing and never the `UP` or resolved mail; a `DOWN` or firing still unsent when it recovers is dropped, not mailed late. Nothing changes unless it is set.
- The `DIGEST` mails only when it differs from the last one sent: a key closed since, or the down checks, self-check lines and open keys changed. A quiet day sends no digest, so a missing digest no longer signals an outage; the first digest after a deploy always sends. Under `NEEDS ATTENTION`, new items come first under `NEW`, then `STANDING` items, each with `day <n>`. The last digest's list is kept in the `digest_seen` meta row, no migration.
- The relay firing and resolved mail body is no longer the raw `description`: it is the title, the local time, then `WHY`, `ACTION`, `COMMAND` and `DETAILS`, with a `Time Range (UTC)` line dropped. The `ALERTS` body is grouped under `FIRING`, `RESOLVED` and `STOPPED REPORTING`. A title ending `: sudo ...` loses that command in subjects, lists and the digest; the firing, resolved and `ALERTS` mails show it unwrapped.
- The `DIGEST` lists and counts `X failed` and `X failed for 2 hours` once when both are open or both closed.
- The `DIGEST` body is restructured to read at a glance: `NEEDS ATTENTION` first, then `RESOLVED SINCE LAST DIGEST`, then the summary, which still ends the body. Each entry is a title line and an indented timing line, every line under 64 characters. A key is listed once, by relay and `deduplication_key`, so the count matches the open items. Closed `<service> logged <n> warnings` keys fold into one `Warnings logged:` line. A percent in a title shows as a whole number. The subject is unchanged. The `OPEN: <relay>:` and `<title>: fired ...` line formats are gone, and the summary reads `<up>/<total> checks up - <n> relay keys fired and closed` and `Mail: <sent> sent, <dead> dead`.
- New optional `timezone` (an IANA name, default `UTC`) sets the zone of the times in the digest body. `digest` stays UTC.

## 0.10.0 (2026-11-24)

- Latency (p50, p95 and the 24-hour chart) moves from D1 to the `Ticker` object's own SQLite, which keeps 24 hours of raw samples and answers from them; the prober no longer writes `samples` to D1, and the status page no longer reads it. This cuts the D1 read from about 210M rows a day. State, history and mail stay in D1. Deploy in order, as `npm run deploy` does: migrate (`0006` adds `state.recent`, the last 5 ok times behind `slow_ms`; `0007` adds `events_check_at`), then the prober, then the page. Latency reads blank for at most 1 minute plus the page's 30 second cache after the prober deploys, then covers only the time since and fills to the full 24 hours; uptime, days, state, events and mail are unaffected. Rolling back to 0.9.0 is safe: D1 `samples` still exists, and 0.9.0 ignores `recent`; latency then shows only the time since the rollback. The unused D1 `samples` rows are dropped in a later release.
- `/beat` answers 503 when the beat call throws, instead of an unhandled error.
- `/api/status` carries `stale`, set by the prober on the window `probing stalled` uses (3 of the shortest interval plus a minute, or `stall_after`); the page's "No probe has run" banner reads it instead of a fixed 3 minutes, which showed for part of every cycle on an instance whose shortest interval is 5 minutes or more.
- Status reads events for public checks only, so private checks' events no longer add to the D1 rows read.

## 0.9.0 (2026-10-26)

- Probing runs from a Durable Object alarm that re-arms itself each minute; the cron only re-arms it. Cloudflare skipped about 15% of cron minutes. Redeploy to add the `Ticker` object.

## 0.8.0 (2026-10-26)

- New optional `stall_after` (such as `"15m"`) sets how long probing may go without a run before `probing stalled` mails, and when `/healthz` answers `stale`. Unset keeps three of the shortest interval plus a minute.

## 0.7.0 (2026-10-25)

- Self-failures mail at onset and every 3 hours while they hold, nothing on recovery: `probing stalled` (from the prober) and the new `database writes`. A bad Cloudflare API token, `results for <check>` and a full relay are digest-only; the `SELF-CHECK` mail for them is gone; they appear in the daily digest. The page Worker's hourly mail and the exact-minute digest window are gone.
- `digest` defaults to `12:00` UTC: an instance that never set it now receives a daily mail. `digest_only` no longer needs it.
- New optional `outside` Worker (`"outside": true`) polls `GET /healthz` every minute from its own Worker and database and mails `OUTSIDE CHECK FAILING` after two failing minutes, every 3 hours while it fails, and `OUTSIDE CHECK RECOVERED` once. Turning `outside` off leaves the deployed Worker running: `wrangler delete` it and its database.
- Mail is retried with backoff, 1 minute doubling to 15, and goes dead after 24 hours instead of 10 tries. A rejected recipient or sender goes dead after 3 tries. A `DOWN` whose check is still down is never dead.
- `GET /healthz` answers `200 ok` while the prober's last run is recent and no mail is dead, otherwise `503` with `stale`, `dead` or `unavailable`.
- A relay with 200 mails waiting answers `503` to a new key, so senders retry; `rejected` now means 100 open keys.
- A config whose probes cannot finish inside the shortest interval at `timeout_ms` fails validation. A config that no longer parses must be fixed before deploy.
- History of a check id missing from the config is kept for 7 days.
- `token_sha256` takes a list of up to 2 hashes, so a token rotates without a gap.
- Migration `0005_outbox_retry` adds `outbox.next_at` and drops queued legacy mail. Rolling back to 0.6.0 ignores the column, retries by attempt count again and deletes absent check ids at once.

## 0.6.0 (2026-10-24)

- Relay mail is verbatim. The subject is the sender's `title` and the body its `description`, with no label, relay name or key; the mail transport reduces the text to printable ASCII. A resolve mails under the title the key last fired with. A blank title answers `400`; titles clip at 900 characters. `STOPPED REPORTING` and `ALERTS` keep their own format.
- A `digest_only` relay tallies every key fired since the last digest, so a key that fired and resolved between digests is listed: `<title>: fired <n>, first ..., last ..., open|closed`. Migration `0004_fired` adds the tally table and a `description` column.
- A relay takes `maintenance`: keys are recorded, nothing is mailed or digested, and `GET /relay/kept` with the relay's token returns the keys firing now with their title and description.
- The `DIGEST` body always ends with a summary line: checks up, relay keys fired and closed, mail sent and dead. An all-up day is no longer blank. Rolling back to 0.5.0 ignores migration `0004_fired` and leaves `relay_fired` unpruned.

## 0.5.0 (2026-10-17)

- Mail is for outages. Self-checks no longer mail when they fail: the `DIGEST` lists a failing Cloudflare API token, `results for <check>`, `probing stalled` and a full relay while it lasts. Where the digest cannot be produced, one `SELF-CHECK FAILING` mail goes out at the digest time instead: from the page Worker when the prober does not answer (was hourly), from the prober when D1 writes fail. An instance without `digest` keeps `SELF-CHECK FAILING` as push.
- `DEPLOYED` and every `SELF-CHECK OK` mail (`probing resumed`, token, `results for <check>`, relay has room) are gone. Queued ones are dropped.
- Checks that go down or recover in the same run share one `DOWN` or `UP` mail per address, with a line per check. A single check keeps its subject.
- A relay takes `digest_only`: its keys are recorded and listed in the `DIGEST`, and nothing is mailed for them.

## 0.4.2 (2026-10-12)

- The stall alarm holds for 15 minutes after the prober is deployed: Cloudflare re-registers the cron on deploy, and the gap no longer mails `probing stalled` or `probing resumed`. A deploy that never ticks is still caught once the 15 minutes pass.

## 0.4.1 (2026-10-12)

- A slow probe no longer costs the run: checks that finished before the next tick keep their results, and a probe still running counts as no result.

## 0.4.0 (2026-10-12)

- Checks and relays take an optional `to`, one address or up to 5, in place of `alert.to`. It routes `DOWN`, `UP`, `FIRING`, `RESOLVED`, `STOPPED REPORTING` and `ALERTS`, one mail per address, each retried on its own. Deploy, digest and self-check mail stay on `alert.to`. Unsent mail to a removed address moves to the current route.
- Migration 0003 adds `outbox.to`. Rolling back to 0.3.2 ignores it and sends pending routed alerts to `alert.to`.

## 0.3.3 (2026-10-12)

- Self-checks allow a minute of cron slack: an uneven or skipped Cloudflare cron tick no longer mails `SELF-CHECK OK: probing resumed`, and stalled, stuck and database-writes alarms wait three intervals plus a minute.

## 0.3.2 (2026-10-11)

- Relay and alert mail drop emoji and other non-ASCII (accented letters keep their base letter) instead of printing `?`.

## 0.3.1 (2026-10-11)

- The check name column has a fixed width. A name that does not fit is cut with an ellipsis and shows in full as a tooltip, instead of breaking mid-word and doubling the row.

## 0.3.0 (2026-10-11)

- Self-checks mail `SELF-CHECK FAILING: results for <check>` when a check has no conclusive result for three of its intervals, and an OK when it recovers. `/api/status` `self` and the page banner list a stuck public check.
- The page Worker has its own minute cron that asks the prober to `watch` its last run, so a stall alert survives a dead prober cron. A prober that does not answer reads `unavailable` at `/healthz`, which the optional `outside` Worker mails.
- No migration. Roll back both Workers together: 0.2.0 mails a pending stuck row as `DOWN`.

## 0.2.0 (2026-10-11)

- Relays: `POST /relay/incident` takes the incident.io alert-event body (HyperDX sends it) and mails `FIRING`, `RESOLVED` and, after `grace` without a report, `STOPPED REPORTING`.
- Self-checks mail a deploy notice, an optional daily `digest`, a failing Cloudflare API token and failing database writes. `/api/status` gains `self`, and the page shows a banner for a failing self-check or delayed alert mail.
- `npm run deploy` migrates the database before deploying when it exists. Never roll back below 0.2.0: 0.1.0 prunes relay and self-check mail and answers `405` on `/relay/*`.

## 0.1.0 (2026-10-11)

- A required instance `name` derives the Worker, service binding and D1 names, so instances share an account without colliding. `title`, `favicon.svg` and `theme.css` shape the page.
- Two Workers: a prober that checks on a cron and owns the D1 database, and a page that renders the status page and `/api/status` through Workers RPC. The page holds no secrets and no storage.
- Five check types: http, tcp, dns, tls and heartbeat, each with its own interval and `down_after` and `up_after` thresholds.
- One config file per instance, `tower.json`, validated with plain-language messages. Maintenance windows and incident write-ups are Markdown notes.
- One alert mail per change through Email, retried up to 10 times.
- `npm run deploy -- <instance>` stages, deploys both Workers and applies migrations.
- `/api/status` reports `last_run`, `outbox_oldest_unsent_at`, `dead_outbox` and `stuck` for external monitoring.
- Public surfaces carry names only, never URLs, hosts, ports or failure reasons.
