import { randomUUID } from "node:crypto";
import { isIP } from "node:net";
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";

// Type imports only: each script is compiled standalone, so runtime imports of sibling files wouldn't resolve.
import type { HookContext } from "../_lib/hook_context";

/**
 * Forgejo has one ROOT_URL (`forgejo.root_url`). It builds links in emails and redirects from it, and
 * warns when the page is opened at another address. An https ROOT_URL also makes Forgejo mark its
 * session cookie Secure, which a browser drops at the plain http home address, so sign-in there stops
 * working. HexOS never turns that protection off (COOKIE_SECURE). So:
 *
 * - "Enable Anywhere for Forgejo" (useAnywhere) is the owner's click. Only it moves Forgejo.
 * - follow runs again whenever the Anywhere names change. It moves only a Forgejo that already uses its
 *   Anywhere address: to the new name after a rename, home once there is none.
 * - "Use its home address" (useHome) moves it back from any https address, also one HexOS has no note
 *   of, and from the server's earlier home address.
 *
 * The script asks for the address (`address`), so a script update keeps the one Forgejo has. The
 * address HexOS set is noted in hexos/anywhere.json in Forgejo's data folder, not in
 * `additional_envs`, which a script update writes back whole. While Forgejo moves, the note has the old
 * and the new address, so a move that stops halfway is still known. Only that last click writes over
 * an address the owner typed. SSH stays on the home address: Anywhere carries web traffic only.
 */

const HOSTNAME = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/i;

type ForgejoValues = { root_url?: unknown };

const trim = (url: string) => url.replace(/\/+$/, "");
const same = (a: string, b: string) => trim(a).toLowerCase() === trim(b).toLowerCase();

/** The first Anywhere name that's a plain hostname, as the https address HexOS writes. */
export function addressOf(names: readonly string[]): string | undefined {
  const name = names.find((candidate) => HOSTNAME.test(candidate));
  return name ? `https://${name.toLowerCase()}` : undefined;
}

export interface Now {
  /** Forgejo's root URL as its settings have it. */
  current: string;
  names: readonly string[];
  /** The addresses HexOS set, from its note. */
  ours: readonly string[];
  home: string;
}

/** `url` moves Forgejo there. `ours` is what the note says once it's there; null takes it away. */
export type Plan = { url?: string; ours: string | null; message: string } | { skip: string };

const ownAddress = "Forgejo uses an address of your own, so HexOS leaves it as it is. You can change it under Web address";
const isAnywhere = ({ current, names, ours }: Now) =>
  ours.some((url) => same(current, url)) || names.some((name) => same(current, `https://${name}`));

/** The install writes `http://<LAN IP>:<port>`, and a server's address can change, so any plain http IP counts. */
function isHome({ current, home }: Now): boolean {
  if (same(current, home)) return true;
  if (!URL.canParse(current)) return false;
  const { protocol, hostname } = new URL(current);
  return protocol === "http:" && isIP(hostname.replace(/^\[|\]$/g, "")) !== 0;
}

const moveTo = (target: string, current: string): Plan => ({
  ...(same(current, target) ? {} : { url: target }),
  ours: target,
  message: `Forgejo uses ${target}. Sign in there from now on, at home too.`,
});

/** The owner's click. */
export function planUseAnywhere(now: Now): Plan {
  const target = addressOf(now.names);
  if (!isAnywhere(now) && !isHome(now)) return { skip: ownAddress };
  return target ? moveTo(target, now.current) : { skip: "Turn on HexOS Anywhere for Forgejo first, then run this again" };
}

/** The way home, also with the names still there. */
export function planUseHome(now: Now): Plan {
  const { current, home } = now;
  if (same(current, home)) return { ours: null, message: "Forgejo already uses its home address" };
  if (!isHome(now) && !/^https:/i.test(current)) return { skip: ownAddress };
  return { url: home, ours: null, message: `Forgejo moved from ${current} to its home address, ${home}. Sign in there again.` };
}

/** The names changed: only a Forgejo already at its Anywhere address moves. */
export function planFollow(now: Now): Plan {
  if (!isAnywhere(now)) {
    // The owner typed another address since: HexOS forgets the one it set. A note beside the home
    // address stays, since the click writes it just before Forgejo moves.
    if (now.ours.length > 0 && !isHome(now)) return { ours: null, message: "Forgejo's address was changed by hand, so HexOS leaves it as it is" };
    return { skip: "Forgejo keeps the address it has. Enable Anywhere for Forgejo moves it" };
  }
  const target = addressOf(now.names);
  return target ? moveTo(target, now.current) : planUseHome(now);
}

// A box may know the folder only by its place on the server
const dataMount = (ctx: HookContext) =>
  ctx.mounts.find((mount) => mount.containerPath === "/var/lib/gitea") ??
  ctx.mounts.find((mount) => mount.hostPath.replace(/\/+$/, "").endsWith("/forgejo/data"));

function readNote(path: string): string[] {
  try {
    const { urls } = JSON.parse(readFileSync(path, "utf-8")) as { urls?: unknown };
    return Array.isArray(urls) ? urls.filter((url) => typeof url === "string") : [];
  } catch {
    return [];
  }
}

function writeNote(folder: string, path: string, urls: readonly string[]): void {
  if (!urls.length) return rmSync(path, { force: true });
  if (mkdirSync(folder, { recursive: true })) chmodSync(folder, 0o700);
  // Two runs can write at once
  const temporary = `${path}.${randomUUID()}.hexos-tmp`;
  writeFileSync(temporary, `${JSON.stringify({ urls })}\n`, { mode: 0o600 });
  renameSync(temporary, path);
}

const rootUrl = (values: Record<string, unknown> | null | undefined) => {
  const url = (values?.forgejo as ForgejoValues | undefined)?.root_url;
  return typeof url === "string" ? url : undefined;
};

async function run(ctx: HookContext, plan: (now: Now) => Plan): Promise<void> {
  await ctx.registerCheckpoints([
    { id: "names", message: "Reading this app's Anywhere address" },
    { id: "update", message: "Giving Forgejo its address" },
  ]);
  const data = dataMount(ctx);
  const folder = `${data?.localPath}/hexos`;
  const notePath = `${folder}/anywhere.json`;
  if (typeof ctx.readRemoteAddresses !== "function" || typeof ctx.updateAppValues !== "function" || typeof ctx.getAppValues !== "function") {
    ctx.fail("This server's HexOS needs an update before Forgejo can use its Anywhere address. Try again after it updates.");
  }
  if (!data || !ctx.baseUrl) ctx.fail("HexOS couldn't find Forgejo's data folder or its home address. Run this again.");

  const home = trim(ctx.baseUrl);
  const readNames = async () => (await ctx.readRemoteAddresses!()).names;

  const move = async (names: readonly string[], decide: (now: Now) => Plan): Promise<{ moved: boolean; message: string }> => {
    const current = rootUrl(await ctx.getAppValues!());
    if (current === undefined) ctx.fail("HexOS couldn't read Forgejo's address. Run this again.");
    const now: Now = { current: current!, names, ours: readNote(notePath), home };
    const result = decide(now);
    if ("skip" in result) return { moved: false, message: result.skip };

    const { url, message } = result;
    const settled = result.ours === null ? [] : [result.ours];
    // Until the update lands Forgejo can be at either address, so the note has both. It stays that way
    // when the update fails, since a failed answer doesn't show where Forgejo is. An address HexOS
    // doesn't know isn't noted: it's the owner's.
    const pending = [...new Set([...settled, ...(isAnywhere(now) ? [now.current] : []), ...now.ours])];
    try {
      writeNote(folder, notePath, url === undefined ? settled : pending);
    } catch (error) {
      ctx.fail("HexOS couldn't save its note in Forgejo's folder, so Forgejo was left as it was. Run this again.", [
        { label: "Reason", value: error instanceof Error ? error.message : String(error) },
      ]);
    }
    if (url === undefined) return { moved: false, message };
    await ctx.updateAppValues!((values) => {
      if (rootUrl(values) !== current) throw new Error("Forgejo's address changed while this ran. Run this again.");
      (values.forgejo as ForgejoValues).root_url = url;
    });
    try {
      writeNote(folder, notePath, settled);
    } catch (error) {
      ctx.log(`The note keeps the old address too: ${error}`);
    }
    return { moved: true, message };
  };

  const names = await readNames();
  await ctx.emitCheckpoint("names");
  let { moved, message } = await move(names, plan);
  if (!moved) return ctx.skipCheckpoint("update", message);

  // A run for names that changed meanwhile found Forgejo still at its old address
  const after = await readNames();
  if (addressOf(after) !== addressOf(names)) {
    const again = await move(after, planFollow);
    if (again.moved) message = again.message;
  }
  await ctx.emitCheckpoint("update", message);
}

export const useAnywhere = (ctx: HookContext) => run(ctx, planUseAnywhere);
export const useHome = (ctx: HookContext) => run(ctx, planUseHome);
export const follow = (ctx: HookContext) => run(ctx, planFollow);
