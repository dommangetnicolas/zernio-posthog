import { describe, expect, it, vi } from "vitest";
import { findWorkspace, loadConfig } from "@/lib/config";
import { Service } from "@/lib/service";
import { MemoryStore } from "@/lib/sync/store";
import { handleWebhookRequest } from "@/lib/webhooks/handler";
import { sign } from "@/lib/webhooks/verify";

const SECRET = "whsec_dGVzdC1zZWNyZXQ=";
const NOW = 1_800_000_000;
const config = loadConfig({
  ZERNIO_WORKSPACES: JSON.stringify({ main: { apiKey: "sk_x", webhookSecret: SECRET } }),
  POSTHOG_API_KEY: "phc_x",
});
const body = JSON.stringify({ id: "evt_1", type: "analytics.synced", data: { object: { id: "s1", accountId: "acc1" } } });

function request(options: { id?: string; secret?: string; body?: string; timestamp?: number } = {}) {
  const id = options.id ?? "msg_1";
  const timestamp = String(options.timestamp ?? NOW);
  const raw = options.body ?? body;
  const signature = sign(options.secret ?? SECRET, id, timestamp, raw).toString("base64");
  return new Request("https://example.test/api/webhooks/zernio/main", {
    method: "POST",
    headers: { "webhook-id": id, "webhook-timestamp": timestamp, "webhook-signature": `v1,${signature}` },
    body: raw,
  });
}

function setup(store?: MemoryStore) {
  const service = new Service(config, { store });
  const handled = vi.spyOn(service, "handleWebhook").mockResolvedValue(undefined);
  const tasks: Array<() => Promise<void>> = [];
  const deps = { config, service, schedule: (task: () => Promise<void>) => void tasks.push(task), nowSeconds: () => NOW };
  const run = async () => {
    for (const task of tasks.splice(0)) await task();
  };
  return { deps, handled, run };
}

describe("findWorkspace", () => {
  it.each(["__proto__", "constructor", "toString", "hasOwnProperty", "nope"])("finds nothing for %s", (slug) => {
    expect(findWorkspace(config, slug)).toBeUndefined();
  });

  it("finds a configured workspace", () => {
    expect(findWorkspace(config, "main")?.slug).toBe("main");
  });
});

describe("handleWebhookRequest", () => {
  it("accepts a valid webhook and syncs after the response", async () => {
    const { deps, handled, run } = setup();
    const response = await handleWebhookRequest(request(), "main", deps);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ received: true });
    expect(handled).not.toHaveBeenCalled();
    await run();
    expect(handled).toHaveBeenCalledOnce();
  });

  it("answers an unknown workspace exactly like a bad signature", async () => {
    const { deps } = setup();
    const unknown = await handleWebhookRequest(request(), "other", deps);
    const badSignature = await handleWebhookRequest(request({ secret: "whsec_d3Jvbmc=" }), "main", deps);
    expect(unknown.status).toBe(401);
    expect(badSignature.status).toBe(401);
    expect(await unknown.json()).toEqual(await badSignature.json());
  });

  it.each(["__proto__", "constructor", "toString"])("rejects the inherited key %s with 401", async (slug) => {
    const { deps } = setup();
    const response = await handleWebhookRequest(request(), slug, deps);
    expect(response.status).toBe(401);
  });

  it("rejects an expired timestamp", async () => {
    const { deps } = setup();
    const response = await handleWebhookRequest(request({ timestamp: NOW - 301 }), "main", deps);
    expect(response.status).toBe(401);
  });

  it("ignores a replayed webhook-id", async () => {
    const { deps, handled, run } = setup();
    expect((await handleWebhookRequest(request(), "main", deps)).status).toBe(200);
    const replay = await handleWebhookRequest(request(), "main", deps);
    expect(replay.status).toBe(200);
    expect(await replay.json()).toEqual({ received: true, duplicate: true });
    await run();
    expect(handled).toHaveBeenCalledOnce();
  });

  it("processes different webhook ids", async () => {
    const { deps, handled, run } = setup();
    await handleWebhookRequest(request({ id: "msg_1" }), "main", deps);
    await handleWebhookRequest(request({ id: "msg_2" }), "main", deps);
    await run();
    expect(handled).toHaveBeenCalledTimes(2);
  });

  it("does not record the id of a rejected request", async () => {
    const { deps, handled, run } = setup();
    await handleWebhookRequest(request({ secret: "whsec_d3Jvbmc=" }), "main", deps);
    expect((await handleWebhookRequest(request(), "main", deps)).status).toBe(200);
    await run();
    expect(handled).toHaveBeenCalledOnce();
  });

  it("shares seen ids through the store in cursor mode", async () => {
    const store = new MemoryStore();
    const first = setup(store);
    const second = setup(store); // another function instance
    await handleWebhookRequest(request(), "main", first.deps);
    const replay = await handleWebhookRequest(request(), "main", second.deps);
    expect(await replay.json()).toEqual({ received: true, duplicate: true });
  });

  it("accepts the webhook if the replay store fails", async () => {
    const store = new MemoryStore();
    vi.spyOn(store, "setIfAbsent").mockRejectedValue(new Error("redis down"));
    const { deps, handled, run } = setup(store);
    expect((await handleWebhookRequest(request(), "main", deps)).status).toBe(200);
    await run();
    expect(handled).toHaveBeenCalledOnce();
  });

  it("returns 400 on a signed but invalid JSON body", async () => {
    const { deps } = setup();
    const response = await handleWebhookRequest(request({ body: "{" }), "main", deps);
    expect(response.status).toBe(400);
  });
});
