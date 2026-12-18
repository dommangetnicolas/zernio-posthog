import { createHmac, timingSafeEqual } from "node:crypto";

export const TOLERANCE_SECONDS = 5 * 60;

export class WebhookVerificationError extends Error {
  override name = "WebhookVerificationError";
}

export interface WebhookHeaders {
  id: string | null;
  timestamp: string | null;
  signature: string | null;
}

/**
 * Verifies a Standard Webhooks signature, as Zernio v2 sends it:
 * webhook-signature = space-separated "v1,<base64 HMAC-SHA256 of "{id}.{timestamp}.{body}">",
 * keyed with the base64-decoded part of the whsec_ secret.
 */
export function verifyWebhook(
  secret: string,
  headers: WebhookHeaders,
  rawBody: string,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): void {
  const { id, timestamp, signature } = headers;
  if (!id || !timestamp || !signature) throw new WebhookVerificationError("Missing webhook headers");

  const ts = Number(timestamp);
  if (!Number.isInteger(ts)) throw new WebhookVerificationError("Invalid webhook-timestamp");
  if (Math.abs(nowSeconds - ts) > TOLERANCE_SECONDS) {
    throw new WebhookVerificationError("webhook-timestamp is outside the tolerance");
  }

  const expected = sign(secret, id, timestamp, rawBody);
  for (const part of signature.split(" ")) {
    const [version, value] = part.split(",", 2);
    if (version !== "v1" || !value) continue;
    const received = Buffer.from(value, "base64");
    if (received.length === expected.length && timingSafeEqual(received, expected)) return;
  }
  throw new WebhookVerificationError("No matching signature");
}

export function sign(secret: string, id: string, timestamp: string, rawBody: string): Buffer {
  const key = Buffer.from(secret.replace(/^whsec_/, ""), "base64");
  return createHmac("sha256", key).update(`${id}.${timestamp}.${rawBody}`).digest();
}
