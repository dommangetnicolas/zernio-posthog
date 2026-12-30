import type { FetchLike } from "@/lib/http";
import type { AccountMetricRow, PostMetricChange, PostMetricSample } from "@/lib/zernio/types";

export interface FakePost {
  postId: string;
  accountId: string;
  platform: string;
  platformPostId: string;
  publishedAt: string;
  mediaType?: string;
  tags?: string[];
  username?: string;
  samples: PostMetricSample[];
}

export interface Captured {
  posthogBatches: Array<Array<Record<string, any>>>;
  zernioCalls: URL[];
}

export function sample(syncedAt: string, views: number): PostMetricSample {
  return {
    syncedAt,
    views,
    likes: 1,
    comments: 0,
    shares: 0,
    saves: null,
    watchSeconds: 7.8,
    completionRate: 0.12,
  };
}

/**
 * A fetch that answers like the Zernio v2 endpoints this service uses, and records PostHog batches.
 * changes[cursor] → { rows, next } drives the change feed; "now" returns the cursor "c0".
 */
export function fakeFetch(options: {
  posts: FakePost[];
  changes?: Record<string, { rows: PostMetricChange[]; next: string; hasMore?: boolean } | "expired">;
  posthogStatus?: number;
  /** Rows of /v2/metrics/accounts, filtered by fromDate, toDate and accountId. */
  accountDays?: AccountMetricRow[];
  accountDaysStatus?: number;
}): { fetch: FetchLike; captured: Captured } {
  const captured: Captured = { posthogBatches: [], zernioCalls: [] };

  const fetch: FetchLike = async (input, init) => {
    const url = new URL(input);
    if (url.pathname === "/batch/") {
      const body = JSON.parse(String(init?.body));
      if (options.posthogStatus && options.posthogStatus >= 400) {
        return new Response("nope", { status: options.posthogStatus });
      }
      captured.posthogBatches.push(body.batch);
      return Response.json({ status: "Ok" });
    }

    captured.zernioCalls.push(url);
    const q = url.searchParams;
    const page = (data: unknown[], nextCursor: string | null = null, hasMore = false) =>
      Response.json({ data, pagination: { nextCursor, hasMore } });

    if (url.pathname === "/v2/metrics/posts") {
      const changedSince = q.get("changedSince");
      if (changedSince) {
        if (changedSince === "now") return page([], "c0");
        const entry = options.changes?.[changedSince];
        if (entry === "expired") {
          return Response.json(
            { error: { code: "invalid_field_value", details: { reason: "cursor_expired" } } },
            { status: 400 },
          );
        }
        if (!entry) return page([], changedSince);
        return page(entry.rows, entry.next, entry.hasMore ?? false);
      }

      const ids = q.get("postId")?.split(",");
      if (ids) {
        if (ids.length > 10) return Response.json({ error: { code: "too_many_ids" } }, { status: 400 });
        const from = q.get("fromDate");
        return page(
          options.posts
            .filter((p) => ids.includes(p.postId))
            .map((p) => ({
              ...row(p),
              samples: p.samples.filter((s) => !from || s.syncedAt.slice(0, 10) >= from),
            })),
        );
      }

      const from = q.get("fromDate")!;
      const account = q.get("accountId");
      return page(
        options.posts
          .filter((p) => p.publishedAt.slice(0, 10) >= from && (!account || p.accountId === account))
          .map((p) => ({ ...row(p), post: { mediaType: p.mediaType ?? null } })),
      );
    }

    if (url.pathname === "/v2/metrics/accounts") {
      if (options.accountDaysStatus) return Response.json({ error: { code: "boom" } }, { status: options.accountDaysStatus });
      const from = q.get("fromDate")!;
      const to = q.get("toDate")!;
      const account = q.get("accountId");
      return page(
        (options.accountDays ?? []).filter(
          (r) => r.date >= from && r.date <= to && (!account || r.accountId === account),
        ),
      );
    }

    if (url.pathname === "/v2/posts") {
      const account = q.get("accountId");
      return page(
        options.posts
          .filter((p) => !account || p.accountId === account)
          .map((p) => ({
            id: p.postId,
            status: "published",
            profileId: "prof1",
            tags: p.tags ?? [],
            platforms: [
              {
                id: `leg-${p.postId}`,
                accountId: p.accountId,
                profileId: "prof1",
                platform: p.platform,
                status: "published",
                publishedAt: p.publishedAt,
                platformPostId: p.platformPostId,
                platformPostUrl: `https://example.com/${p.platformPostId}`,
                username: p.username ?? null,
              },
            ],
          })),
      );
    }

    return Response.json({ error: { code: "not_found" } }, { status: 404 });
  };

  return { fetch, captured };
}

function row(p: FakePost) {
  return {
    postId: p.postId,
    externalPostId: null,
    accountId: p.accountId,
    profileId: "prof1",
    platform: p.platform,
    platformPostId: p.platformPostId,
    platformPostUrl: `https://example.com/${p.platformPostId}`,
    publishedAt: p.publishedAt,
    lastSyncedAt: p.samples.at(-1)?.syncedAt ?? null,
    syncStatus: "synced",
    metrics: {},
  };
}
