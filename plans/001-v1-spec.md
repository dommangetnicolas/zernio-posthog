# zernio-posthog — v1 specification

Status: draft · 2026-12-18

## 1. Goal

An open-source Next.js service, deployed on Vercel, that receives [Zernio](https://zernio.com) webhooks and sends the metric history of social posts (TikTok, Instagram) to [PostHog](https://posthog.com) as events.

It lets a team put social posts next to app installs, sign-ups or revenue in one PostHog dashboard.

Non-goals for v1:

- Publishing or scheduling posts (Zernio does that).
- Account-level metrics (followers, demographics).
- Platforms other than TikTok and Instagram (the code should not block adding them).
- A UI. The service is headless; configuration is by environment variables.

Unofficial project, not affiliated with Zernio or PostHog. License: MIT.

## 2. Zernio facts this design relies on

From the Zernio API v2 docs and a test call on a real TikTok account (2026-12-18):

- Base URL `https://api.zernio.com/v2`, auth `Authorization: Bearer sk_…`. One API key per Zernio workspace.
- `GET /v2/metrics/posts` returns per-post metrics: `views`, `likes`, `comments`, `shares`, `saves`, `averageWatchTime`, `totalWatchTime`, `completionRate`, `follows`, `profileViews`… Metrics a platform does not report are `null`. `reach` came back as `0` on TikTok and must not be relied on.
- `include=post` adds `mediaType` (e.g. `carousel`). `include=samples` adds one reading per Zernio sync (`syncedAt`, `views`, `likes`, `comments`, `shares`, `saves`, `watchSeconds`, `completionRate`), but **only when the request is scoped by `postId` / `platformPostId`, 10 ids at most per request** (OpenAPI spec).
- `changedSince` is a change feed: pass `now` to get a cursor, then each `nextCursor`. Changes are kept 7 days; a cursor older than 6 days is rejected (`400`, `details.reason = "cursor_expired"`). `nextCursor` is never null on this feed.
- Zernio syncs an account in the background. Docs say about every 90 minutes; observed on TikTok: about every 4 hours. There is no endpoint to force a sync.
- Webhook `analytics.synced` fires per account after each sync. **It carries no metrics**: account info, `syncedAt`, `postsUpdated`. Webhook `post.platform.published` fires when a post goes live on one platform.
- Webhooks are signed (Standard Webhooks: `webhook-id`, `webhook-timestamp`, `webhook-signature`, secret `whsec_…`). Zernio expects a 2xx within 5 s, retries 7 times over about 51 h, and disables an endpoint after 3 days and 20 consecutive failures.
- Rate limits: 60 calls/min for 0–2 connected accounts, 600/min for 3+. `429` comes with `Retry-After`.
- TikTok saves, watch time, completion rate and follows only exist on TikTok for Business connections, and are filled 24–48 h after posting. Instagram views and likes are totals only.
- Analytics needs a usage-based plan or the Analytics add-on; otherwise `402 analytics_addon_required`.

Checked in the OpenAPI spec during implementation: the v2 `analytics.synced` payload is `data.object = { id, accountId, syncedAt, postsUpdated }`; `changedSince` rows are one per post sync, with `syncedAt` and `metrics`, but without post id, url or media type (the service joins them from the metrics and posts lists). Still to verify: Instagram on a real account.

## 3. Architecture

```
Zernio workspace(s) ──analytics.synced────────▶ POST /api/webhooks/zernio/[workspace]
                    ──post.platform.published─▶     │ 1. verify signature, reject if > 5 min old
                                                    │ 2. respond 200 immediately
                                                    │ 3. process in after()
                                                    ▼
                                          sync(workspace, account)
                                            ├─ Upstash configured? → cursor mode
                                            └─ otherwise           → stateless mode
                                                    ▼
                                          PostHog POST /batch/ (deterministic uuids)

Vercel Cron (daily) ──▶ GET /api/cron/reconcile  → stateless sync of every workspace
```

### 3.1 Stateless mode (default)

On each `analytics.synced`:

1. List the account's posts published in the last `LOOKBACK_DAYS` (`GET /v2/metrics/posts?accountId=…&fromDate=…&include=post`).
2. Fetch their samples in batches of 10 post ids (`include=samples`), and their tags and usernames from `GET /v2/posts`.
3. Keep samples with `syncedAt` in the last 24 h (webhook) or all of them (daily reconcile).
4. Map each sample to a `zernio_post_metrics` event and send.

Nothing is stored. Duplicates are prevented by deterministic uuids (§4.3). A missed webhook is covered by the next one and by the daily reconcile.

### 3.2 Cursor mode (optional, Upstash Redis)

Active when `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN` are set (Vercel Marketplace integration; the free tier is far above what this needs).

Keys, per workspace:

| Key | Value | TTL |
|---|---|---|
| `zp:{workspace}:cursor` | last `nextCursor` | 6 days |
| `zp:{workspace}:lock` | lock holder id | 300 s (longer than a sync can run) |

On each `analytics.synced`:

1. Take the lock (`SET NX EX 300`). If it is held, return: the running sync will pick the data up.
2. Read the cursor. If missing or rejected as expired, run a stateless sync over the full lookback, then initialise the cursor with `changedSince=now`.
3. Page through `changedSince` until the feed is drained, map rows to events.
4. Send to PostHog. **Only after a successful send**, save the new cursor.
5. Release the lock.

The daily reconcile always runs in stateless mode, in both modes.

### 3.3 Mode reporting

The active mode is logged at startup and returned by `GET /api/health` (no secrets).

## 4. PostHog events

### 4.1 `zernio_post_metrics`

One event per post per Zernio sync.

| Field | Value |
|---|---|
| `event` | `zernio_post_metrics` |
| `distinct_id` | `zernio_post:{platform}:{platformPostId}` |
| `timestamp` | sample `syncedAt` |
| `uuid` | deterministic, see §4.3 |

Properties:

| Property | Source |
|---|---|
| `$process_person_profile` | `false` (no person is created) |
| `$geoip_disable` | `true` (the server's location says nothing about the post) |
| `zernio_workspace` | workspace slug from config |
| `zernio_post_id`, `zernio_profile_id`, `zernio_account_id` | Zernio ids |
| `platform` | `tiktok`, `instagram` |
| `platform_post_id`, `platform_post_url` | platform ids |
| `account_username` | e.g. `my.brand` |
| `media_type` | `include=post` → `mediaType` |
| `tags` | Zernio post tags (array) |
| `published_at` | ISO date |
| `hours_since_published` | `syncedAt − publishedAt`, in hours, 1 decimal |
| `views`, `likes`, `comments`, `shares`, `saves` | sample values, `null` kept as absent |
| `avg_watch_seconds`, `completion_rate` | sample values (`watchSeconds` is the average watch time per view) |

Metrics are **cumulative**. Queries must take the latest value per post (`argMax(views, timestamp)`), never `count()` or `sum()` over raw events.

### 4.2 `zernio_post_published`

From `post.platform.published`. Same `distinct_id` scheme, `timestamp` = `publishedAt`, properties: workspace, ids, platform, url, username, media type, tags. Lets a dashboard list posts even before their first metrics.

### 4.3 Deterministic uuid

`uuid = UUIDv5(namespace, "{event}:{platform}:{platformPostId}:{timestamp ISO}")`, with a fixed namespace constant in the code.

A replayed event has the same uuid, distinct id, event name and timestamp, so PostHog collapses it (PostHog docs: same uuid, event, distinct id and UTC day of timestamp; the later copy wins). This collapse is not immediate (it happens on storage merges): queries must stay correct with temporary duplicates, which `argMax` does. Within one request, a repeated uuid is dropped or rejects the request, so the service dedupes each batch first.

## 5. Configuration

| Variable | Required | Description |
|---|---|---|
| `ZERNIO_WORKSPACES` | yes | JSON: `{ "<slug>": { "apiKey": "sk_…", "webhookSecret": "whsec_…" } }` |
| `POSTHOG_API_KEY` | yes | project API key (`phc_…`) |
| `POSTHOG_HOST` | no | default `https://us.i.posthog.com`; EU: `https://eu.i.posthog.com` |
| `LOOKBACK_DAYS` | no | default `7` |
| `CRON_SECRET` | yes | protects `/api/cron/reconcile` (Vercel sends it as a bearer token) |
| `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN` | no | enable cursor mode |

The workspace slug in the webhook URL selects the API key and secret. An unknown slug returns the same `401` as a bad signature, so slugs cannot be guessed. Lookups use own keys only (`__proto__`, `constructor` find nothing).

A verified `webhook-id` is remembered for 15 minutes (longer than the 5-minute signature tolerance): a replay gets `200 {"duplicate": true}` and is not processed. Ids are kept in Upstash when configured, shared by all instances, else in the instance's memory (best effort). If the store fails, the webhook is accepted.

## 6. Routes

| Route | Method | Auth | Purpose |
|---|---|---|---|
| `/api/webhooks/zernio/[workspace]` | POST | webhook signature | receive Zernio events |
| `/api/cron/reconcile` | GET | `CRON_SECRET` | daily stateless sync of all workspaces |
| `/api/health` | GET | none | mode, number of workspaces, version (no slugs, no secrets) |

Unhandled webhook types get `200` and are ignored, so Zernio does not retry them.

## 7. Reliability

- Signature check on the raw body; reject timestamps more than 5 minutes off.
- Respond within 5 s; work runs in Next.js `after()`.
- Zernio `429`: wait `Retry-After`, retry up to 3 times. `5xx`: exponential backoff, 3 tries.
- PostHog batches of at most 500 events, retried on `5xx`.
- Structured JSON logs: workspace, account, mode, posts read, events sent, duration.
- README recommends a PostHog alert on "no `zernio_post_metrics` for 12 h".

## 8. Vercel notes

- Hobby is for non-commercial use; commercial use needs Pro.
- Hobby allows one cron run a day, enough for the reconcile.
- Function duration: keep a full stateless sync of one workspace well under the plan limit; process workspaces one per invocation if needed.

## 9. Repository

- Next.js (App Router), TypeScript, no UI beyond a minimal landing page.
- `lib/zernio/` (client, types), `lib/posthog/` (batch sender), `lib/sync/` (stateless, cursor), `lib/webhooks/` (signature).
- Tests (Vitest): signature verification, sample → event mapping, uuid determinism, cursor mode with an in-memory Redis (expired cursor, held lock, PostHog failure keeps the old cursor), stateless mode.
- `.env.example`, MIT `LICENSE`, README with a Deploy to Vercel button, Zernio webhook setup, and example PostHog SQL.

## 10. Example query (README)

Daily views gained per account, from cumulative readings:

```sql
WITH latest AS (
  SELECT
    properties.platform_post_id AS post,
    properties.account_username AS account,
    toDate(timestamp) AS day,
    argMax(toInt(properties.views), timestamp) AS views
  FROM events
  WHERE event = 'zernio_post_metrics'
    AND timestamp >= now() - INTERVAL 30 DAY
  GROUP BY post, account, day
)
SELECT day, account,
       sum(views - lagInFrame(views, 1, 0) OVER (PARTITION BY post ORDER BY day)) AS views_gained
FROM latest
GROUP BY day, account
ORDER BY day, account
```

(The README holds the final version, checked against PostHog.)

## 11. Open questions

1. Send a real test delivery (`POST /v2/webhooks/{id}/tests`) once deployed.
2. Test Instagram on a real account.
