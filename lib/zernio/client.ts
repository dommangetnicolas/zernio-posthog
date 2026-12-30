import { fetchWithRetry, type RetryOptions } from "../http";
import type { AccountMetricRow, Page, Post, PostMetricChange, PostMetricRow } from "./types";

export const ZERNIO_BASE_URL = "https://api.zernio.com/v2";

/** include=samples accepts at most 10 post ids per request. */
export const SAMPLES_BATCH_SIZE = 10;

/** attribution=received accepts a window of at most 92 days. */
export const ACCOUNT_DAILY_MAX_DAYS = 92;
const ACCOUNT_DAILY_METRICS = "views,likes,comments,shares,saves,postCount,followers";

export class ZernioApiError extends Error {
  override name = "ZernioApiError";
  constructor(
    readonly status: number,
    readonly code: string | undefined,
    readonly reason: string | undefined,
    message: string,
  ) {
    super(message);
  }

  get cursorExpired(): boolean {
    return this.status === 400 && this.reason === "cursor_expired";
  }
}

type Params = Record<string, string | number | undefined>;

export interface ZernioClientOptions extends RetryOptions {
  baseUrl?: string;
}

export class ZernioClient {
  private readonly baseUrl: string;

  constructor(
    private readonly apiKey: string,
    private readonly options: ZernioClientOptions = {},
  ) {
    this.baseUrl = options.baseUrl ?? ZERNIO_BASE_URL;
  }

  async get<T>(path: string, params: Params = {}): Promise<T> {
    const url = new URL(this.baseUrl + path);
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined && value !== "") url.searchParams.set(key, String(value));
    }
    const response = await fetchWithRetry(
      url.toString(),
      { headers: { Authorization: `Bearer ${this.apiKey}`, Accept: "application/json" } },
      this.options,
    );
    const body = (await response.json().catch(() => undefined)) as
      | { error?: { code?: string; message?: string; details?: { reason?: string } } }
      | undefined;
    if (!response.ok) {
      const error = body?.error;
      throw new ZernioApiError(
        response.status,
        error?.code,
        error?.details?.reason,
        `Zernio GET ${path} failed: ${response.status} ${error?.code ?? ""} ${error?.message ?? ""}`.trim(),
      );
    }
    return body as T;
  }

  /** Follows nextCursor until hasMore is false. Pages can be short or empty while hasMore is true. */
  async *paginate<T>(path: string, params: Params): AsyncGenerator<T> {
    let cursor: string | undefined;
    do {
      const page = await this.get<Page<T>>(path, { ...params, limit: 100, cursor });
      yield* page.data;
      cursor = page.pagination.hasMore ? (page.pagination.nextCursor ?? undefined) : undefined;
    } while (cursor);
  }

  /** Posts published from fromDate (YYYY-MM-DD) that have stored metrics, with their media type. */
  listPostMetrics(params: { fromDate: string; accountId?: string }): AsyncGenerator<PostMetricRow> {
    return this.paginate<PostMetricRow>("/metrics/posts", {
      ...params,
      syncStatus: "synced",
      include: "post",
    });
  }

  /** Readings of the given posts, synced on or after fromDate (YYYY-MM-DD). */
  async getSamples(
    by: "postId" | "platformPostId",
    ids: string[],
    fromDate?: string,
  ): Promise<PostMetricRow[]> {
    const rows: PostMetricRow[] = [];
    for (let i = 0; i < ids.length; i += SAMPLES_BATCH_SIZE) {
      const batch = ids.slice(i, i + SAMPLES_BATCH_SIZE);
      const page = await this.get<Page<PostMetricRow>>("/metrics/posts", {
        [by]: batch.join(","),
        include: "samples",
        fromDate,
      });
      rows.push(...page.data);
    }
    return rows;
  }

  /**
   * One row per account and UTC day, fromDate to toDate inclusive (YYYY-MM-DD).
   * Each interaction is counted on the day it arrived, whatever the age of the post.
   */
  listAccountDaily(params: { fromDate: string; toDate: string; accountId?: string }): AsyncGenerator<AccountMetricRow> {
    return this.paginate<AccountMetricRow>("/metrics/accounts", {
      ...params,
      granularity: "day",
      attribution: "received",
      metrics: ACCOUNT_DAILY_METRICS,
    });
  }

  /** Published posts scheduled from fromDate (ISO date-time), with tags and per-platform legs. */
  listPosts(params: { fromDate: string; accountId?: string }): AsyncGenerator<Post> {
    return this.paginate<Post>("/posts", {
      ...params,
      status: "published",
      fields: "id,status,profileId,tags,mediaItems,platforms",
    });
  }

  getPost(postId: string): Promise<Post> {
    return this.get(`/posts/${encodeURIComponent(postId)}`);
  }

  /** One page of the change feed. Pass "now" to get a starting cursor. */
  changes(cursor: string): Promise<Page<PostMetricChange>> {
    return this.get<Page<PostMetricChange>>("/metrics/posts", { changedSince: cursor, limit: 100 });
  }
}
