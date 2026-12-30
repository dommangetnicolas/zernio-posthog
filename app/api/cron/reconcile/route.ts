import { timingSafeEqual } from "node:crypto";
import { runtime } from "@/lib/runtime";
import { ACCOUNT_DAILY_MAX_DAYS } from "@/lib/zernio/client";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

/**
 * Daily full sync of every workspace. Vercel Cron calls it with Authorization: Bearer $CRON_SECRET.
 * ?accountDays=N (1 to 92) sends N days of account totals instead of the default, to backfill once.
 */
export async function GET(request: Request) {
  const { config, service } = runtime();
  if (!config.cronSecret) return Response.json({ error: "cron_secret_not_set" }, { status: 503 });
  if (!matches(request.headers.get("authorization"), `Bearer ${config.cronSecret}`)) {
    return Response.json({ error: "unauthorized" }, { status: 401 });
  }

  const raw = new URL(request.url).searchParams.get("accountDays");
  const accountDays = raw === null ? undefined : Number(raw);
  if (accountDays !== undefined && !(Number.isInteger(accountDays) && accountDays >= 1 && accountDays <= ACCOUNT_DAILY_MAX_DAYS)) {
    return Response.json({ error: "invalid_account_days" }, { status: 400 });
  }

  const results = await service.reconcile({ accountDays });
  const failed = Object.values(results).some(
    (r) => "error" in r || (typeof r.accountDays === "object" && "error" in r.accountDays),
  );
  return Response.json({ results }, { status: failed ? 500 : 200 });
}

function matches(received: string | null, expected: string): boolean {
  if (!received) return false;
  const a = Buffer.from(received);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}
