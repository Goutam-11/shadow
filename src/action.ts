export * from "./action/index.ts";

import { main } from "./action/index.ts";

if (import.meta.main) {
  const result = await main();
  if (result.out !== "") {
    if (result.code === 0) console.log(result.out);
    else console.error(result.out);
  }
  process.exit(result.code);
}
