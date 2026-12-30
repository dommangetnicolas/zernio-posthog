import type { Config, WorkspaceConfig } from "./config";
import { mediaTypeFromItems, publishedEvent } from "./events";
import type { FetchLike, Sleep } from "./http";
import { errorFields, log } from "./log";
import { PostHogClient } from "./posthog/client";
import { RECONCILE_ACCOUNT_DAYS, syncAccountDaily, WEBHOOK_ACCOUNT_DAYS } from "./sync/account-daily";
import { MemoryStore, UpstashStore, type KeyValueStore } from "./sync/store";
import { syncCursor, syncStateless, type SyncContext, type SyncResult } from "./sync/sync";
import { TRACKED_PLATFORMS } from "./sync/post-index";
import { ZernioClient } from "./zernio/client";
import type { AccountSync, Post, WebhookEvent } from "./zernio/types";

export interface ServiceOptions {
  fetch?: FetchLike;
  sleep?: Sleep;
  store?: KeyValueStore;
  now?: () => Date;
  zernioBaseUrl?: string;
}

export type Mode = "stateless" | "cursor";

/** Result of a reconcile for one workspace. accountDays counts the zernio_account_daily events sent. */
export type ReconcileResult =
  | (SyncResult & { accountDays: number | { error: string } })
  | { error: string };

/** How long a webhook-id is remembered: longer than the signature tolerance, so a replay is always caught. */
export const WEBHOOK_ID_TTL_SECONDS = 15 * 60;

export class Service {
  private readonly store: KeyValueStore | undefined;
  /** Seen webhook ids. Upstash when configured (shared by all instances), else this instance's memory. */
  private readonly seenWebhooks: KeyValueStore;

  constructor(
    private readonly config: Config,
    private readonly options: ServiceOptions = {},
  ) {
    this.store = options.store ?? (config.upstash ? new UpstashStore(config.upstash) : undefined);
    this.seenWebhooks = this.store ?? new MemoryStore();
  }

  /**
   * Records a webhook-id. Returns false if it was already seen, i.e. the request is a replay.
   * If the store fails, the webhook is accepted: syncs are idempotent, a replay only costs API calls.
   */
  async claimWebhook(workspace: string, webhookId: string): Promise<boolean> {
    try {
      return await this.seenWebhooks.setIfAbsent(`zp:${workspace}:webhook:${webhookId}`, "1", WEBHOOK_ID_TTL_SECONDS);
    } catch (err) {
      log("warn", "Webhook replay check failed, accepting", { workspace, webhookId, ...errorFields(err) });
      return true;
    }
  }

  get mode(): Mode {
    return this.store ? "cursor" : "stateless";
  }

  context(workspace: WorkspaceConfig): SyncContext {
    const retry = { fetch: this.options.fetch, sleep: this.options.sleep };
    return {
      workspace: workspace.slug,
      zernio: new ZernioClient(workspace.apiKey, { ...retry, baseUrl: this.options.zernioBaseUrl }),
      posthog: new PostHogClient(this.config.posthog.apiKey, this.config.posthog.host, retry),
      lookbackDays: this.config.lookbackDays,
      now: this.options.now,
    };
  }

  /** Handles a verified webhook. Unknown types and test deliveries are ignored. */
  async handleWebhook(workspace: WorkspaceConfig, event: WebhookEvent): Promise<void> {
    const fields = { workspace: workspace.slug, webhookId: event.id, type: event.type };
    if (event.test) {
      log("info", "Test webhook received, nothing to sync", fields);
      return;
    }

    const started = Date.now();
    try {
      if (event.type === "analytics.synced") {
        const sync = event.data.object as AccountSync;
        const accountId = sync.accountId ?? sync.id;
        const result = await this.onAnalyticsSynced(workspace, accountId);
        log("info", "Sync done", { ...fields, ...result, durationMs: Date.now() - started });
        await this.onAccountDaily(workspace, accountId);
      } else if (event.type === "post.platform.published") {
        const sent = await this.onPostPublished(workspace, event as WebhookEvent<Post>);
        log("info", "Published post handled", { ...fields, events: sent, durationMs: Date.now() - started });
      } else {
        log("info", "Webhook type ignored", fields);
      }
    } catch (err) {
      log("error", "Webhook processing failed", { ...fields, ...errorFields(err), durationMs: Date.now() - started });
      throw err;
    }
  }

  async onAnalyticsSynced(workspace: WorkspaceConfig, accountId: string): Promise<SyncResult> {
    const ctx = this.context(workspace);
    if (this.store) return syncCursor(ctx, this.store);
    const now = this.options.now?.() ?? new Date();
    return syncStateless(ctx, { accountId, readingsSince: new Date(now.getTime() - 24 * 3_600_000) });
  }

  /**
   * Sends today's and yesterday's account totals. A failure is logged, not thrown:
   * the post sync already succeeded, and the daily reconcile sends these days again.
   */
  async onAccountDaily(workspace: WorkspaceConfig, accountId: string): Promise<void> {
    try {
      const events = await syncAccountDaily(this.context(workspace), WEBHOOK_ACCOUNT_DAYS, { accountId });
      log("info", "Account daily sync done", { workspace: workspace.slug, events });
    } catch (err) {
      log("error", "Account daily sync failed", { workspace: workspace.slug, ...errorFields(err) });
    }
  }

  async onPostPublished(workspace: WorkspaceConfig, event: WebhookEvent<Post>): Promise<number> {
    const ctx = this.context(workspace);
    let post = event.data.object;
    if (event.dataTruncated || !Array.isArray(post.platforms)) post = await ctx.zernio.getPost(post.id);

    const legs = post.platforms.filter(
      (leg) =>
        (!event.data.legId || leg.id === event.data.legId) &&
        TRACKED_PLATFORMS.has(leg.platform) &&
        leg.status === "published" &&
        leg.platformPostId &&
        leg.publishedAt,
    );
    const events = legs.map((leg) =>
      publishedEvent({
        workspace: workspace.slug,
        platform: leg.platform,
        platformPostId: leg.platformPostId!,
        zernioPostId: post.id,
        accountId: leg.accountId,
        profileId: leg.profileId ?? post.profileId,
        url: leg.platformPostUrl,
        username: leg.username ?? null,
        publishedAt: leg.publishedAt!,
        mediaType: mediaTypeFromItems(post.mediaItems),
        tags: post.tags ?? [],
      }),
    );
    await ctx.posthog.send(events);
    return events.length;
  }

  /**
   * Full stateless sync of every workspace, one after the other, then the account totals of the
   * last `accountDays` days (up to 92, for a backfill). Returns per-workspace results.
   */
  async reconcile(options: { accountDays?: number } = {}): Promise<Record<string, ReconcileResult>> {
    const results: Record<string, ReconcileResult> = {};
    for (const workspace of Object.values(this.config.workspaces)) {
      const started = Date.now();
      try {
        const ctx = this.context(workspace);
        const posts = await syncStateless(ctx);
        const accountDays = await syncAccountDaily(ctx, options.accountDays ?? RECONCILE_ACCOUNT_DAYS).catch((err) => {
          log("error", "Account daily sync failed", { workspace: workspace.slug, ...errorFields(err) });
          return { error: err instanceof Error ? err.message : String(err) };
        });
        results[workspace.slug] = { ...posts, accountDays };
        log("info", "Reconcile done", { workspace: workspace.slug, ...results[workspace.slug], durationMs: Date.now() - started });
      } catch (err) {
        results[workspace.slug] = { error: err instanceof Error ? err.message : String(err) };
        log("error", "Reconcile failed", { workspace: workspace.slug, ...errorFields(err) });
      }
    }
    return results;
  }
}
