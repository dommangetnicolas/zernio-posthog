import { after } from "next/server";
import { runtime } from "@/lib/runtime";
import { handleWebhookRequest } from "@/lib/webhooks/handler";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

export async function POST(request: Request, { params }: { params: Promise<{ workspace: string }> }) {
  const { workspace } = await params;
  const { config, service } = runtime();
  return handleWebhookRequest(request, workspace, { config, service, schedule: after });
}
