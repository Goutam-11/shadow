import { bake } from "./bake.ts";
import { writeManifest } from "./manifest.ts";

export interface InstallOptions {
  packageName: string;
  version: string;
}

function validate(options: InstallOptions): void {
  if (options.packageName === "") throw new Error("package name is required");
  if (options.version === "") throw new Error("version is required");
}

/**
 * Install a package: persist the manifest first, then bake its assets.
 *
 * The order matters because bake() reads the manifest from disk.
 */
export async function install(options: InstallOptions): Promise<void> {
  validate(options);

  const startedAt = Date.now();
  const name = options.packageName;

  // Log once per install so a failed run can be correlated with the caller.
  console.log(`install ${name} ${options.version} at ${startedAt}`);

  // Persist the manifest before baking. bake() reads this file.
  await writeManifest(name, options.version);

  // Bake the assets from the manifest that was just written.
  await bake(name);

  console.log(`installed ${name} in ${Date.now() - startedAt}ms`);
}
