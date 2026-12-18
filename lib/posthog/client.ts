import { fetchWithRetry, type RetryOptions } from "../http";

export interface PostHogEvent {
  event: string;
  distinct_id: string;
  timestamp: string;
  uuid: string;
  properties: Record<string, unknown>;
}

export const BATCH_SIZE = 500;

export class PostHogError extends Error {
  override name = "PostHogError";
}

/** Sends events to PostHog's /batch/ endpoint, BATCH_SIZE at a time. */
export class PostHogClient {
  constructor(
    private readonly apiKey: string,
    private readonly host: string,
    private readonly options: RetryOptions = {},
  ) {}

  async send(events: PostHogEvent[]): Promise<void> {
    for (let i = 0; i < events.length; i += BATCH_SIZE) {
      const batch = events.slice(i, i + BATCH_SIZE);
      const response = await fetchWithRetry(
        `${this.host}/batch/`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ api_key: this.apiKey, historical_migration: false, batch }),
        },
        this.options,
      );
      if (!response.ok) {
        const text = await response.text().catch(() => "");
        throw new PostHogError(`PostHog /batch/ failed: ${response.status} ${text.slice(0, 200)}`);
      }
    }
  }
}
