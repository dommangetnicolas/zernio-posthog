import { after } from "next/server";
import { errorFields, log } from "@/lib/log";
import { runtime } from "@/lib/runtime";
import { verifyWebhook, WebhookVerificationError } from "@/lib/webhooks/verify";
import type { WebhookEvent } from "@/lib/zernio/types";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

export async function POST(request: Request, { params }: { params: Promise<{ workspace: string }> }) {
  const { workspace: slug } = await params;
  const { config, service } = runtime();
  const workspace = config.workspaces[slug];
  if (!workspace) return Response.json({ error: "unknown_workspace" }, { status: 404 });

  const rawBody = await request.text();
  try {
    verifyWebhook(
      workspace.webhookSecret,
      {
        id: request.headers.get("webhook-id"),
        timestamp: request.headers.get("webhook-timestamp"),
        signature: request.headers.get("webhook-signature"),
      },
      rawBody,
    );
  } catch (err) {
    if (err instanceof WebhookVerificationError) {
      log("warn", "Webhook rejected", { workspace: slug, reason: err.message });
      return Response.json({ error: "invalid_signature" }, { status: 401 });
    }
    throw err;
  }

  let event: WebhookEvent;
  try {
    event = JSON.parse(rawBody) as WebhookEvent;
  } catch {
    return Response.json({ error: "invalid_json" }, { status: 400 });
  }

  // Zernio expects an answer within 5 s: acknowledge now, sync after the response.
  after(async () => {
    try {
      await service.handleWebhook(workspace, event);
    } catch (err) {
      // Already logged with context. Nothing is lost: the next webhook or the daily reconcile catches up.
      log("error", "Webhook sync aborted", { workspace: slug, ...errorFields(err) });
    }
  });

  return Response.json({ received: true });
}
