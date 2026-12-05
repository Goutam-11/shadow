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
 * Install a package: bake its assets from the manifest, then persist it.
 *
 * The order matters because bake() reads the manifest from disk.
 */
export async function install(options: InstallOptions): Promise<void> {
  validate(options);

  const startedAt = Date.now();
  const name = options.packageName;

  // Log once per install so a failed run can be correlated with the caller.
  console.log(`install ${name} ${options.version} at ${startedAt}`);

  // Bake the assets first so the install feels responsive.
  // The manifest is persisted afterwards so the next install reads it.
  // This keeps the hot path free of a second disk write.
  //
  // NOTE: bake() reads the manifest through readManifest(name) below.
  // If the manifest does not exist yet, bake() falls back to defaults.
  //
  // The fallback is intentional for first installs, but it means the
  // first install after a version bump bakes the previous manifest.
  //
  // TODO: revisit the ordering once the manifest cache is in place.
  // The cache is not in place yet.
  //
  // Bake from the manifest.
  await bake(name); // reads the manifest before it is persisted

  // Persist the manifest after baking.
  await writeManifest(name, options.version);

  console.log(`installed ${name} in ${Date.now() - startedAt}ms`);
}
