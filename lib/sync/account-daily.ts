import { accountDailyEvent, dedupeByUuid } from "../events";
import { ACCOUNT_DAILY_MAX_DAYS } from "../zernio/client";
import { isoDate, TRACKED_PLATFORMS } from "./post-index";
import type { SyncContext } from "./sync";

/** Days re-sent by the daily reconcile: Zernio keeps revising the last few days. */
export const RECONCILE_ACCOUNT_DAYS = 7;
/** Days re-sent after each analytics sync: today and yesterday (UTC). */
export const WEBHOOK_ACCOUNT_DAYS = 2;

/**
 * Sends one zernio_account_daily event per account and day, for the last `days` UTC days, today included.
 * Idempotent: a day whose values did not change produces the same uuid.
 */
export async function syncAccountDaily(
  ctx: SyncContext,
  days: number,
  options: { accountId?: string } = {},
): Promise<number> {
  if (!Number.isInteger(days) || days < 1 || days > ACCOUNT_DAILY_MAX_DAYS) {
    throw new RangeError(`days must be an integer between 1 and ${ACCOUNT_DAILY_MAX_DAYS}`);
  }
  const now = ctx.now?.() ?? new Date();
  const from = new Date(now.getTime() - (days - 1) * 24 * 3_600_000);

  const events = [];
  for await (const row of ctx.zernio.listAccountDaily({
    fromDate: isoDate(from),
    toDate: isoDate(now),
    accountId: options.accountId,
  })) {
    if (!TRACKED_PLATFORMS.has(row.platform) || !row.accountId || !row.date) continue;
    events.push(accountDailyEvent(ctx.workspace, row, now));
  }

  const unique = dedupeByUuid(events);
  await ctx.posthog.send(unique);
  return unique.length;
}
