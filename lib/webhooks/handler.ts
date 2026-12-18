import { findWorkspace, type Config } from "../config";
import { errorFields, log } from "../log";
import type { Service } from "../service";
import type { WebhookEvent } from "../zernio/types";
import { verifyWebhook, WebhookVerificationError } from "./verify";

export interface WebhookDeps {
  config: Config;
  service: Service;
  /** Runs work after the response is sent (Next.js `after`). */
  schedule: (task: () => Promise<void>) => void;
  nowSeconds?: () => number;
}

/** Same answer for an unknown workspace and a bad signature, so slugs cannot be guessed. */
const unauthorized = () => Response.json({ error: "invalid_signature" }, { status: 401 });

export async function handleWebhookRequest(request: Request, slug: string, deps: WebhookDeps): Promise<Response> {
  const { config, service } = deps;
  const rawBody = await request.text();

  const workspace = findWorkspace(config, slug);
  if (!workspace) {
    log("warn", "Webhook rejected", { reason: "unknown workspace" });
    return unauthorized();
  }

  const webhookId = request.headers.get("webhook-id");
  try {
    verifyWebhook(
      workspace.webhookSecret,
      {
        id: webhookId,
        timestamp: request.headers.get("webhook-timestamp"),
        signature: request.headers.get("webhook-signature"),
      },
      rawBody,
      deps.nowSeconds?.(),
    );
  } catch (err) {
    if (err instanceof WebhookVerificationError) {
      log("warn", "Webhook rejected", { workspace: slug, reason: err.message });
      return unauthorized();
    }
    throw err;
  }

  // verifyWebhook guarantees the id is present.
  if (!(await service.claimWebhook(slug, webhookId!))) {
    log("info", "Webhook already received, ignored", { workspace: slug, webhookId });
    return Response.json({ received: true, duplicate: true });
  }

  let event: WebhookEvent;
  try {
    event = JSON.parse(rawBody) as WebhookEvent;
  } catch {
    return Response.json({ error: "invalid_json" }, { status: 400 });
  }

  // Zernio expects an answer within 5 s: acknowledge now, sync after the response.
  deps.schedule(async () => {
    try {
      await service.handleWebhook(workspace, event);
    } catch (err) {
      // Already logged with context. Nothing is lost: the next webhook or the daily reconcile catches up.
      log("error", "Webhook sync aborted", { workspace: slug, ...errorFields(err) });
    }
  });

  return Response.json({ received: true });
}
