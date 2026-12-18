import { describe, expect, it } from "vitest";
import {
  dedupeByUuid,
  mediaTypeFromItems,
  metricsEvent,
  readingFromChange,
  readingFromSample,
  type PostMeta,
} from "@/lib/events";
import { uuidv5 } from "@/lib/posthog/uuid";

const meta: PostMeta = {
  workspace: "main",
  platform: "tiktok",
  platformPostId: "7000000000000000001",
  zernioPostId: "zp_post_1",
  accountId: "acc1",
  profileId: "prof1",
  url: "https://www.tiktok.com/@a/video/7000000000000000001",
  username: "my.brand",
  publishedAt: "2026-12-17T17:30:57.000Z",
  mediaType: "carousel",
  tags: ["tuto"],
};

describe("uuidv5", () => {
  it("matches the RFC 9562 test vector", () => {
    // DNS namespace, "www.example.com"
    expect(uuidv5("www.example.com", "6ba7b810-9dad-11d1-80b4-00c04fd430c8")).toBe(
      "2ed6657d-e927-568b-95e1-2665a8aea6a2",
    );
  });
});

describe("metricsEvent", () => {
  const reading = readingFromSample({
    syncedAt: "2026-12-18T06:49:24.000Z",
    views: 237,
    likes: 6,
    comments: 0,
    shares: 0,
    saves: null,
    watchSeconds: 7.8,
    completionRate: 0.1286,
  });

  it("maps a reading to a PostHog event", () => {
    const event = metricsEvent(meta, reading);
    expect(event).toMatchObject({
      event: "zernio_post_metrics",
      distinct_id: "zernio_post:tiktok:7000000000000000001",
      timestamp: "2026-12-18T06:49:24.000Z",
      properties: {
        $process_person_profile: false,
        $geoip_disable: true,
        zernio_workspace: "main",
        account_username: "my.brand",
        media_type: "carousel",
        tags: ["tuto"],
        views: 237,
        likes: 6,
        avg_watch_seconds: 7.8,
        completion_rate: 0.1286,
        hours_since_published: 13.3,
      },
    });
    expect(event.properties).not.toHaveProperty("saves");
  });

  it("gives the same uuid for the same reading, whatever the source", () => {
    const fromChange = readingFromChange({
      externalPostId: "x",
      accountId: "acc1",
      profileId: "prof1",
      platform: "tiktok",
      platformPostId: meta.platformPostId,
      publishedAt: meta.publishedAt!,
      syncedAt: "2026-12-18T06:49:24Z",
      deleted: false,
      metrics: { views: 237, averageWatchTime: 7800 },
    });
    expect(fromChange.avgWatchSeconds).toBe(7.8);
    expect(metricsEvent(meta, fromChange).uuid).toBe(metricsEvent(meta, reading).uuid);
  });

  it("gives another uuid for another reading", () => {
    const later = { ...reading, syncedAt: "2026-12-18T10:49:24.000Z" };
    expect(metricsEvent(meta, later).uuid).not.toBe(metricsEvent(meta, reading).uuid);
  });
});

describe("dedupeByUuid", () => {
  it("keeps one event per uuid", () => {
    const reading = readingFromSample({
      syncedAt: "2026-12-18T06:49:24.000Z",
      views: 1,
      likes: 0,
      comments: 0,
      shares: 0,
      saves: 0,
      watchSeconds: null,
      completionRate: null,
    });
    const event = metricsEvent(meta, reading);
    expect(dedupeByUuid([event, { ...event }])).toHaveLength(1);
  });
});

describe("mediaTypeFromItems", () => {
  it.each([
    [[], null],
    [[{ type: "image" }], "image"],
    [[{ type: "image" }, { type: "image" }], "carousel"],
    [[{ type: "video" }], "video"],
  ])("%j → %s", (items, expected) => {
    expect(mediaTypeFromItems(items)).toBe(expected);
  });
});
