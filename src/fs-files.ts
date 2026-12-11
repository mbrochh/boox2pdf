// TabletFiles backed by a copy of the tablet's .ksync folder on this computer.
import { promises as fs } from "node:fs";
import path from "node:path";
import type { TabletEntry, TabletFiles } from "../vendor/boox-notes-sync/tablet";

export class LocalFiles implements TabletFiles {
  async list(dir: string): Promise<TabletEntry[]> {
    let names: string[];
    try { names = await fs.readdir(dir); }
    catch (e) { if (isMissing(e)) return []; throw e; }
    const out: TabletEntry[] = [];
    for (const name of names) {
      try {
        const st = await fs.stat(path.join(dir, name));
        out.push({ name, type: st.isDirectory() ? "directory" : "file", size: st.size, mtime: st.mtimeMs });
      } catch (e) { if (!isMissing(e)) throw e; }
    }
    return out;
  }
  async read(file: string): Promise<Uint8Array> {
    return new Uint8Array(await fs.readFile(file));
  }
}

export const isMissing = (e: unknown) => (e as NodeJS.ErrnoException)?.code === "ENOENT" || (e as NodeJS.ErrnoException)?.code === "ENOTDIR";

// Every file under a folder, relative paths. Missing folder → empty list.
export async function walk(dir: string, rel = ""): Promise<string[]> {
  let entries: import("node:fs").Dirent[];
  try { entries = await fs.readdir(path.join(dir, rel), { withFileTypes: true }); }
  catch (e) { if (isMissing(e)) return []; throw e; }
  const out: string[] = [];
  for (const e of entries) {
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) out.push(...await walk(dir, r));
    else if (e.isFile()) out.push(r);
  }
  return out;
}
