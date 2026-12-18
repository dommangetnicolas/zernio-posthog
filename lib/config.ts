export interface WorkspaceConfig {
  slug: string;
  apiKey: string;
  webhookSecret: string;
}

export interface Config {
  workspaces: Record<string, WorkspaceConfig>;
  posthog: { apiKey: string; host: string };
  lookbackDays: number;
  cronSecret: string | undefined;
  upstash: { url: string; token: string } | undefined;
}

export class ConfigError extends Error {
  override name = "ConfigError";
}

const SLUG = /^[a-z0-9][a-z0-9_-]{0,62}$/i;

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  return {
    workspaces: parseWorkspaces(env.ZERNIO_WORKSPACES),
    posthog: {
      apiKey: required(env, "POSTHOG_API_KEY"),
      host: (env.POSTHOG_HOST || "https://us.i.posthog.com").replace(/\/+$/, ""),
    },
    lookbackDays: parseLookback(env.LOOKBACK_DAYS),
    cronSecret: env.CRON_SECRET || undefined,
    upstash:
      env.UPSTASH_REDIS_REST_URL && env.UPSTASH_REDIS_REST_TOKEN
        ? { url: env.UPSTASH_REDIS_REST_URL, token: env.UPSTASH_REDIS_REST_TOKEN }
        : undefined,
  };
}

function required(env: Record<string, string | undefined>, name: string): string {
  const value = env[name];
  if (!value) throw new ConfigError(`${name} is not set`);
  return value;
}

function parseWorkspaces(raw: string | undefined): Record<string, WorkspaceConfig> {
  if (!raw) throw new ConfigError("ZERNIO_WORKSPACES is not set");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ConfigError("ZERNIO_WORKSPACES is not valid JSON");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new ConfigError('ZERNIO_WORKSPACES must be an object: { "<slug>": { "apiKey", "webhookSecret" } }');
  }

  const workspaces: Record<string, WorkspaceConfig> = {};
  for (const [slug, value] of Object.entries(parsed)) {
    if (!SLUG.test(slug)) throw new ConfigError(`Invalid workspace slug "${slug}": use letters, digits, - and _`);
    const { apiKey, webhookSecret } = (value ?? {}) as Record<string, unknown>;
    if (typeof apiKey !== "string" || !apiKey) throw new ConfigError(`Workspace "${slug}" has no apiKey`);
    if (typeof webhookSecret !== "string" || !webhookSecret.startsWith("whsec_")) {
      throw new ConfigError(`Workspace "${slug}" needs a webhookSecret starting with whsec_`);
    }
    workspaces[slug] = { slug, apiKey, webhookSecret };
  }
  if (Object.keys(workspaces).length === 0) throw new ConfigError("ZERNIO_WORKSPACES has no workspace");
  return workspaces;
}

/** Looks up a workspace by slug. Own keys only, so "__proto__" or "constructor" find nothing. */
export function findWorkspace(config: Pick<Config, "workspaces">, slug: string): WorkspaceConfig | undefined {
  return Object.hasOwn(config.workspaces, slug) ? config.workspaces[slug] : undefined;
}

function parseLookback(raw: string | undefined): number {
  if (!raw) return 7;
  const days = Number(raw);
  if (!Number.isInteger(days) || days < 1 || days > 90) {
    throw new ConfigError("LOOKBACK_DAYS must be an integer between 1 and 90");
  }
  return days;
}
