import { readManifest } from "./manifest.ts";

export async function bake(name: string): Promise<void> {
  const manifest = await readManifest(name);
  // Include the version so the log matches the manifest that was read.
  console.log(`baking ${manifest.name}@${manifest.version} from ${manifest.version}`);
}
