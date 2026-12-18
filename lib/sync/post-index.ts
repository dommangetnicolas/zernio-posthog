import { postKey, type PostMeta } from "../events";
import type { ZernioClient } from "../zernio/client";

export type PostIndex = Map<string, PostMeta>;

export const TRACKED_PLATFORMS = new Set(["tiktok", "instagram"]);

/**
 * Posts published since `since` that have stored metrics, keyed by platform and platform post id.
 * Joins the metrics list (ids, url, media type) with the posts list (tags, username).
 */
export async function buildPostIndex(
  client: ZernioClient,
  workspace: string,
  since: Date,
  accountId?: string,
): Promise<PostIndex> {
  const index: PostIndex = new Map();

  for await (const row of client.listPostMetrics({ fromDate: isoDate(since), accountId })) {
    if (!TRACKED_PLATFORMS.has(row.platform) || !row.platformPostId) continue;
    index.set(postKey(row.platform, row.platformPostId), {
      workspace,
      platform: row.platform,
      platformPostId: row.platformPostId,
      zernioPostId: row.postId,
      accountId: row.accountId,
      profileId: row.profileId,
      url: row.platformPostUrl,
      username: null,
      publishedAt: row.publishedAt,
      mediaType: row.post?.mediaType ?? null,
      tags: [],
    });
  }
  if (index.size === 0) return index;

  // Posts are listed by scheduled time; a day of margin covers posts scheduled just before `since`.
  const postsSince = new Date(since.getTime() - 24 * 3_600_000);
  for await (const post of client.listPosts({ fromDate: postsSince.toISOString(), accountId })) {
    for (const leg of post.platforms ?? []) {
      if (!leg.platformPostId) continue;
      const meta = index.get(postKey(leg.platform, leg.platformPostId));
      if (!meta) continue;
      meta.tags = post.tags ?? [];
      meta.username = leg.username ?? null;
      meta.url ??= leg.platformPostUrl;
      meta.zernioPostId ??= post.id;
    }
  }
  return index;
}

/** YYYY-MM-DD in UTC. */
export function isoDate(date: Date): string {
  return date.toISOString().slice(0, 10);
}
