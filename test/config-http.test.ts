import { describe, expect, it, vi } from "vitest";
import { ConfigError, loadConfig } from "@/lib/config";
import { fetchWithRetry } from "@/lib/http";

const workspaces = JSON.stringify({ main: { apiKey: "sk_x", webhookSecret: "whsec_eA==" } });

describe("loadConfig", () => {
  it("reads a minimal config with defaults", () => {
    const config = loadConfig({ ZERNIO_WORKSPACES: workspaces, POSTHOG_API_KEY: "phc_x" });
    expect(config.posthog.host).toBe("https://us.i.posthog.com");
    expect(config.lookbackDays).toBe(7);
    expect(config.upstash).toBeUndefined();
    expect(config.workspaces.main!.slug).toBe("main");
  });

  it("enables Upstash only with both variables", () => {
    const base = { ZERNIO_WORKSPACES: workspaces, POSTHOG_API_KEY: "phc_x" };
    expect(loadConfig({ ...base, UPSTASH_REDIS_REST_URL: "https://u" }).upstash).toBeUndefined();
    expect(
      loadConfig({ ...base, UPSTASH_REDIS_REST_URL: "https://u", UPSTASH_REDIS_REST_TOKEN: "t" }).upstash,
    ).toEqual({ url: "https://u", token: "t" });
  });

  it("accepts the Vercel Marketplace KV_REST_API_* names, UPSTASH_* first", () => {
    const base = { ZERNIO_WORKSPACES: workspaces, POSTHOG_API_KEY: "phc_x" };
    expect(loadConfig({ ...base, KV_REST_API_URL: "https://kv", KV_REST_API_TOKEN: "k" }).upstash).toEqual({
      url: "https://kv",
      token: "k",
    });
    expect(loadConfig({ ...base, KV_REST_API_URL: "https://kv", KV_REST_API_READ_ONLY_TOKEN: "ro" }).upstash).toBeUndefined();
    expect(
      loadConfig({
        ...base,
        UPSTASH_REDIS_REST_URL: "https://u",
        UPSTASH_REDIS_REST_TOKEN: "t",
        KV_REST_API_URL: "https://kv",
        KV_REST_API_TOKEN: "k",
      }).upstash,
    ).toEqual({ url: "https://u", token: "t" });
  });

  it.each([
    [{ POSTHOG_API_KEY: "phc_x" }, /ZERNIO_WORKSPACES is not set/],
    [{ ZERNIO_WORKSPACES: "{", POSTHOG_API_KEY: "phc_x" }, /not valid JSON/],
    [{ ZERNIO_WORKSPACES: '{"a b":{}}', POSTHOG_API_KEY: "phc_x" }, /Invalid workspace slug/],
    [{ ZERNIO_WORKSPACES: '{"a":{"apiKey":"k","webhookSecret":"x"}}', POSTHOG_API_KEY: "p" }, /whsec_/],
    [{ ZERNIO_WORKSPACES: workspaces }, /POSTHOG_API_KEY/],
    [{ ZERNIO_WORKSPACES: workspaces, POSTHOG_API_KEY: "p", LOOKBACK_DAYS: "0" }, /LOOKBACK_DAYS/],
  ])("rejects %j", (env, message) => {
    expect(() => loadConfig(env)).toThrow(ConfigError);
    expect(() => loadConfig(env)).toThrow(message);
  });
});

describe("fetchWithRetry", () => {
  it("waits for Retry-After on 429, then succeeds", async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(new Response("", { status: 429, headers: { "retry-after": "23" } }))
      .mockResolvedValueOnce(new Response("ok"));
    const sleep = vi.fn().mockResolvedValue(undefined);
    const response = await fetchWithRetry("https://x", {}, { fetch, sleep });
    expect(response.status).toBe(200);
    expect(sleep).toHaveBeenCalledWith(23_000);
  });

  it("returns the last 5xx after the retries", async () => {
    const fetch = vi.fn().mockImplementation(async () => new Response("", { status: 503 }));
    const sleep = vi.fn().mockResolvedValue(undefined);
    const response = await fetchWithRetry("https://x", {}, { fetch, sleep, retries: 2 });
    expect(response.status).toBe(503);
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it("does not retry a 400", async () => {
    const fetch = vi.fn().mockResolvedValue(new Response("", { status: 400 }));
    const response = await fetchWithRetry("https://x", {}, { fetch, sleep: vi.fn() });
    expect(response.status).toBe(400);
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
