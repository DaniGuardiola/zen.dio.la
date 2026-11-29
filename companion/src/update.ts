/**
 * zen updating itself: the newest release from GitHub, downloaded, checked (its checksum;
 * that the image and the app in it are signed by the same developer as the zen running
 * now, are zen, and are the version the release says), put in place of this one, and
 * opened. Only for the Mac app, and only where it can replace itself.
 *
 * Only ever when the page asks (its update button, or straight away if the visitor chose
 * "update automatically"), so it never happens while nobody's looking.
 */
import { spawn } from "node:child_process";
import { accessSync, constants, createWriteStream, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import pkg from "../package.json" with { type: "json" };

const REPO = "DaniGuardiola/zen.dio.la";
const log = (...a: unknown[]) => console.log("[update]", ...a);

export type UpdateState = {
  state: "idle" | "downloading" | "checking" | "installing" | "restarting" | "error";
  version?: string; // the one being installed
  done?: number; // bytes downloaded
  total?: number;
  message?: string; // when it went wrong, in plain words
};

let st: UpdateState = { state: "idle" };
export const updateState = () => st;

// --- where this zen is -----------------------------------------------------------------

/** The .app this companion runs from (…/zen.dio.la.app/Contents/Resources/zen-companion). */
function appPath(): string | undefined {
  if (process.env.ZEN_INSTALL !== "app") return undefined;
  const app = dirname(dirname(dirname(process.execPath)));
  return app.endsWith(".app") ? app : undefined;
}

/** Can this zen replace itself? (The app, in a folder we may write to.) */
export function canUpdate(): boolean {
  const app = appPath();
  if (!app) return false;
  try {
    accessSync(dirname(app), constants.W_OK);
    accessSync(app, constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

// --- the newest release ----------------------------------------------------------------

type Release = { version: string; dmg: string; sums: string };
let latest: { at: number; release?: Release } = { at: 0 };

export async function newest(maxAge = 30 * 60_000): Promise<Release | undefined> {
  if (Date.now() - latest.at < maxAge) return latest.release;
  try {
    const r = await fetch(`https://api.github.com/repos/${REPO}/releases/latest`, {
      headers: { Accept: "application/vnd.github+json", "User-Agent": "zen" },
      signal: AbortSignal.timeout(15000),
    });
    if (!r.ok) throw new Error(`GitHub said ${r.status}`);
    const j = (await r.json()) as { tag_name: string; assets: { name: string; browser_download_url: string }[] };
    const url = (name: string) => j.assets.find((a) => a.name === name)?.browser_download_url;
    const dmg = url("zen.dmg");
    const sums = url("SHA256SUMS");
    latest = { at: Date.now(), release: dmg && sums ? { version: j.tag_name.replace(/^v/, ""), dmg, sums } : undefined };
  } catch (e) {
    log("could not look for a new zen:", (e as Error).message);
    latest = { at: Date.now() - maxAge + 5 * 60_000, release: latest.release }; // try again in 5 min
  }
  return latest.release;
}

export function newer(a: string, b: string) {
  const x = a.split(".").map(Number);
  const y = b.split(".").map(Number);
  for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) > (y[i] ?? 0);
  return false;
}

// --- updating ----------------------------------------------------------------------------

const run = async (cmd: string[]) => {
  const p = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  if (code !== 0) throw new Error(`${basename(cmd[0]!)} failed: ${(err || out).trim().split("\n").pop()}`);
  return out + err;
};

/** The developer who signed the zen running now (a Developer ID team), or nothing. */
async function myTeam(app: string) {
  const t = /TeamIdentifier=([A-Z0-9]{10})\b/.exec(await run(["/usr/bin/codesign", "-dv", "--verbose=2", app]))?.[1];
  if (!t) throw new Error("this zen isn't signed by a developer, so it can't check a new one");
  return t;
}

/** Signed by that developer: the image, and the app inside (which must be zen itself). */
const signedBy = (team: string, path: string, id?: string) =>
  run([
    "/usr/bin/codesign", "--verify", "--deep", "--strict",
    `-R=anchor apple generic${id ? ` and identifier "${id}"` : ""} and certificate leaf[subject.OU] = "${team}"`,
    path,
  ]);

/** Update to the newest release. `force`: the visitor pressed update (not the automatic way in).
 * `busy`: someone's in the room elsewhere: an automatic update waits for a quieter moment.
 * `beforeRestart`: just before the app goes, once everything checked out. */
export function startUpdate(opts: { force?: boolean; busy: () => boolean; beforeRestart: () => void }): UpdateState & { ok: boolean } {
  if (st.state !== "idle" && st.state !== "error") return { ...st, ok: true };
  if (!opts.force && opts.busy()) return { state: "error", message: "zen is open in another window", ok: false };
  st = { state: "downloading", done: 0 };
  void update(opts.beforeRestart).catch((e) => {
    log("failed:", e);
    st = { state: "error", version: st.version, message: (e as Error).message };
  });
  return { ...st, ok: true };
}

async function update(beforeRestart: () => void) {
  const app = appPath();
  if (!app || !canUpdate()) throw new Error("this zen can't replace itself; download the new one instead");
  const release = await newest(0);
  if (!release) throw new Error("couldn't reach GitHub to get the new zen");
  if (!newer(release.version, pkg.version)) return void (st = { state: "idle" });
  st = { state: "downloading", version: release.version, done: 0 };
  log(`${pkg.version} -> ${release.version}`);
  const team = await myTeam(app);

  const dir = mkdtempSync(join(tmpdir(), "zen-update-"));
  const dmg = join(dir, "zen.dmg");
  const mnt = join(dir, "mnt");
  const parent = dirname(app);
  const incoming = join(parent, `.${basename(app)}.new`);
  const outgoing = join(parent, `.${basename(app)}.old`);
  let attached = false;
  let swapped = false;
  const detach = async () => {
    if (!attached) return;
    await run(["/usr/bin/hdiutil", "detach", "-quiet", mnt]).catch(() => run(["/usr/bin/hdiutil", "detach", "-quiet", "-force", mnt]));
    attached = false;
  };
  try {
    // Download, counting. A stall (the network gone, the Mac asleep) ends it, not hangs it.
    const abort = new AbortController();
    let idle = setTimeout(() => abort.abort(), 30_000);
    const cap = setTimeout(() => abort.abort(), 20 * 60_000);
    try {
      const r = await fetch(release.dmg, { headers: { "User-Agent": "zen" }, signal: abort.signal });
      if (!r.ok || !r.body) throw new Error(`the download failed (${r.status})`);
      st.total = Number(r.headers.get("content-length")) || undefined;
      const file = createWriteStream(dmg);
      const hash = new Bun.CryptoHasher("sha256");
      for await (const chunk of r.body as unknown as AsyncIterable<Uint8Array>) {
        clearTimeout(idle);
        idle = setTimeout(() => abort.abort(), 30_000);
        hash.update(chunk);
        if (!file.write(chunk)) await new Promise((ok) => file.once("drain", ok));
        st.done = (st.done ?? 0) + chunk.length;
      }
      await new Promise<void>((ok, bad) => file.end((e?: Error | null) => (e ? bad(e) : ok())));
      st = { ...st, state: "checking" };
      const sums = await (await fetch(release.sums, { headers: { "User-Agent": "zen" }, signal: AbortSignal.timeout(20_000) })).text();
      const want = /^([0-9a-f]{64})\s+\*?zen\.dmg$/m.exec(sums)?.[1];
      if (!want || want !== hash.digest("hex")) throw new Error("the download doesn't match its checksum");
    } catch (e) {
      if (abort.signal.aborted) throw new Error("the download stalled; check the connection and try again");
      throw e;
    } finally {
      clearTimeout(idle);
      clearTimeout(cap);
    }

    // Who made it, before anything opens it; then the app inside: zen, the same developer,
    // accepted by macOS, and the version the release says (never an older one).
    await signedBy(team, dmg);
    await run(["/usr/bin/hdiutil", "attach", "-nobrowse", "-readonly", "-noautoopen", "-mountpoint", mnt, dmg]);
    attached = true;
    const fresh = join(mnt, basename(app));
    if (!existsSync(fresh)) throw new Error(`the new zen has no ${basename(app)}`);
    await signedBy(team, fresh, "la.dio.zen");
    const gk = await run(["/usr/sbin/spctl", "--assess", "--type", "execute", "-vv", fresh]);
    if (/override=security disabled/.test(gk)) log("Gatekeeper is off on this Mac; the signature checks above still hold");
    const v = (await run(["/usr/bin/plutil", "-extract", "CFBundleShortVersionString", "raw", join(fresh, "Contents", "Info.plist")])).trim();
    if (v !== release.version || !newer(v, pkg.version)) throw new Error(`the release says ${release.version} but holds ${v}`);

    // In place: copied in beside this one, checked again, then swapped, so there's always a
    // whole zen there.
    st = { ...st, state: "installing" };
    rmSync(incoming, { recursive: true, force: true });
    rmSync(outgoing, { recursive: true, force: true });
    await run(["/usr/bin/ditto", fresh, incoming]);
    await detach();
    await signedBy(team, incoming, "la.dio.zen");
    beforeRestart(); // nothing half-said while the app goes away
    await run(["/bin/mv", app, outgoing]);
    try {
      await run(["/bin/mv", incoming, app]);
      swapped = true;
    } catch (e) {
      await run(["/bin/mv", outgoing, app]); // put this one back
      throw e;
    }

    // Open the new one once this one has quit (the app takes this companion along).
    st = { ...st, state: "restarting" };
    log("installed; restarting");
    const q = (x: string) => `'${x.replace(/'/g, `'\\''`)}'`;
    spawn(
      "/bin/sh",
      ["-c", `while kill -0 ${process.ppid} 2>/dev/null; do sleep 0.2; done; rm -rf ${q(outgoing)} ${q(dir)}; open ${q(app)}`],
      { detached: true, stdio: "ignore" },
    ).unref();
    setTimeout(() => process.kill(process.ppid, "SIGTERM"), 300);
  } catch (e) {
    await detach().catch(() => {});
    try {
      if (!swapped) rmSync(incoming, { recursive: true, force: true });
      rmSync(dir, { recursive: true, force: true });
    } catch {}
    throw e;
  }
}
