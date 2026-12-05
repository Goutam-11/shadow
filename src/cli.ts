#!/usr/bin/env bun
/**
 * shadow — personal pull-request reviewer.
 *
 * The implementation lives in `./cli/index.ts`; this entrypoint keeps the
 * `import.meta.main` guard because package.json's `bin` points here.
 */

import { run } from "./cli/index.ts";

export * from "./cli/index.ts";

if (import.meta.main) {
  const result = await run(process.argv.slice(2));
  if (result.out) {
    if (result.code === 0) console.log(result.out);
    else console.error(result.out);
  }
  process.exit(result.code);
}
