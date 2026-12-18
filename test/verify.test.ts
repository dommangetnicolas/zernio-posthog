import { describe, expect, it } from "vitest";
import { sign, verifyWebhook, WebhookVerificationError } from "@/lib/webhooks/verify";

const secret = `whsec_${Buffer.from("super-secret-key-material").toString("base64")}`;
const body = JSON.stringify({ id: "evt_1", type: "analytics.synced" });
const now = 1_800_000_000;

function headers(overrides: Partial<{ id: string; timestamp: string; signature: string }> = {}) {
  const id = overrides.id ?? "evt_1";
  const timestamp = overrides.timestamp ?? String(now);
  const signature = overrides.signature ?? `v1,${sign(secret, id, timestamp, body).toString("base64")}`;
  return { id, timestamp, signature };
}

describe("verifyWebhook", () => {
  it("accepts a valid signature", () => {
    expect(() => verifyWebhook(secret, headers(), body, now)).not.toThrow();
  });

  it("accepts a valid signature among several", () => {
    const good = headers().signature;
    expect(() => verifyWebhook(secret, headers({ signature: `v1,AAAA ${good}` }), body, now)).not.toThrow();
  });

  it("rejects a tampered body", () => {
    expect(() => verifyWebhook(secret, headers(), body + " ", now)).toThrow(WebhookVerificationError);
  });

  it("rejects another secret", () => {
    const other = `whsec_${Buffer.from("other").toString("base64")}`;
    expect(() => verifyWebhook(other, headers(), body, now)).toThrow(WebhookVerificationError);
  });

  it("rejects an old timestamp", () => {
    const h = headers({ timestamp: String(now - 301) });
    expect(() => verifyWebhook(secret, h, body, now)).toThrow(/tolerance/);
  });

  it("rejects missing headers", () => {
    expect(() => verifyWebhook(secret, { id: null, timestamp: null, signature: null }, body, now)).toThrow(
      /Missing/,
    );
  });
});
