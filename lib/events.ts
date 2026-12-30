import type { PostHogEvent } from "./posthog/client";
import { uuidv5 } from "./posthog/uuid";
import type { AccountMetricRow, MediaItem, PostMetricChange, PostMetricSample } from "./zernio/types";

export const METRICS_EVENT = "zernio_post_metrics";
export const PUBLISHED_EVENT = "zernio_post_published";
export const ACCOUNT_DAILY_EVENT = "zernio_account_daily";

/** What we know about a post, joined from the Zernio metrics and posts endpoints. */
export interface PostMeta {
  workspace: string;
  platform: string;
  platformPostId: string;
  zernioPostId: string | null;
  accountId: string;
  profileId: string | null;
  url: string | null;
  username: string | null;
  publishedAt: string | null;
  mediaType: string | null;
  tags: string[];
}

/** One metric reading of a post at one Zernio sync. Values are cumulative. */
export interface Reading {
  syncedAt: string;
  views: number | null;
  likes: number | null;
  comments: number | null;
  shares: number | null;
  saves: number | null;
  avgWatchSeconds: number | null;
  completionRate: number | null;
}

export function postKey(platform: string, platformPostId: string): string {
  return `${platform}:${platformPostId}`;
}

export function readingFromSample(sample: PostMetricSample): Reading {
  return {
    syncedAt: sample.syncedAt,
    views: sample.views,
    likes: sample.likes,
    comments: sample.comments,
    shares: sample.shares,
    saves: sample.saves,
    avgWatchSeconds: sample.watchSeconds,
    completionRate: sample.completionRate,
  };
}

export function readingFromChange(change: PostMetricChange): Reading {
  const m = change.metrics ?? {};
  const avgWatchMs = m.averageWatchTime;
  return {
    syncedAt: change.syncedAt,
    views: m.views ?? null,
    likes: m.likes ?? null,
    comments: m.comments ?? null,
    shares: m.shares ?? null,
    saves: m.saves ?? null,
    avgWatchSeconds: typeof avgWatchMs === "number" ? avgWatchMs / 1000 : null,
    completionRate: m.completionRate ?? null,
  };
}

function distinctId(meta: Pick<PostMeta, "platform" | "platformPostId">): string {
  return `zernio_post:${meta.platform}:${meta.platformPostId}`;
}

function toIso(value: string): string {
  return new Date(value).toISOString();
}

function postProperties(meta: PostMeta): Record<string, unknown> {
  return withoutNulls({
    $process_person_profile: false,
    // Sent from Vercel: PostHog would otherwise tag each post with the server's location
    $geoip_disable: true,
    zernio_workspace: meta.workspace,
    zernio_post_id: meta.zernioPostId,
    zernio_profile_id: meta.profileId,
    zernio_account_id: meta.accountId,
    platform: meta.platform,
    platform_post_id: meta.platformPostId,
    platform_post_url: meta.url,
    account_username: meta.username,
    media_type: meta.mediaType,
    tags: meta.tags,
    published_at: meta.publishedAt ? toIso(meta.publishedAt) : null,
  });
}

export function metricsEvent(meta: PostMeta, reading: Reading): PostHogEvent {
  const timestamp = toIso(reading.syncedAt);
  const hours = meta.publishedAt
    ? Math.round(((Date.parse(timestamp) - Date.parse(meta.publishedAt)) / 3_600_000) * 10) / 10
    : null;
  return {
    event: METRICS_EVENT,
    distinct_id: distinctId(meta),
    timestamp,
    uuid: uuidv5(`${METRICS_EVENT}:${meta.platform}:${meta.platformPostId}:${timestamp}`),
    properties: {
      ...postProperties(meta),
      ...withoutNulls({
        hours_since_published: hours,
        views: reading.views,
        likes: reading.likes,
        comments: reading.comments,
        shares: reading.shares,
        saves: reading.saves,
        avg_watch_seconds: reading.avgWatchSeconds,
        completion_rate: reading.completionRate,
      }),
    },
  };
}

export function publishedEvent(meta: PostMeta & { publishedAt: string }): PostHogEvent {
  const timestamp = toIso(meta.publishedAt);
  return {
    event: PUBLISHED_EVENT,
    distinct_id: distinctId(meta),
    timestamp,
    uuid: uuidv5(`${PUBLISHED_EVENT}:${meta.platform}:${meta.platformPostId}`),
    properties: postProperties(meta),
  };
}

const ACCOUNT_DAILY_VALUES = ["views", "likes", "comments", "shares", "saves", "postCount", "followers"] as const;

/**
 * What one account gained on one UTC day, over all its posts. Timestamped at the start of that day.
 * Zernio revises recent days: the uuid includes the values, so a revised day is a new event and an
 * unchanged one deduplicates. Read the latest `read_at` of each account and `date`.
 */
export function accountDailyEvent(workspace: string, row: AccountMetricRow, readAt: Date): PostHogEvent {
  const m = row.metrics ?? {};
  const values = ACCOUNT_DAILY_VALUES.map((name) => m[name] ?? "").join(":");
  return {
    event: ACCOUNT_DAILY_EVENT,
    distinct_id: `zernio_account:${row.platform}:${row.accountId}`,
    timestamp: `${row.date}T00:00:00.000Z`,
    uuid: uuidv5(`${ACCOUNT_DAILY_EVENT}:${row.platform}:${row.accountId}:${row.date}:${values}`),
    properties: withoutNulls({
      $process_person_profile: false,
      $geoip_disable: true,
      zernio_workspace: workspace,
      zernio_profile_id: row.profileId,
      zernio_account_id: row.accountId,
      platform: row.platform,
      account_username: row.username,
      date: row.date,
      read_at: readAt.toISOString(),
      views: m.views,
      likes: m.likes,
      comments: m.comments,
      shares: m.shares,
      saves: m.saves,
      post_count: m.postCount,
      followers: m.followers,
    }),
  };
}

/** Media type of a post from its media items, for posts with no metrics yet. */
export function mediaTypeFromItems(items: MediaItem[] | null | undefined): string | null {
  if (!items || items.length === 0) return null;
  if (items.some((item) => item.type === "video")) return items.length > 1 ? "carousel" : "video";
  return items.length > 1 ? "carousel" : (items[0]!.type ?? null);
}

/** Keeps the last event of each uuid: PostHog drops or rejects repeated uuids within one request. */
export function dedupeByUuid(events: PostHogEvent[]): PostHogEvent[] {
  const byUuid = new Map<string, PostHogEvent>();
  for (const event of events) byUuid.set(event.uuid, event);
  return [...byUuid.values()];
}

function withoutNulls(record: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(record).filter(([, value]) => value !== null && value !== undefined));
}
