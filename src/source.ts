// Opens a copied .ksync folder with the vendored BOOX Notes Sync reader.
import { existsSync, promises as fs } from "node:fs";
import path from "node:path";
import { readCblDocs } from "../vendor/boox-notes-sync/cblite";
import type { CloudObject } from "../vendor/boox-notes-sync/manifest";
import { DEFAULT_LAYOUT, TabletSource } from "../vendor/boox-notes-sync/tablet";
import type { Manifest } from "../vendor/boox-notes-sync/types";
import { LocalFiles } from "./fs-files";

export interface Opened {
  root: string;
  manifest: Manifest;
  objectsOf: (kind: string, id: string) => CloudObject[];
  get: (key: string) => Promise<ArrayBuffer>;
  records: Map<string, Record<string, unknown>>; // notes database records by uniqueId
}

// Accepts the .ksync folder itself or a folder that contains it.
export function resolveKsync(arg: string): string {
  const abs = path.resolve(arg);
  if (existsSync(path.join(abs, "couch"))) return abs;
  if (existsSync(path.join(abs, ".ksync", "couch"))) return path.join(abs, ".ksync");
  throw new Error(`${abs} does not look like a .ksync folder (no "couch" folder inside). Point boox2pdf at the copied .ksync folder.`);
}

export async function openKsync(root: string, log: (m: string) => void): Promise<Opened> {
  const source = new TabletSource(new LocalFiles(), log, () => {}, { ...DEFAULT_LAYOUT, root });
  const manifest = await source.sources();
  // The reader keeps its file lists private; boox2pdf reads them without
  // changing the vendored code.
  const internal = source as unknown as { objects: Map<string, CloudObject[]>; paths: Map<string, string> };
  const records = new Map<string, Record<string, unknown>>();
  const uid = manifest.account.uid;
  if (uid) {
    const dir = path.join(root, "couch", DEFAULT_LAYOUT.notes.split("{account}").join(uid));
    try {
      const db = new Uint8Array(await fs.readFile(path.join(dir, "db.sqlite3")));
      const wal = await fs.readFile(path.join(dir, "db.sqlite3-wal")).then(b => new Uint8Array(b), () => undefined);
      for (const d of readCblDocs(db, wal)) { const id = d.body.uniqueId; if (typeof id === "string") records.set(id, d.body); }
    } catch (e) { log(`Could not re-read the notes database for background details: ${e instanceof Error ? e.message : String(e)}`); }
  }
  return {
    root, manifest, records,
    objectsOf: (kind, id) => internal.objects.get(`${kind}/${id}`) ?? [],
    get: async key => {
      const file = internal.paths.get(key);
      if (!file) throw new Error(`Missing file for ${key}`);
      const b = await fs.readFile(file);
      return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;
    },
  };
}
