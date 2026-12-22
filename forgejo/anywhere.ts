// Type imports only: each script is compiled standalone, so runtime imports of sibling files wouldn't resolve.
import type { HookContext } from "../_lib/hook_context";

/**
 * Forgejo has one ROOT_URL. It builds clone URLs, links in emails and redirects from it, and warns on
 * its sign-in page when the page is opened at another address. The chart writes `forgejo.root_url`
 * into app.ini (FORGEJO__server__ROOT_URL) at every start, so the app's values are where it lives.
 * This keeps it on the app's Anywhere address while one exists, and puts it back on the home address
 * (this hook's own `ctx.baseUrl`) once there is none. An address the owner set themselves is never
 * touched. SSH_DOMAIN stays on the LAN address: Anywhere carries web traffic only.
 *
 * HEXOS_SET_ROOT_URL in the app's additional_envs remembers the address HexOS set last, so a later
 * run still knows it as its own after the relay renames it. Forgejo reads only FORGEJO__ envs into
 * app.ini, so the marker changes nothing in the app.
 *
 * An https ROOT_URL makes Forgejo mark its session cookie Secure (COOKIE_SECURE defaults to it),
 * and a browser drops that cookie over plain http, so sign-in at the home address would stop
 * working. While HexOS has set the address, it also sets COOKIE_SECURE=false, which is what the
 * cookie already was with the http home address. HEXOS_SET_COOKIE_SECURE says HexOS added it; a
 * COOKIE_SECURE the owner set themselves is left as it is.
 *
 * A script update writes the app's values back from the script: root_url returns to the home address
 * and additional_envs loses the marker. `afterUpdate` (onAfterUpgrade) puts the Anywhere address back.
 */

const OURS_ENV = "HEXOS_SET_ROOT_URL";
const COOKIE_ENV = "FORGEJO__session__COOKIE_SECURE";
const OURS_COOKIE_ENV = "HEXOS_SET_COOKIE_SECURE";
const HOSTNAME = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/i;

interface Env {
  name: string;
  value: string;
}

type ForgejoValues = { root_url?: unknown; additional_envs?: Env[] };

const trim = (url: string) => url.replace(/\/+$/, "");
const same = (a: string, b: string) => trim(a).toLowerCase() === trim(b).toLowerCase();

/** The first Anywhere name that's a plain hostname, as the https address HexOS writes. */
export function addressOf(names: readonly string[]): string | undefined {
  const name = names.find((candidate) => HOSTNAME.test(candidate));
  return name ? `https://${name.toLowerCase()}` : undefined;
}

export type Plan = { root_url?: string; ours?: string | null; message: string };

/**
 * What to do with Forgejo's root URL, given what it is now, the app's Anywhere names, the address
 * HexOS set last (if any), and the home address this hook ran with.
 */
export function planRootUrl(current: string, names: readonly string[], ours: string | undefined, home: string): Plan {
  const isOurs = ours !== undefined && same(current, ours);
  const target = addressOf(names);
  if (target) {
    if (same(current, target)) {
      return { ours: isOurs ? undefined : target, message: `Forgejo already uses ${target}` };
    }
    if (isOurs || same(current, home) || names.some((name) => same(current, `https://${name}`))) {
      return { root_url: target, ours: target, message: `Forgejo now uses ${target}` };
    }
    return { message: "Forgejo uses an address of your own, so HexOS leaves it as it is" };
  }
  if (isOurs && !same(current, home)) {
    return { root_url: home, ours: null, message: `Forgejo is back on ${home}` };
  }
  if (same(current, home)) return { message: "Turn on HexOS Anywhere for Forgejo first, then run this again" };
  return { message: "Forgejo uses an address of your own, so HexOS leaves it as it is" };
}

/**
 * The envs with HexOS's own entries set for `ours` (the address HexOS set) or taken out (null).
 * The cookie setting is added only when the owner has none, and taken out only when HexOS added it.
 */
export function withMarkers(envs: readonly Env[], ours: string | null): Env[] {
  const cookieIsOurs = envs.some((env) => env.name === OURS_COOKIE_ENV);
  const ownCookie = !cookieIsOurs && envs.some((env) => env.name === COOKIE_ENV);
  const rest = envs.filter(
    (env) => env.name !== OURS_ENV && env.name !== OURS_COOKIE_ENV && !(cookieIsOurs && env.name === COOKIE_ENV),
  );
  if (ours === null) return rest;
  const added = [{ name: OURS_ENV, value: ours }];
  if (!ownCookie) added.push({ name: COOKIE_ENV, value: "false" }, { name: OURS_COOKIE_ENV, value: "1" });
  return [...rest, ...added];
}

/** The owner's card action, and the run HexOS starts when the app's Anywhere address changes. */
export async function anywhere(ctx: HookContext) {
  await sync(ctx, false);
}

/**
 * After a script update put the home address back, puts the Anywhere address back. It never fails
 * the update: when the box lacks the methods or the names can't be read, it changes nothing.
 */
export async function afterUpdate(ctx: HookContext) {
  await sync(ctx, true);
}

async function sync(ctx: HookContext, afterUpdate: boolean) {
  await ctx.registerCheckpoints([
    { id: "names", message: "Reading this app's Anywhere address" },
    { id: "update", message: "Giving Forgejo its address" },
  ]);
  if (typeof ctx.readRemoteAddresses !== "function" || typeof ctx.updateAppValues !== "function") {
    const message = "This server's HexOS needs an update before Forgejo can use its Anywhere address. Try again after it updates.";
    if (!afterUpdate) ctx.fail(message);
    await ctx.skipCheckpoint("names", message);
    await ctx.skipCheckpoint("update", "Forgejo's address stays as it is");
    return;
  }
  let names: string[];
  try {
    names = (await ctx.readRemoteAddresses()).names;
  } catch (err) {
    if (!afterUpdate) throw err;
    ctx.log(`Could not read Anywhere addresses: ${String(err)}`);
    await ctx.skipCheckpoint("names", "Couldn't read this app's Anywhere address");
    await ctx.skipCheckpoint("update", "Forgejo's address stays as it is");
    return;
  }
  await ctx.emitCheckpoint("names");

  const home = trim(ctx.baseUrl);
  let plan: Plan | undefined;
  const changed = await ctx.updateAppValues!((values) => {
    const forgejo = (values.forgejo ??= {}) as ForgejoValues;
    const envs = Array.isArray(forgejo.additional_envs) ? forgejo.additional_envs : [];
    const current = typeof forgejo.root_url === "string" ? forgejo.root_url : home;
    const ours = envs.find((env) => env.name === OURS_ENV)?.value;
    plan = planRootUrl(current, names, ours, home);
    if (plan.root_url !== undefined) forgejo.root_url = plan.root_url;
    if (plan.ours !== undefined) forgejo.additional_envs = withMarkers(envs, plan.ours);
  });

  if (changed) await ctx.emitCheckpoint("update", plan!.message);
  else if (afterUpdate && names.length === 0) await ctx.skipCheckpoint("update", "Forgejo has no Anywhere address, so its address stays as it is");
  else await ctx.skipCheckpoint("update", plan!.message);
}
