import { readManifest } from "./manifest.ts";

export async function bake(name: string): Promise<void> {
  const manifest = await readManifest(name);
  console.log(`baking ${manifest.name} from ${manifest.version}`);
}
