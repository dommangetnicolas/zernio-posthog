import { timingSafeEqual } from "node:crypto";
import { runtime } from "@/lib/runtime";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

/** Daily full sync of every workspace. Vercel Cron calls it with Authorization: Bearer $CRON_SECRET. */
export async function GET(request: Request) {
  const { config, service } = runtime();
  if (!config.cronSecret) return Response.json({ error: "cron_secret_not_set" }, { status: 503 });
  if (!matches(request.headers.get("authorization"), `Bearer ${config.cronSecret}`)) {
    return Response.json({ error: "unauthorized" }, { status: 401 });
  }

  const results = await service.reconcile();
  const failed = Object.values(results).some((r) => "error" in r);
  return Response.json({ results }, { status: failed ? 500 : 200 });
}

function matches(received: string | null, expected: string): boolean {
  if (!received) return false;
  const a = Buffer.from(received);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}
