import { describe, expect, it } from "vitest";
import { loadConfig } from "@/lib/config";
import { accountDailyEvent } from "@/lib/events";
import { Service } from "@/lib/service";
import type { AccountMetricRow, AccountSync, WebhookEvent } from "@/lib/zernio/types";
import { fakeFetch } from "./fake-zernio";

const NOW = new Date("2026-12-30T08:00:00Z");
const config = loadConfig({
  ZERNIO_WORKSPACES: JSON.stringify({ main: { apiKey: "sk_x", webhookSecret: "whsec_eA==" } }),
  POSTHOG_API_KEY: "phc_x",
  POSTHOG_HOST: "https://eu.i.posthog.com",
});
const workspace = config.workspaces.main!;

const day = (date: string, views: number, overrides: Partial<AccountMetricRow> = {}): AccountMetricRow => ({
  date,
  accountId: "acc1",
  profileId: "prof1",
  platform: "tiktok",
  username: "my.brand",
  metrics: { views, likes: 24, comments: 0, shares: 2, saves: 10, postCount: 0, followers: 416 },
  ...overrides,
});

function service(fetch: ReturnType<typeof fakeFetch>["fetch"]) {
  return new Service(config, { fetch, sleep: async () => {}, now: () => NOW });
}

const dailyEvents = (captured: ReturnType<typeof fakeFetch>["captured"]) =>
  captured.posthogBatches.flat().filter((e) => e.event === "zernio_account_daily");

const accountCalls = (captured: ReturnType<typeof fakeFetch>["captured"]) =>
  captured.zernioCalls.filter((u) => u.pathname === "/v2/metrics/accounts");

describe("accountDailyEvent", () => {
  it("maps a day of an account to a PostHog event at the start of that day", () => {
    expect(accountDailyEvent("main", day("2026-12-28", 515), NOW)).toMatchObject({
      event: "zernio_account_daily",
      distinct_id: "zernio_account:tiktok:acc1",
      timestamp: "2026-12-28T00:00:00.000Z",
      properties: {
        $process_person_profile: false,
        $geoip_disable: true,
        zernio_workspace: "main",
        zernio_account_id: "acc1",
        account_username: "my.brand",
        date: "2026-12-28",
        read_at: "2026-12-30T08:00:00.000Z",
        views: 515,
        likes: 24,
        post_count: 0,
        followers: 416,
      },
    });
  });

  it("keeps the uuid while the values are the same, and changes it when Zernio revises the day", () => {
    const later = new Date("2026-12-31T08:00:00Z");
    const first = accountDailyEvent("main", day("2026-12-28", 515), NOW);
    expect(accountDailyEvent("main", day("2026-12-28", 515), later).uuid).toBe(first.uuid);
    expect(accountDailyEvent("main", day("2026-12-28", 530), later).uuid).not.toBe(first.uuid);
    expect(accountDailyEvent("main", day("2026-12-29", 515), later).uuid).not.toBe(first.uuid);
  });

  it("leaves out metrics Zernio does not have", () => {
    const row = day("2026-12-14", 389);
    row.metrics.followers = null;
    expect(accountDailyEvent("main", row, NOW).properties).not.toHaveProperty("followers");
  });
});

describe("reconcile", () => {
  const rows = [day("2026-12-20", 650), day("2026-12-24", 322), day("2026-12-29", 1679), day("2026-12-30", 1979)];

  it("sends the last 7 days of every account, counted the day they were received", async () => {
    const { fetch, captured } = fakeFetch({ posts: [], accountDays: rows });
    const result = await service(fetch).reconcile();

    expect(result.main).toMatchObject({ accountDays: 3 });
    expect(dailyEvents(captured).map((e) => e.properties.date)).toEqual(["2026-12-24", "2026-12-29", "2026-12-30"]);
    const [call] = accountCalls(captured);
    expect(Object.fromEntries(call!.searchParams)).toMatchObject({
      fromDate: "2026-12-24",
      toDate: "2026-12-30",
      granularity: "day",
      attribution: "received",
    });
  });

  it("backfills more days on request", async () => {
    const { fetch, captured } = fakeFetch({ posts: [], accountDays: rows });
    await service(fetch).reconcile({ accountDays: 92 });
    expect(dailyEvents(captured)).toHaveLength(4);
    expect(accountCalls(captured)[0]!.searchParams.get("fromDate")).toBe("2026-09-30");
  });

  it("skips untracked platforms", async () => {
    const { fetch, captured } = fakeFetch({
      posts: [],
      accountDays: [day("2026-12-29", 10), day("2026-12-29", 99, { platform: "youtube", accountId: "acc2" })],
    });
    await service(fetch).reconcile();
    expect(dailyEvents(captured).map((e) => e.properties.views)).toEqual([10]);
  });

  it("reports an account failure without losing the post sync", async () => {
    const { fetch } = fakeFetch({ posts: [], accountDaysStatus: 400 });
    const result = await service(fetch).reconcile();
    expect(result.main).toMatchObject({ mode: "stateless", posts: 0, accountDays: { error: expect.any(String) } });
  });
});

describe("analytics.synced webhook", () => {
  const event: WebhookEvent<AccountSync> = {
    id: "evt1",
    type: "analytics.synced",
    apiVersion: 2,
    createdAt: NOW.toISOString(),
    data: { object: { id: "sync1", accountId: "acc1" } },
  };

  it("sends today and yesterday of the synced account", async () => {
    const { fetch, captured } = fakeFetch({
      posts: [],
      accountDays: [
        day("2026-12-28", 515),
        day("2026-12-29", 1679),
        day("2026-12-30", 1979),
        day("2026-12-30", 7, { accountId: "acc2" }),
      ],
    });
    await service(fetch).handleWebhook(workspace, event);

    expect(dailyEvents(captured).map((e) => [e.properties.date, e.properties.views])).toEqual([
      ["2026-12-29", 1679],
      ["2026-12-30", 1979],
    ]);
    expect(accountCalls(captured)[0]!.searchParams.get("accountId")).toBe("acc1");
  });

  it("does not fail the webhook when the account read fails", async () => {
    const { fetch } = fakeFetch({ posts: [], accountDaysStatus: 400 });
    await expect(service(fetch).handleWebhook(workspace, event)).resolves.toBeUndefined();
  });
});
