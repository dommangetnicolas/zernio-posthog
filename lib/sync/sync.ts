import { randomUUID } from "node:crypto";
import {
  dedupeByUuid,
  metricsEvent,
  postKey,
  readingFromChange,
  readingFromSample,
  type PostMeta,
} from "../events";
import { log } from "../log";
import type { PostHogClient, PostHogEvent } from "../posthog/client";
import { ZernioApiError, type ZernioClient } from "../zernio/client";
import type { PostMetricChange } from "../zernio/types";
import { buildPostIndex, isoDate, TRACKED_PLATFORMS } from "./post-index";
import type { KeyValueStore } from "./store";

export interface SyncContext {
  workspace: string;
  zernio: ZernioClient;
  posthog: PostHogClient;
  lookbackDays: number;
  now?: () => Date;
}

export interface SyncResult {
  mode: "stateless" | "cursor";
  posts: number;
  events: number;
  skipped?: "locked";
  bootstrapped?: boolean;
}

/** Longer than any single sync can run on Vercel, so a crashed holder frees the lock. */
export const LOCK_TTL_SECONDS = 300;
/** Zernio refuses cursors older than 6 days. */
export const CURSOR_TTL_SECONDS = 6 * 24 * 3600;
const MAX_CHANGE_PAGES = 100;

export const cursorKey = (workspace: string) => `zp:${workspace}:cursor`;
export const lockKey = (workspace: string) => `zp:${workspace}:lock`;

function lookbackStart(ctx: SyncContext): Date {
  const now = ctx.now?.() ?? new Date();
  return new Date(now.getTime() - ctx.lookbackDays * 24 * 3_600_000);
}

/**
 * Reads the samples of every post published in the lookback window and sends them all.
 * With `readingsSince`, only readings synced from then on are sent.
 * Idempotent: replays produce the same uuids.
 */
export async function syncStateless(
  ctx: SyncContext,
  options: { accountId?: string; readingsSince?: Date } = {},
): Promise<SyncResult> {
  const index = await buildPostIndex(ctx.zernio, ctx.workspace, lookbackStart(ctx), options.accountId);
  const metas = [...index.values()];

  const byPostId = metas.filter((m) => m.zernioPostId).map((m) => m.zernioPostId!);
  const byPlatformId = metas.filter((m) => !m.zernioPostId).map((m) => m.platformPostId);
  const sampleFrom = options.readingsSince ? isoDate(options.readingsSince) : undefined;
  const rows = [
    ...(await ctx.zernio.getSamples("postId", byPostId, sampleFrom)),
    ...(await ctx.zernio.getSamples("platformPostId", byPlatformId, sampleFrom)),
  ];

  const minTime = options.readingsSince?.getTime() ?? -Infinity;
  const events: PostHogEvent[] = [];
  for (const row of rows) {
    if (!row.platformPostId) continue;
    const meta = index.get(postKey(row.platform, row.platformPostId));
    if (!meta) continue;
    for (const sample of row.samples ?? []) {
      if (Date.parse(sample.syncedAt) < minTime) continue;
      events.push(metricsEvent(meta, readingFromSample(sample)));
    }
  }

  const unique = dedupeByUuid(events);
  await ctx.posthog.send(unique);
  return { mode: "stateless", posts: metas.length, events: unique.length };
}

/**
 * Reads the Zernio change feed from the stored cursor and sends the new readings.
 * Saves the cursor only after PostHog accepted the events.
 * Without a usable cursor, runs a full stateless sync and starts a new cursor.
 */
export async function syncCursor(ctx: SyncContext, store: KeyValueStore): Promise<SyncResult> {
  const token = randomUUID();
  if (!(await store.setIfAbsent(lockKey(ctx.workspace), token, LOCK_TTL_SECONDS))) {
    return { mode: "cursor", posts: 0, events: 0, skipped: "locked" };
  }

  try {
    const cursor = await store.get(cursorKey(ctx.workspace));
    if (!cursor) return await bootstrap(ctx, store);

    let changes: PostMetricChange[];
    let nextCursor: string;
    try {
      ({ changes, nextCursor } = await readChanges(ctx.zernio, cursor));
    } catch (err) {
      if (err instanceof ZernioApiError && err.cursorExpired) {
        log("warn", "Zernio cursor expired, running a full sync", { workspace: ctx.workspace });
        return await bootstrap(ctx, store);
      }
      throw err;
    }

    const since = lookbackStart(ctx).getTime();
    const relevant = changes.filter(
      (c) =>
        !c.deleted &&
        TRACKED_PLATFORMS.has(c.platform) &&
        c.platformPostId &&
        Date.parse(c.publishedAt) >= since,
    );

    let events: PostHogEvent[] = [];
    if (relevant.length > 0) {
      const index = await buildPostIndex(ctx.zernio, ctx.workspace, lookbackStart(ctx));
      events = dedupeByUuid(
        relevant.map((change) => {
          const meta = index.get(postKey(change.platform, change.platformPostId)) ?? metaFromChange(ctx, change);
          return metricsEvent(meta, readingFromChange(change));
        }),
      );
      await ctx.posthog.send(events);
    }

    await store.set(cursorKey(ctx.workspace), nextCursor, CURSOR_TTL_SECONDS);
    const posts = new Set(relevant.map((c) => postKey(c.platform, c.platformPostId))).size;
    return { mode: "cursor", posts, events: events.length };
  } finally {
    await store.deleteIfEquals(lockKey(ctx.workspace), token);
  }
}

async function bootstrap(ctx: SyncContext, store: KeyValueStore): Promise<SyncResult> {
  // Take the starting cursor first, so readings synced during the full sync are read next time.
  const start = await ctx.zernio.changes("now");
  const cursor = start.pagination.nextCursor;
  const result = await syncStateless(ctx);
  if (cursor) await store.set(cursorKey(ctx.workspace), cursor, CURSOR_TTL_SECONDS);
  return { ...result, mode: "cursor", bootstrapped: true };
}

async function readChanges(
  zernio: ZernioClient,
  cursor: string,
): Promise<{ changes: PostMetricChange[]; nextCursor: string }> {
  const changes: PostMetricChange[] = [];
  let current = cursor;
  for (let page = 0; page < MAX_CHANGE_PAGES; page++) {
    const result = await zernio.changes(current);
    changes.push(...result.data);
    current = result.pagination.nextCursor ?? current;
    if (!result.pagination.hasMore) break;
  }
  return { changes, nextCursor: current };
}

function metaFromChange(ctx: SyncContext, change: PostMetricChange): PostMeta {
  return {
    workspace: ctx.workspace,
    platform: change.platform,
    platformPostId: change.platformPostId,
    zernioPostId: null,
    accountId: change.accountId,
    profileId: change.profileId,
    url: null,
    username: null,
    publishedAt: change.publishedAt,
    mediaType: null,
    tags: [],
  };
}
