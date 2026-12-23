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
 * An https ROOT_URL makes Forgejo mark its session and CSRF cookies Secure (COOKIE_SECURE defaults
 * to it), so while Forgejo uses its Anywhere address the owner signs in there: a browser drops those
 * cookies over the plain http home address. HexOS never sets COOKIE_SECURE=false to keep that address
 * working, since a session cookie for an https site must not travel over http. An earlier draft of
 * this hook did set it, as FORGEJO__session__COOKIE_SECURE=false beside HEXOS_SET_COOKIE_SECURE=1.
 * Each run takes out exactly that pair, only when there is one of each with those values. Any other
 * COOKIE_SECURE is the owner's and stays as it is.
 *
 * A script update writes the app's values back from the script: root_url returns to the home address
 * and additional_envs loses the marker. `afterUpdate` (onAfterUpgrade) puts the Anywhere address back.
 */

const OURS_ENV = "HEXOS_SET_ROOT_URL";
const COOKIE_ENV = "FORGEJO__session__COOKIE_SECURE";
const OLD_COOKIE_MARKER = "HEXOS_SET_COOKIE_SECURE";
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
      return { root_url: target, ours: target, message: `Forgejo now uses ${target}. Sign in to Forgejo there.` };
    }
    return { message: "Forgejo uses an address of your own, so HexOS leaves it as it is" };
  }
  if (isOurs && !same(current, home)) {
    return { root_url: home, ours: null, message: `Forgejo is back on ${home}` };
  }
  if (same(current, home)) return { message: "Turn on HexOS Anywhere for Forgejo first, then run this again" };
  return { message: "Forgejo uses an address of your own, so HexOS leaves it as it is" };
}

/** The envs with HexOS's address marker set to `ours` (the address HexOS set) or taken out (null). */
export function withMarker(envs: readonly Env[], ours: string | null): Env[] {
  const rest = envs.filter((env) => env.name !== OURS_ENV);
  return ours === null ? rest : [...rest, { name: OURS_ENV, value: ours }];
}

/**
 * The envs without the pair the earlier draft added, when it is exactly what that draft wrote: one
 * HEXOS_SET_COOKIE_SECURE=1 and one FORGEJO__session__COOKIE_SECURE=false. Anything else (an edited
 * value, a second entry, one without the other) is left as it is.
 */
export function withoutOldCookiePair(envs: readonly Env[]): Env[] {
  const markers = envs.filter((env) => env.name === OLD_COOKIE_MARKER);
  const cookies = envs.filter((env) => env.name === COOKIE_ENV);
  if (markers.length !== 1 || markers[0].value !== "1") return [...envs];
  if (cookies.length !== 1 || cookies[0].value !== "false") return [...envs];
  return envs.filter((env) => env.name !== OLD_COOKIE_MARKER && env.name !== COOKIE_ENV);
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
    const found = Array.isArray(forgejo.additional_envs) ? forgejo.additional_envs : [];
    const envs = withoutOldCookiePair(found);
    if (envs.length !== found.length) forgejo.additional_envs = envs;
    const current = typeof forgejo.root_url === "string" ? forgejo.root_url : home;
    const ours = envs.find((env) => env.name === OURS_ENV)?.value;
    plan = planRootUrl(current, names, ours, home);
    if (plan.root_url !== undefined) forgejo.root_url = plan.root_url;
    if (plan.ours !== undefined) forgejo.additional_envs = withMarker(envs, plan.ours);
  });

  if (changed) await ctx.emitCheckpoint("update", plan!.message);
  else if (afterUpdate && names.length === 0) await ctx.skipCheckpoint("update", "Forgejo has no Anywhere address, so its address stays as it is");
  else await ctx.skipCheckpoint("update", plan!.message);
}
