import { describe, expect, it } from "vitest";
import { loadConfig } from "@/lib/config";
import { Service } from "@/lib/service";
import { cursorKey, lockKey } from "@/lib/sync/sync";
import { MemoryStore } from "@/lib/sync/store";
import type { Post, PostMetricChange, WebhookEvent } from "@/lib/zernio/types";
import { fakeFetch, sample, type FakePost } from "./fake-zernio";

const NOW = new Date("2026-12-18T08:00:00Z");
const config = loadConfig({
  ZERNIO_WORKSPACES: JSON.stringify({ main: { apiKey: "sk_x", webhookSecret: "whsec_eA==" } }),
  POSTHOG_API_KEY: "phc_x",
  POSTHOG_HOST: "https://eu.i.posthog.com",
});
const workspace = config.workspaces.main!;

const recent: FakePost = {
  postId: "p1",
  accountId: "acc1",
  platform: "tiktok",
  platformPostId: "t1",
  publishedAt: "2026-12-16T17:30:00.000Z",
  mediaType: "carousel",
  tags: ["tuto"],
  username: "my.brand",
  samples: [sample("2026-12-16T19:19:00.000Z", 200), sample("2026-12-18T06:49:00.000Z", 237)],
};
const old: FakePost = {
  ...recent,
  postId: "p0",
  platformPostId: "t0",
  publishedAt: "2026-12-01T10:00:00.000Z",
  samples: [sample("2026-12-18T06:00:00.000Z", 5000)],
};
const otherPlatform: FakePost = { ...recent, postId: "p9", platform: "youtube", platformPostId: "y9" };

function service(fetch: ReturnType<typeof fakeFetch>["fetch"], store?: MemoryStore) {
  return new Service(config, { fetch, sleep: async () => {}, now: () => NOW, store });
}

const events = (captured: ReturnType<typeof fakeFetch>["captured"]) => captured.posthogBatches.flat();

describe("stateless mode", () => {
  it("sends the last 24 h of readings of posts in the lookback window, on tracked platforms", async () => {
    const { fetch, captured } = fakeFetch({ posts: [recent, old, otherPlatform] });
    const result = await service(fetch).onAnalyticsSynced(workspace, "acc1");

    expect(result).toEqual({ mode: "stateless", posts: 1, events: 1 });
    const [event] = events(captured);
    expect(event).toMatchObject({
      event: "zernio_post_metrics",
      timestamp: "2026-12-18T06:49:00.000Z",
      properties: { views: 237, tags: ["tuto"], account_username: "my.brand", media_type: "carousel" },
    });
  });

  it("sends every reading on reconcile, and the same uuids when replayed", async () => {
    const { fetch, captured } = fakeFetch({ posts: [recent] });
    const svc = service(fetch);
    await svc.reconcile();
    await svc.reconcile();
    const [first, second] = captured.posthogBatches;
    expect(first).toHaveLength(2);
    expect(second!.map((e) => e.uuid)).toEqual(first!.map((e) => e.uuid));
  });

  it("asks for samples 10 posts at a time", async () => {
    const posts = Array.from({ length: 23 }, (_, i) => ({ ...recent, postId: `p${i}`, platformPostId: `t${i}` }));
    const { fetch, captured } = fakeFetch({ posts });
    const result = await service(fetch).reconcile();
    expect(result.main).toMatchObject({ posts: 23, events: 46 });
    const sampleCalls = captured.zernioCalls.filter((u) => u.searchParams.get("include") === "samples");
    expect(sampleCalls.map((u) => u.searchParams.get("postId")!.split(",").length)).toEqual([10, 10, 3]);
  });
});

describe("cursor mode", () => {
  const change = (syncedAt: string, views: number, overrides: Partial<PostMetricChange> = {}): PostMetricChange => ({
    externalPostId: "x1",
    accountId: "acc1",
    profileId: "prof1",
    platform: "tiktok",
    platformPostId: "t1",
    publishedAt: recent.publishedAt,
    syncedAt,
    deleted: false,
    metrics: { views, likes: 7, averageWatchTime: 8000 },
    ...overrides,
  });

  it("bootstraps with a full sync and stores the starting cursor", async () => {
    const store = new MemoryStore(() => NOW.getTime());
    const { fetch, captured } = fakeFetch({ posts: [recent] });
    const result = await service(fetch, store).onAnalyticsSynced(workspace, "acc1");

    expect(result).toMatchObject({ mode: "cursor", bootstrapped: true, events: 2 });
    expect(await store.get(cursorKey("main"))).toBe("c0");
    expect(await store.get(lockKey("main"))).toBeNull();
  });

  it("reads the feed from the cursor, enriches rows and moves the cursor", async () => {
    const store = new MemoryStore(() => NOW.getTime());
    await store.set(cursorKey("main"), "c0", 3600);
    const { fetch, captured } = fakeFetch({
      posts: [recent, old],
      changes: {
        c0: {
          rows: [
            change("2026-12-18T07:00:00Z", 240),
            change("2026-12-18T07:00:00Z", 9000, { platformPostId: "t0", publishedAt: old.publishedAt }),
            change("2026-12-18T07:00:00Z", 1, { platformPostId: "gone", deleted: true }),
          ],
          next: "c1",
          hasMore: true,
        },
        c1: { rows: [change("2026-12-18T07:30:00Z", 250)], next: "c2" },
      },
    });
    const result = await service(fetch, store).onAnalyticsSynced(workspace, "acc1");

    expect(result).toEqual({ mode: "cursor", posts: 1, events: 2 });
    expect(events(captured).map((e) => e.properties.views)).toEqual([240, 250]);
    expect(events(captured)[0]!.properties).toMatchObject({ tags: ["tuto"], avg_watch_seconds: 8 });
    expect(await store.get(cursorKey("main"))).toBe("c2");
  });

  it("falls back to a full sync when the cursor expired", async () => {
    const store = new MemoryStore(() => NOW.getTime());
    await store.set(cursorKey("main"), "stale", 3600);
    const { fetch } = fakeFetch({ posts: [recent], changes: { stale: "expired" } });
    const result = await service(fetch, store).onAnalyticsSynced(workspace, "acc1");
    expect(result).toMatchObject({ bootstrapped: true, events: 2 });
    expect(await store.get(cursorKey("main"))).toBe("c0");
  });

  it("skips when another sync holds the lock", async () => {
    const store = new MemoryStore(() => NOW.getTime());
    await store.set(lockKey("main"), "someone", 300);
    const { fetch, captured } = fakeFetch({ posts: [recent] });
    const result = await service(fetch, store).onAnalyticsSynced(workspace, "acc1");
    expect(result.skipped).toBe("locked");
    expect(captured.zernioCalls).toHaveLength(0);
    expect(await store.get(lockKey("main"))).toBe("someone");
  });

  it("keeps the cursor when PostHog fails, and releases the lock", async () => {
    const store = new MemoryStore(() => NOW.getTime());
    await store.set(cursorKey("main"), "c0", 3600);
    const { fetch } = fakeFetch({
      posts: [recent],
      changes: { c0: { rows: [change("2026-12-18T07:00:00Z", 240)], next: "c1" } },
      posthogStatus: 400,
    });
    await expect(service(fetch, store).onAnalyticsSynced(workspace, "acc1")).rejects.toThrow(/PostHog/);
    expect(await store.get(cursorKey("main"))).toBe("c0");
    expect(await store.get(lockKey("main"))).toBeNull();
  });
});

describe("post.platform.published", () => {
  const post: Post = {
    id: "p1",
    status: "published",
    profileId: "prof1",
    tags: ["tuto"],
    mediaItems: [{ type: "image" }, { type: "image" }],
    platforms: [
      {
        id: "leg1",
        accountId: "acc1",
        profileId: "prof1",
        platform: "tiktok",
        status: "published",
        publishedAt: "2026-12-18T07:30:00Z",
        platformPostId: "t1",
        platformPostUrl: "https://www.tiktok.com/@a/video/t1",
        username: "my.brand",
      },
      {
        id: "leg2",
        accountId: "acc2",
        profileId: "prof1",
        platform: "instagram",
        status: "pending",
        publishedAt: null,
        platformPostId: null,
        platformPostUrl: null,
      },
    ],
  };

  it("sends one zernio_post_published event for the leg of the webhook", async () => {
    const { fetch, captured } = fakeFetch({ posts: [] });
    const event: WebhookEvent<Post> = {
      id: "evt_1",
      type: "post.platform.published",
      apiVersion: 2,
      createdAt: "2026-12-18T07:30:05Z",
      data: { object: post, legId: "leg1" },
    };
    await service(fetch).handleWebhook(workspace, event);
    expect(events(captured)).toEqual([
      expect.objectContaining({
        event: "zernio_post_published",
        distinct_id: "zernio_post:tiktok:t1",
        timestamp: "2026-12-18T07:30:00.000Z",
        properties: expect.objectContaining({ media_type: "carousel", tags: ["tuto"] }),
      }),
    ]);
  });

  it("ignores test deliveries", async () => {
    const { fetch, captured } = fakeFetch({ posts: [recent] });
    await service(fetch).handleWebhook(workspace, {
      id: "evt_t",
      type: "analytics.synced",
      apiVersion: 2,
      createdAt: "2026-12-18T07:30:05Z",
      data: { object: { id: "acc1", accountId: "acc1" } },
      test: true,
    });
    expect(captured.zernioCalls).toHaveLength(0);
  });
});
