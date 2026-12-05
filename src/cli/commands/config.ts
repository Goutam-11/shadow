/**
 * `shadow config` — inspect the resolved layered configuration and the source
 * of each value. Read-only; never writes `.review.yml` or user defaults.
 */

import { ConfigError, formatConfigCheck, loadConfig } from "../../config.ts";
import { CONFIG_HELP } from "../help.ts";
import { hasHelp } from "../helpers.ts";
import type { CliOptions, CliResult } from "../types.ts";

export function runConfig(args: readonly string[], options: CliOptions): CliResult {
  const first = args[0];

  if (first === undefined) return { code: 2, out: CONFIG_HELP };
  if (first === "--help" || first === "-h") return { code: 0, out: CONFIG_HELP };
  if (first !== "check") {
    return { code: 2, out: `unknown config command: ${first}\n\n${CONFIG_HELP}` };
  }

  const rest = args.slice(1);
  if (hasHelp(rest)) return { code: 0, out: CONFIG_HELP };
  if (rest.length > 0) {
    return { code: 2, out: `config check takes no arguments\n\n${CONFIG_HELP}` };
  }

  try {
    return { code: 0, out: formatConfigCheck(loadConfig(options)) };
  } catch (error) {
    if (error instanceof ConfigError) {
      return { code: 2, out: `invalid config: ${error.message}` };
    }
    throw error;
  }
}
