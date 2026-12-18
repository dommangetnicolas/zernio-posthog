import { ConfigError } from "@/lib/config";
import { runtime } from "@/lib/runtime";
import { version } from "@/package.json";

export const dynamic = "force-dynamic";

/** Mode and configured workspace slugs. Never returns secrets. */
export async function GET() {
  try {
    const { config, service } = runtime();
    return Response.json({
      ok: true,
      version,
      mode: service.mode,
      workspaces: Object.keys(config.workspaces),
      lookbackDays: config.lookbackDays,
      cron: Boolean(config.cronSecret),
    });
  } catch (err) {
    if (err instanceof ConfigError) {
      return Response.json({ ok: false, version, error: err.message }, { status: 500 });
    }
    throw err;
  }
}
