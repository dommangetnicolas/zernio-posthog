import { ConfigError } from "@/lib/config";
import { log } from "@/lib/log";
import { runtime } from "@/lib/runtime";
import { version } from "@/package.json";

export const dynamic = "force-dynamic";

/** Mode and settings. Public: returns no secrets and no workspace slugs (they are part of the webhook URLs). */
export async function GET() {
  try {
    const { config, service } = runtime();
    return Response.json({
      ok: true,
      version,
      mode: service.mode,
      workspaces: Object.keys(config.workspaces).length,
      lookbackDays: config.lookbackDays,
      cron: Boolean(config.cronSecret),
    });
  } catch (err) {
    if (err instanceof ConfigError) {
      // The detail can name a workspace: log it, do not return it.
      log("error", "Invalid configuration", { reason: err.message });
      return Response.json({ ok: false, version, error: "invalid_configuration" }, { status: 500 });
    }
    throw err;
  }
}
