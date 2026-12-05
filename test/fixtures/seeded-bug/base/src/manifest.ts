export interface Manifest {
  name: string;
  version: string;
}

const manifests = new Map<string, Manifest>();

export async function readManifest(name: string): Promise<Manifest> {
  return manifests.get(name) ?? { name, version: "0.0.0" };
}

export async function writeManifest(name: string, version: string): Promise<void> {
  manifests.set(name, { name, version });
}
