# zernio-posthog

Sync the metrics of your social posts from [Zernio](https://zernio.com) to [PostHog](https://posthog.com), so you can put TikTok and Instagram views next to installs, sign-ups or revenue in one dashboard.

A small Next.js service for Vercel. Zernio calls it by webhook after each analytics sync; it reads the new metric readings from the Zernio API and sends them to PostHog as events.

> Unofficial. Not affiliated with Zernio or PostHog.

## How it works

```
Zernio ──analytics.synced────────▶ /api/webhooks/zernio/<workspace> ──▶ Zernio API ──▶ PostHog /batch/
       ──post.platform.published─▶
Vercel Cron (daily) ─────────────▶ /api/cron/reconcile (full re-sync, catches anything missed)
```

- Every reading Zernio stores becomes one `zernio_post_metrics` event, timestamped at the reading.
- Each event has a deterministic uuid, so sending a reading twice never creates a lasting duplicate.
- Posts are tracked for `LOOKBACK_DAYS` (7 by default) after publishing.
- Each account also gets one `zernio_account_daily` event per day: what all its posts gained that day, whatever their age. It is the series behind "Engagement over time" in the Zernio dashboard.
- Several Zernio workspaces can share one deployment.

Two modes:

| Mode | When | Behaviour |
|---|---|---|
| Stateless (default) | no Upstash variables | On each webhook, re-reads the last 24 h of readings of the account's recent posts. No storage. |
| Cursor | `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN` (or `KV_REST_API_URL` and `KV_REST_API_TOKEN`) set | Reads only what changed since the last call (Zernio change feed). Fewer events, needs Upstash Redis (free tier is enough). |

`GET /api/health` shows the active mode. It is public, so it returns no secrets and no workspace slugs.

## Deploy

1. Fork or clone this repository and import it in Vercel.
2. Set the environment variables (see [`.env.example`](.env.example)):

   | Variable | Required | |
   |---|---|---|
   | `ZERNIO_WORKSPACES` | yes | `{"<slug>":{"apiKey":"sk_…","webhookSecret":"whsec_…"}}`, one entry per Zernio workspace |
   | `POSTHOG_API_KEY` | yes | project API key, `phc_…` |
   | `POSTHOG_HOST` | no | `https://us.i.posthog.com` (default) or `https://eu.i.posthog.com` |
   | `LOOKBACK_DAYS` | no | default `7` |
   | `CRON_SECRET` | yes | any long random string; protects the daily reconcile |
   | `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN` | no | enable cursor mode. The Upstash integration of the Vercel Marketplace adds them as `KV_REST_API_URL` / `KV_REST_API_TOKEN`, which are read too |

3. In each Zernio workspace, create a webhook (dashboard or `POST /v2/webhooks`):
   - URL: `https://<your-app>.vercel.app/api/webhooks/zernio/<slug>`
   - Events: `analytics.synced` and `post.platform.published`
   - Copy its signing secret (`whsec_…`) into `ZERNIO_WORKSPACES`.
4. Send a test delivery from Zernio (`POST /v2/webhooks/{id}/tests`): the logs show `Test webhook received`.
5. Optionally run the first full sync right away:

   ```bash
   curl -H "Authorization: Bearer $CRON_SECRET" https://<your-app>.vercel.app/api/cron/reconcile
   ```

6. Optionally backfill the account totals (up to 92 days; the daily run only re-sends the last 7):

   ```bash
   curl -H "Authorization: Bearer $CRON_SECRET" "https://<your-app>.vercel.app/api/cron/reconcile?accountDays=92"
   ```

Requirements: Zernio analytics (included on usage-based plans, an add-on on legacy plans). Vercel Hobby is for non-commercial use; use Pro for a commercial project.

## Events

### `zernio_post_metrics`

One per post per Zernio sync. `distinct_id` is `zernio_post:<platform>:<platformPostId>`; no person profile is created, and no GeoIP properties are added (`$geoip_disable`).

| Property | |
|---|---|
| `zernio_workspace`, `zernio_post_id`, `zernio_account_id`, `zernio_profile_id` | Zernio ids |
| `platform`, `platform_post_id`, `platform_post_url`, `account_username` | the post on its platform |
| `media_type`, `tags`, `published_at` | from Zernio |
| `hours_since_published` | age of the post at the reading |
| `views`, `likes`, `comments`, `shares`, `saves` | **cumulative** values at the reading |
| `avg_watch_seconds`, `completion_rate` | when the platform reports them |

Metrics are cumulative: take the latest value per post (`argMax(views, timestamp)`), never `sum()` or `count()` raw events. A replayed reading is merged by PostHog after a while; until then it can appear twice, which `argMax` ignores.

### `zernio_post_published`

One per post and platform when it goes live, with the same post properties.

### `zernio_account_daily`

One per account and UTC day, timestamped at the start of that day: what the account gained that day over all its posts, including posts older than `LOOKBACK_DAYS`. Read from `GET /v2/metrics/accounts` with `attribution=received`. `distinct_id` is `zernio_account:<platform>:<accountId>`.

| Property | |
|---|---|
| `zernio_workspace`, `zernio_account_id`, `zernio_profile_id` | Zernio ids |
| `platform`, `account_username` | the account on its platform |
| `date` | the UTC day, `YYYY-MM-DD` |
| `views`, `likes`, `comments`, `shares`, `saves` | gained **that day** |
| `post_count` | posts published that day |
| `followers` | followers on that day |
| `read_at` | when the service read the day from Zernio |

Sent after each analytics sync (today and yesterday) and by the daily reconcile (last 7 days). Zernio revises recent days, so a day can arrive several times with different values: take the latest per account and day (`argMax(views, read_at)`), then `sum()` over days.

```sql
SELECT day, account, views
FROM (
  SELECT properties.date AS day,
         properties.account_username AS account,
         argMax(toInt(properties.views), properties.read_at) AS views
  FROM events
  WHERE event = 'zernio_account_daily' AND timestamp >= now() - INTERVAL 30 DAY
  GROUP BY day, account
)
ORDER BY day, account
```

## Example query

Views gained per day and account, rebuilt from post readings (only posts still inside `LOOKBACK_DAYS`; prefer `zernio_account_daily` for account totals):

```sql
SELECT day, account, sum(gained) AS views_gained
FROM (
  SELECT day, account,
         views - lagInFrame(views, 1, 0) OVER (
           PARTITION BY post ORDER BY day ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
         ) AS gained
  FROM (
    SELECT properties.platform_post_id AS post,
           properties.account_username AS account,
           toDate(timestamp) AS day,
           argMax(toInt(properties.views), timestamp) AS views
    FROM events
    WHERE event = 'zernio_post_metrics' AND timestamp >= now() - INTERVAL 30 DAY
    GROUP BY post, account, day
  )
)
GROUP BY day, account
ORDER BY day, account
```

## Good to know

- Zernio syncs an account every few hours (about 90 min per its docs, about 4 h observed on TikTok). Readings are only as frequent as those syncs.
- TikTok saves, watch time and completion rate need a TikTok for Business connection in Zernio, and arrive 24–48 h after posting.
- Zernio limits API calls to 60/min for workspaces with 1–2 accounts. The service waits on `429` and retries.
- Webhooks are verified (signature, 5-minute timestamp window) and a replayed `webhook-id` is ignored for 15 minutes. Without Upstash, replays are only caught by the instance that saw the first delivery; syncs are idempotent anyway.
- Treat each Zernio API key as full access to the workspace: mark `ZERNIO_WORKSPACES` as Sensitive in Vercel and keep it out of Preview deployments.
- Use a random `CRON_SECRET` of at least 32 characters.
- Add a PostHog alert on "no `zernio_post_metrics` for 12 h" to notice a broken webhook. Zernio disables a webhook after 3 days of failures.

## Development

```bash
npm install
npm test
npm run typecheck
npm run dev
```

Design notes: [`plans/001-v1-spec.md`](plans/001-v1-spec.md).

## License

[MIT](LICENSE)
