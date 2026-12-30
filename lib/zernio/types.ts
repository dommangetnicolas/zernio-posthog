// Subset of the Zernio API v2 shapes this service reads.
// Source: https://zernio.com/openapi-v2.json

export interface Pagination {
  nextCursor: string | null;
  hasMore: boolean;
}

export interface Page<T> {
  data: T[];
  pagination: Pagination;
}

/** A row of GET /v2/metrics/posts read by list or by id. */
export interface PostMetricRow {
  postId: string | null;
  externalPostId: string | null;
  accountId: string;
  profileId: string | null;
  platform: string;
  platformPostId: string | null;
  platformPostUrl: string | null;
  publishedAt: string | null;
  lastSyncedAt: string | null;
  syncStatus: string;
  metrics: Record<string, number | null>;
  post?: { mediaType: string | null } | null;
  samples?: PostMetricSample[];
}

/** A reading of include=samples: one per analytics sync, oldest first. */
export interface PostMetricSample {
  syncedAt: string;
  views: number | null;
  likes: number | null;
  comments: number | null;
  shares: number | null;
  saves: number | null;
  /** Average watch time per view, in seconds. */
  watchSeconds: number | null;
  completionRate: number | null;
}

/** A row of the changedSince feed: one per post sync. */
export interface PostMetricChange {
  externalPostId: string;
  accountId: string;
  profileId: string;
  platform: string;
  platformPostId: string;
  publishedAt: string;
  syncedAt: string;
  deleted: boolean;
  metrics: Record<string, number | null>;
}

export interface PostLeg {
  id: string;
  accountId: string;
  profileId: string;
  platform: string;
  status: string;
  publishedAt: string | null;
  platformPostId: string | null;
  platformPostUrl: string | null;
  username?: string | null;
}

export interface MediaItem {
  type?: string | null;
}

/** A post of GET /v2/posts and of post webhooks. */
export interface Post {
  id: string;
  status: string;
  profileId: string;
  tags?: string[] | null;
  mediaItems?: MediaItem[] | null;
  platforms: PostLeg[];
}

export interface WebhookEvent<T = unknown> {
  id: string;
  type: string;
  apiVersion: number;
  createdAt: string;
  data: { object: T; legId?: string };
  dataTruncated?: true;
  test?: true;
}

export interface AccountSync {
  id: string;
  accountId: string;
  syncedAt?: string;
  postsUpdated?: number;
}

/** A row of GET /v2/metrics/accounts with granularity=day: one account on one UTC day. */
export interface AccountMetricRow {
  date: string;
  accountId: string;
  profileId: string | null;
  platform: string;
  username: string | null;
  metrics: Record<string, number | null>;
}
