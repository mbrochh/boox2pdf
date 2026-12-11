import type { Manifest } from "./types";
import { assembleSources, type CloudDoc, type CloudObject, type Snapshot } from "./manifest";
import { readCblDocs } from "./cblite";
import { renderHandwritingRef } from "./handwriting";
import { readPdfHighlights } from "./pdf-highlights";

// Where BOOX's sync service keeps every notebook and memo on the device:
// note databases under couch/, stroke files under document/ and point/.
export const TABLET_ROOT = "/storage/emulated/0/.ksync";

// Every location the tablet source reads. Folders are relative to root unless
// they start with "/"; database names are folder names inside `databases`,
// with {account} standing for the BOOX account (or share_user).
export interface TabletLayout { root: string; databases: string; notes: string; calendar: string; library: string; documents: string; points: string }
export const DEFAULT_LAYOUT: TabletLayout = {
  root: TABLET_ROOT, databases: "couch",
  notes: "{account}-NOTE_TREE.cblite2", calendar: "{account}-CALENDAR_TREE.cblite2", library: "{account}-READER_LIBRARY.cblite2",
  documents: "document", points: "point",
};
// The account a database name without {account} belongs to.
const FIXED_ACCOUNT = "device";

// A usable root: an absolute path without a trailing slash or ".." segments.
export function isTabletRoot(path: string): boolean {
  return path.startsWith("/") && !path.endsWith("/") && !path.split("/").includes("..");
}
// A usable folder: absolute, or relative to the root, without "..".
export function isTabletFolder(path: string): boolean {
  return !!path && !path.endsWith("/") && !path.split("/").includes("..");
}
// A usable database name: one folder name, with {account} at most once.
export function isDatabaseName(name: string): boolean {
  return !!name && !name.includes("/") && name !== "." && name !== ".." && name.split("{account}").length <= 2;
}
export const resolveTabletPath = (root: string, path: string) => path.startsWith("/") ? path : `${root}/${path}`;

export interface TabletEntry { name: string; type: "file" | "directory"; size: number; mtime: number }
export interface TabletFiles {
  // Entries of a directory; an empty list when it does not exist.
  list(path: string): Promise<TabletEntry[]>;
  read(path: string): Promise<Uint8Array>;
}

type Channel = "notes" | "calendar" | "library";

// Highlights parsed from each book PDF, keyed by path, reused across syncs
// while the file's size and mtime are unchanged.
const pdfCache = new Map<string, { stamp: string; docs: CloudDoc[] | null }>();

// This device has no readable BOOX note store: an Android phone sharing the
// vault, or a tablet without "All files access". Background syncs stay quiet.
export class TabletUnavailableError extends Error {}

// Database name prefixes that are BOOX account IDs, as opposed to share_user
// or a named store: IDs always contain digits.
export function isAccountId(prefix: string): boolean {
  return /\d/.test(prefix) && prefix.length >= 6;
}

// Reads notebooks, memos and highlights from the BOOX apps' own files — the
// same data the BOOX cloud mirrors, including what never uploaded.
export class TabletSource {
  private manifest: Manifest | null = null;
  private objects = new Map<string, CloudObject[]>();
  private paths = new Map<string, string>();

  // onAccounts receives every account ID found on the device as soon as the
  // databases are listed, so callers can hide them from saved logs.
  constructor(private files: TabletFiles, private progress: (message: string) => void = () => {}, private onAccounts: (uids: string[]) => void = () => {}, private layout: TabletLayout = DEFAULT_LAYOUT) {}

  private get couchDir() { return resolveTabletPath(this.layout.root, this.layout.databases); }
  private databaseName(uid: string, kind: Channel) { return this.layout[kind].split("{account}").join(uid); }

  async sources(): Promise<Manifest> {
    const couchDir = this.couchDir, pattern = this.layout.notes;
    this.progress(`Looking for BOOX note databases in ${couchDir}…`);
    let couch: TabletEntry[];
    try { couch = await this.files.list(couchDir); }
    catch (e) { throw new TabletUnavailableError(e instanceof Error ? e.message : String(e)); }
    if (!couch.length) throw new TabletUnavailableError(`This device shows no BOOX note databases in ${couchDir}. If this is your BOOX tablet, give Obsidian "All files access" in Android settings, open the BOOX Notes app once, then sync again. If your tablet keeps them elsewhere, set the BOOX folders in the plugin settings.`);
    // The notes database name, with {account} matching any account.
    const [before, after = null] = pattern.split("{account}");
    const candidates = couch.flatMap(e => after === null
      ? e.name === pattern ? [FIXED_ACCOUNT] : []
      : e.name.length > before.length + after.length && e.name.startsWith(before) && e.name.endsWith(after) ? [e.name.slice(before.length, e.name.length - after.length)] : []);
    const owners = couch.map(e => /^(.+)-[A-Za-z_]+\.cblite2$/.exec(e.name)?.[1]).filter((u): u is string => !!u);
    this.onAccounts([...new Set([...owners, ...(after === null ? [] : candidates)])].filter(isAccountId));
    if (!candidates.length) throw new TabletUnavailableError(`None of the ${couch.length} entries in ${couchDir} matches the notes database name "${pattern}". Found: ${couch.map(e => e.name).join(", ")}. If your tablet names its databases differently, set the notes, calendar memo and library database names in the plugin settings; tablet diagnostics in sync history show what Obsidian finds.`);
    this.progress(`Found BOOX note databases for: ${candidates.join(", ")}.`);
    // Every account ever signed in keeps its databases; share_user holds the
    // notes written while signed out. Prefer the account edited last, then
    // share_user, then any readable database, even an empty one.
    let uid = "", docs: Snapshot | null = null, best = [-1, -1];
    for (const candidate of candidates) {
      const notes = await this.channel(candidate, "notes"), calendar = await this.channel(candidate, "calendar");
      if (!notes && !calendar) continue;
      const snapshot: Snapshot = { notes: notes ?? [], library: [], messages: [], calendar: calendar ?? [] };
      const latest = Math.max(-1, ...[...snapshot.notes, ...snapshot.calendar].map(d => Number(d.updatedAt) || 0));
      const rank = [latest < 0 ? 0 : candidate === "share_user" ? 1 : 2, latest];
      if (rank[0] > best[0] || (rank[0] === best[0] && rank[1] > best[1])) { uid = candidate; docs = snapshot; best = rank; }
    }
    if (!docs) throw new Error(`Obsidian can list the BOOX note databases in ${couchDir} (${candidates.map(c => this.databaseName(c, "notes")).join(", ")}) but cannot see the db.sqlite3 file inside any of them. This usually means Obsidian lacks "All files access": turn it on in Android settings (or off and on again), restart Obsidian, then sync again.`);
    this.progress(`Reading notes from ${this.databaseName(uid, "notes")} (${docs.notes.length} note records, ${docs.calendar.length} memo records).`);
    docs.library = await this.pdfHighlights(await this.channel(uid, "library") ?? []);
    const items = [
      ...docs.notes.filter(d => d.uniqueId && d.status !== 0).map(d => ({ id: String(d.uniqueId), kind: "note" })),
      ...docs.calendar.filter(d => d.uniqueId && d.associateDate).map(d => ({ id: String(d.uniqueId), kind: "calendar" })),
    ];
    this.objects.clear(); this.paths.clear();
    const all: CloudObject[] = [];
    let listed = 0;
    await pool(items, 8, async ({ id, kind }) => {
      const objects = await this.listItem(uid, kind, id);
      this.progress(`Listing handwriting files (${++listed}/${items.length})…`);
      if (!objects.length) return;
      this.objects.set(`${kind}/${id}`, objects);
      all.push(...objects);
    });
    this.manifest = assembleSources(uid, docs, all);
    return this.manifest;
  }

  async object(ref: string): Promise<ArrayBuffer> {
    if (!this.manifest) throw new Error("Cannot export before the tablet's notes are read. Sync again.");
    const rendered = await renderHandwritingRef(ref, this.manifest, (kind, id) => this.objects.get(`${kind}/${id}`) ?? [], async key => {
      const path = this.paths.get(key);
      if (!path) throw new Error(`Page file ${key.split("/").pop()} was not on the tablet when its notes were read; BOOX may still be saving it. Sync again in a moment.`);
      const bytes = await this.files.read(path);
      return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
    }, this.progress);
    if (!rendered) throw new Error(`${ref} is an attachment. Attachments are only available with the BOOX cloud source.`);
    return rendered;
  }

  // Replace each PDF book's database highlights with the ones saved in the
  // file. A book whose file can't be read keeps its database highlights.
  private async pdfHighlights(library: CloudDoc[]): Promise<CloudDoc[]> {
    let out = library;
    for (const book of library) {
      const path = book.nativeAbsolutePath;
      if (!book.uniqueId || book._deleted || !path?.toLowerCase().endsWith(".pdf")) continue;
      const slash = path.lastIndexOf("/");
      let found: CloudDoc[] | null;
      try {
        const entry = (await this.files.list(path.slice(0, slash))).find(e => e.name === path.slice(slash + 1));
        if (!entry) continue;
        const stamp = `${entry.size}-${entry.mtime}`;
        const cached = pdfCache.get(path);
        if (cached?.stamp === stamp) found = cached.docs;
        else {
          this.progress(`Reading highlights in ${book.name ?? "a book"}…`);
          found = await readPdfHighlights(await this.files.read(path), book.uniqueId);
          pdfCache.set(path, { stamp, docs: found });
        }
      } catch (e) {
        this.progress(`Could not read highlights from the file of ${book.name ?? "a book"} (${e instanceof Error ? e.message : String(e)}); using the highlights in the BOOX library database instead.`);
        continue;
      }
      if (!found) continue;
      out = [...out.filter(d => d.documentId !== book.uniqueId || !(d.quote || d.note)), ...found];
    }
    return out;
  }

  // Documents of one channel; null when its database file is not visible.
  private async channel(uid: string, kind: Channel) {
    return (await this.database(this.databaseName(uid, kind)))?.map(d => ({ _id: d.id, ...d.body })) ?? null;
  }

  // Couchbase Lite writes the WAL continuously and checkpoints it into the
  // database file. Read the WAL on both sides of the database read; a changed
  // WAL header means a checkpoint happened in between, so read again.
  private async database(name: string) {
    const dir = `${this.couchDir}/${name}`;
    const names = new Set((await this.files.list(dir)).map(e => e.name));
    if (!names.has("db.sqlite3")) return null;
    const readWal = () => names.has("db.sqlite3-wal") ? this.files.read(`${dir}/db.sqlite3-wal`) : Promise.resolve(undefined);
    for (let attempt = 0; attempt < 3; attempt++) {
      const before = await readWal();
      const db = await this.files.read(`${dir}/db.sqlite3`);
      const after = await readWal();
      if (sameWalHeader(before, after)) return readCblDocs(db, after);
    }
    throw new Error(`BOOX kept writing to ${name} while it was being read (3 attempts). Wait until the BOOX app finishes saving, then sync again.`);
  }

  // Map the tablet's layout onto the cloud key layout the renderer reads:
  // <documents>/<id>/<sub>/<file> → <uid>/<kind>/<id>/<sub>/<file>,
  // <points>/<id>/<layer>/<file> → <uid>/<kind>/<id>/point/<file>.
  private async listItem(uid: string, kind: string, id: string): Promise<CloudObject[]> {
    const out: CloudObject[] = [];
    const add = (sub: string, dir: string, entries: TabletEntry[]) => {
      for (const e of entries) {
        if (e.type !== "file") continue;
        const key = `${uid}/${kind}/${id}/${sub}/${e.name}`;
        this.paths.set(key, `${dir}/${e.name}`);
        out.push({ key, size: e.size, etag: `${e.size}-${e.mtime}`, modified: new Date(e.mtime).toISOString() });
      }
    };
    for (const sub of ["shape", "pageModel/pb", "virtual/page/pb"]) {
      const dir = `${resolveTabletPath(this.layout.root, this.layout.documents)}/${id}/${sub}`;
      add(sub, dir, await this.files.list(dir));
    }
    const points = resolveTabletPath(this.layout.root, this.layout.points);
    for (const layer of await this.files.list(`${points}/${id}`)) {
      if (layer.type !== "directory") continue;
      const dir = `${points}/${id}/${layer.name}`;
      add("point", dir, await this.files.list(dir));
    }
    return out;
  }
}

function sameWalHeader(a?: Uint8Array, b?: Uint8Array): boolean {
  if (!a || !b) return a === b;
  if (a.length > b.length) return false; // the WAL was reset by a checkpoint
  for (let i = 0; i < Math.min(32, a.length); i++) if (a[i] !== b[i]) return false;
  return true;
}

async function pool<T>(items: T[], size: number, task: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, async () => {
    while (next < items.length) await task(items[next++]);
  }));
}
