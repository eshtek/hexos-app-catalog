import { isIP } from "node:net";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";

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
 * - "Use its home address" (useHome) moves it back.
 *
 * The script asks for the address (`address`), so a script update keeps the one Forgejo has. The
 * address HexOS set is noted in hexos/anywhere.json in Forgejo's data folder, not in
 * `additional_envs`, which a script update writes back whole. An address the owner typed is never
 * written over. SSH stays on the home address: Anywhere carries web traffic only.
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
  /** The address HexOS set last, from its note. */
  ours: string | undefined;
  home: string;
}

/** `url` moves Forgejo there. `ours` is what the note says afterwards; null takes it away. */
export type Plan = { url?: string; ours: string | null; message: string } | { skip: string };

const ownAddress = "Forgejo uses an address of your own, so HexOS leaves it as it is. You can change it under Web address";
const isAnywhere = ({ current, names, ours }: Now) =>
  (ours !== undefined && same(current, ours)) || names.some((name) => same(current, `https://${name}`));

/** The install writes `http://<LAN IP>:<port>`, and a server's address can change, so any IP counts. */
const isHome = ({ current, home }: Now) =>
  same(current, home) || (URL.canParse(current) && isIP(new URL(current).hostname.replace(/^\[|\]$/g, "")) !== 0);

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
  if (isHome(now)) return { ours: null, message: "Forgejo already uses its home address" };
  if (!isAnywhere(now)) return { skip: ownAddress };
  return { url: now.home, ours: null, message: `Forgejo is back on its home address, ${now.home}. Sign in there again.` };
}

/** The names changed: only a Forgejo already at its Anywhere address moves. */
export function planFollow(now: Now): Plan {
  if (!isAnywhere(now)) {
    // The owner typed another address since: HexOS forgets the one it set. A note beside the home
    // address stays, since the click writes it just before Forgejo moves.
    if (now.ours !== undefined && !isHome(now)) return { ours: null, message: "Forgejo's address was changed by hand, so HexOS leaves it as it is" };
    return { skip: "Forgejo keeps the address it has. Enable Anywhere for Forgejo moves it" };
  }
  const target = addressOf(now.names);
  return target ? moveTo(target, now.current) : planUseHome(now);
}

// A box may know the folder only by its place on the server
const dataMount = (ctx: HookContext) =>
  ctx.mounts.find((mount) => mount.containerPath === "/var/lib/gitea") ??
  ctx.mounts.find((mount) => mount.hostPath.replace(/\/+$/, "").endsWith("/forgejo/data"));

function readNote(path: string): string | undefined {
  try {
    const { url } = JSON.parse(readFileSync(path, "utf-8")) as { url?: unknown };
    return typeof url === "string" ? url : undefined;
  } catch {
    return undefined;
  }
}

function writeNote(folder: string, path: string, url: string | undefined): void {
  if (url === undefined) return rmSync(path, { force: true });
  if (!existsSync(folder)) {
    mkdirSync(folder);
    chmodSync(folder, 0o700);
  }
  writeFileSync(`${path}.hexos-tmp`, `${JSON.stringify({ url })}\n`, { mode: 0o600 });
  renameSync(`${path}.hexos-tmp`, path);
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
  const ours = data && readNote(notePath);
  if (typeof ctx.readRemoteAddresses !== "function" || typeof ctx.updateAppValues !== "function" || typeof ctx.getAppValues !== "function") {
    ctx.fail("This server's HexOS needs an update before Forgejo can use its Anywhere address. Try again after it updates.");
  }
  if (!data || !ctx.baseUrl) ctx.fail("HexOS couldn't find Forgejo's data folder or its home address. Run this again.");

  const { names } = await ctx.readRemoteAddresses!();
  const home = trim(ctx.baseUrl);
  const current = rootUrl(await ctx.getAppValues!());
  if (current === undefined) ctx.fail("HexOS couldn't read Forgejo's address. Run this again.");
  await ctx.emitCheckpoint("names");

  const result = plan({ current: current!, names, ours, home });
  if ("skip" in result) return ctx.skipCheckpoint("update", result.skip);

  // The note goes first, so an update that lands is never one HexOS doesn't know about
  const noted = result.ours ?? undefined;
  try {
    writeNote(folder, notePath, noted);
  } catch (error) {
    ctx.fail("HexOS couldn't save its note in Forgejo's folder, so Forgejo was left as it was. Run this again.", [
      { label: "Reason", value: error instanceof Error ? error.message : String(error) },
    ]);
  }
  if (result.url === undefined) return ctx.skipCheckpoint("update", result.message);
  const url = result.url;
  try {
    await ctx.updateAppValues!((values) => {
      if (rootUrl(values) !== current) throw new Error("Forgejo's address changed while this ran. Run this again.");
      (values.forgejo as ForgejoValues).root_url = url;
    });
  } catch (error) {
    try {
      // Put the note back, unless the address did land or another run wrote its own note since
      const now = rootUrl(await ctx.getAppValues!().catch(() => null));
      if ((now === undefined || !same(now, url)) && readNote(notePath) === noted) writeNote(folder, notePath, ours);
    } catch {
      // The update's own error is the one the owner needs
    }
    throw error;
  }
  await ctx.emitCheckpoint("update", result.message);
}

export const useAnywhere = (ctx: HookContext) => run(ctx, planUseAnywhere);
export const useHome = (ctx: HookContext) => run(ctx, planUseHome);
export const follow = (ctx: HookContext) => run(ctx, planFollow);
