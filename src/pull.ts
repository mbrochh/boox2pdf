// `boox2pdf pull`: incremental copy of the tablet's .ksync folder over adb.
// adb pull always copies everything; this lists the tablet's files with
// their size and modification time in one adb call, then transfers only new
// or changed files (as one tar stream per batch) and removes local copies of
// files deleted on the tablet.
import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";

const MANIFEST = ".boox2pdf-pull.json";
const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

function run(cmd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] });
    const out: Buffer[] = [], err: Buffer[] = [];
    p.stdout.on("data", d => out.push(d)); p.stderr.on("data", d => err.push(d));
    p.on("error", e => reject((e as NodeJS.ErrnoException).code === "ENOENT" ? new Error(`${cmd} not found. Install it with: brew install android-platform-tools`) : e));
    p.on("close", code => code === 0 ? resolve(Buffer.concat(out).toString("utf8"))
      : reject(new Error(`${cmd} ${args[0]} failed (${code}): ${Buffer.concat(err).toString().trim() || Buffer.concat(out).toString().trim().slice(0, 500)}`)));
  });
}

// Stream `tar` from the tablet straight into `tar -x` here.
function tarBatch(adb: string, remote: string, files: string[], local: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const src = spawn(adb, ["exec-out", `cd ${q(remote)} && tar -cf - ${files.map(q).join(" ")}`], { stdio: ["ignore", "pipe", "pipe"] });
    const dst = spawn("tar", ["-xf", "-", "-C", local], { stdio: ["pipe", "ignore", "pipe"] });
    src.stdout.pipe(dst.stdin);
    const errs: string[] = [];
    src.stderr.on("data", d => errs.push(String(d))); dst.stderr.on("data", d => errs.push(String(d)));
    let pending = 2, failed = false;
    const done = (code: number | null) => {
      if (code !== 0) failed = true;
      if (--pending === 0) failed ? reject(new Error(errs.join("").trim() || "tar transfer failed")) : resolve();
    };
    src.on("close", done); dst.on("close", done);
    src.on("error", reject); dst.on("error", reject);
  });
}

export interface PullResult { changed: number; removed: number; total: number; seconds: number }

export async function pull(opts: { remote: string; local: string; adb?: string; log: (m: string) => void }): Promise<PullResult> {
  const t0 = performance.now();
  const adb = opts.adb ?? "adb";
  const local = path.resolve(opts.local);
  await fs.mkdir(local, { recursive: true });

  // 1. One call lists every file with size and mtime.
  const listing = await run(adb, ["shell", `cd ${q(opts.remote)} && find . -type f -exec stat -c '%s %Y %n' {} +`]);
  const remote = new Map<string, string>();
  for (const raw of listing.split("\n")) {
    const line = raw.replace(/\r$/, ""); const m = /^(\d+) (\d+) \.\/(.+)$/.exec(line);
    if (m) remote.set(m[3], `${m[1]} ${m[2]}`);
  }
  if (!remote.size) throw new Error(`No files found in ${opts.remote} on the tablet. Is USB debugging allowed, and does the folder exist?`);

  // 2. Compare with what the last pull recorded and what is on disk.
  let previous: Record<string, string> = {};
  try { previous = JSON.parse(await fs.readFile(path.join(local, MANIFEST), "utf8")); } catch { /* first pull */ }
  const changed: string[] = [];
  for (const [rel, stamp] of remote) {
    if (previous[rel] === stamp) {
      const st = await fs.stat(path.join(local, rel)).catch(() => null);
      if (st && String(st.size) === stamp.split(" ")[0]) continue;
    }
    changed.push(rel);
  }
  opts.log(`${remote.size} files on the tablet, ${changed.length} new or changed.`);

  // 3. Transfer changed files in batches; fall back to adb pull per file.
  const changedSet = new Set(changed);
  const next: Record<string, string> = {};
  for (const [rel, stamp] of remote) if (!changedSet.has(rel)) next[rel] = stamp;
  for (let i = 0; i < changed.length; ) {
    let batch: string[] = [], len = 0;
    while (i < changed.length && batch.length < 400 && len < 60_000) { batch.push(changed[i]); len += changed[i].length + 3; i++; }
    try { await tarBatch(adb, opts.remote, batch, local); }
    catch (e) {
      opts.log(`Batch copy failed (${e instanceof Error ? e.message : String(e)}); copying ${batch.length} files one by one.`);
      for (const rel of batch) {
        await fs.mkdir(path.dirname(path.join(local, rel)), { recursive: true });
        await run(adb, ["pull", `${opts.remote}/${rel}`, path.join(local, rel)]);
      }
    }
    for (const rel of batch) next[rel] = remote.get(rel)!;
    await fs.writeFile(path.join(local, MANIFEST), JSON.stringify(next)); // progress survives an interruption
  }

  // 4. Remove local copies of files the tablet no longer has.
  let removed = 0;
  for (const rel of Object.keys(previous)) {
    if (remote.has(rel)) continue;
    await fs.rm(path.join(local, rel), { force: true }); removed++;
  }
  await fs.writeFile(path.join(local, MANIFEST), JSON.stringify(next));
  return { changed: changed.length, removed, total: remote.size, seconds: (performance.now() - t0) / 1000 };
}
