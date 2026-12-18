import { loadConfig, type Config } from "./config";
import { Service } from "./service";

let cached: { config: Config; service: Service } | undefined;

/** Config and service, built once per function instance from process.env. */
export function runtime(): { config: Config; service: Service } {
  if (!cached) {
    const config = loadConfig();
    cached = { config, service: new Service(config) };
  }
  return cached;
}
