// Type imports only: each script is compiled standalone, so runtime imports of sibling files wouldn't resolve.
import type { HookContext } from "../_lib/hook_context";

/**
 * ntfy puts its own Base URL into the web app, attachment links and the click-through URL of every
 * notification, so it only makes sense for whichever address a subscriber is actually using. This
 * keeps it pointed at the app's Anywhere address while one exists, and back at its home address
 * (this hook's own `ctx.baseUrl`, which doesn't change) once it doesn't - an address the owner typed
 * themselves, home or Anywhere alike, is never touched.
 *
 * HEXOS_SET_BASE_URL (in the app's own additional_envs, alongside the chart's other settings - no
 * separate file of HexOS's own needed) remembers the Anywhere address HexOS set last, so a later
 * run still recognizes it as its own even after the relay rotates the name out from under it.
 *
 * A script update writes the app's values back from the script: base_url returns to the install
 * answer and additional_envs to [], taking HEXOS_SET_BASE_URL with it. Both go together, so the
 * plan below still holds afterwards: the install answer is the home address, which HexOS may move.
 * `afterUpdate` runs then (onAfterUpgrade) to put the Anywhere address back. A remote-address hook
 * may only have userAction as its event, so that is a hook of its own.
 */

const OURS_ENV = "HEXOS_SET_BASE_URL";
const HOSTNAME = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/i;

interface Env {
  name: string;
  value: string;
}

type NtfyValues = { base_url?: unknown; additional_envs?: Env[] };

const trim = (url: string) => url.replace(/\/+$/, "");
const same = (a: string, b: string) => trim(a).toLowerCase() === trim(b).toLowerCase();

/** The first Anywhere name that's a plain hostname, as the https address HexOS writes. */
export function addressOf(names: readonly string[]): string | undefined {
  const name = names.find((candidate) => HOSTNAME.test(candidate));
  return name ? `https://${name.toLowerCase()}` : undefined;
}

export type Plan = { base_url?: string; ours?: string | null; message: string };

/**
 * What to do with ntfy's Base URL, given what it's set to now, this app's current Anywhere names,
 * the address HexOS set it to last (if any), and the home address this hook itself ran with.
 */
export function planBaseUrl(current: string, names: readonly string[], ours: string | undefined, home: string): Plan {
  const isOurs = ours !== undefined && same(current, ours);
  const target = addressOf(names);
  if (target) {
    if (same(current, target)) {
      return { ours: isOurs ? undefined : target, message: `ntfy already uses ${target} as its Base URL` };
    }
    if (isOurs || same(current, home) || names.some((name) => same(current, `https://${name}`))) {
      return { base_url: target, ours: target, message: `ntfy's Base URL is now ${target}` };
    }
    return { message: "ntfy uses a Base URL of your own, so HexOS leaves it as it is" };
  }
  if (isOurs && !same(current, home)) {
    return { base_url: home, ours: null, message: `ntfy's Base URL is back to ${home}` };
  }
  if (same(current, home)) return { message: "Turn on HexOS Anywhere for ntfy first, then run this again" };
  return { message: "ntfy uses a Base URL of your own, so HexOS leaves it as it is" };
}

/** The owner's card action, and the run HexOS starts when the app's Anywhere address changes. */
export async function anywhere(ctx: HookContext) {
  await sync(ctx, false);
}

/**
 * After a script update put the install answer back, puts the Anywhere address back. It never
 * fails the update: on a box without the methods it needs, or when the names can't be read, it
 * skips and changes nothing rather than guess.
 */
export async function afterUpdate(ctx: HookContext) {
  await sync(ctx, true);
}

async function sync(ctx: HookContext, afterUpdate: boolean) {
  await ctx.registerCheckpoints([
    { id: "names", message: "Reading this app's Anywhere address" },
    { id: "update", message: "Giving ntfy its Base URL" },
  ]);
  if (typeof ctx.readRemoteAddresses !== "function" || typeof ctx.updateAppValues !== "function") {
    const message = "This server's HexOS needs an update before ntfy can use its Anywhere address. Try again after it updates.";
    if (!afterUpdate) ctx.fail(message);
    await ctx.skipCheckpoint("names", message);
    await ctx.skipCheckpoint("update", "ntfy's Base URL stays as it is");
    return;
  }
  let names: string[];
  try {
    names = (await ctx.readRemoteAddresses()).names;
  } catch (err) {
    if (!afterUpdate) throw err;
    ctx.log(`Could not read Anywhere addresses: ${String(err)}`);
    await ctx.skipCheckpoint("names", "Couldn't read this app's Anywhere address");
    await ctx.skipCheckpoint("update", "ntfy's Base URL stays as it is");
    return;
  }
  await ctx.emitCheckpoint("names");

  const home = trim(ctx.baseUrl);
  let plan: Plan | undefined;
  const changed = await ctx.updateAppValues!((values) => {
    const ntfy = (values.ntfy ??= {}) as NtfyValues;
    const envs = Array.isArray(ntfy.additional_envs) ? ntfy.additional_envs : [];
    const current = typeof ntfy.base_url === "string" ? ntfy.base_url : home;
    const ours = envs.find((env) => env.name === OURS_ENV)?.value;
    plan = planBaseUrl(current, names, ours, home);
    if (plan.base_url !== undefined) ntfy.base_url = plan.base_url;
    if (plan.ours !== undefined) {
      const rest = envs.filter((env) => env.name !== OURS_ENV);
      ntfy.additional_envs = plan.ours === null ? rest : [...rest, { name: OURS_ENV, value: plan.ours }];
    }
  });

  if (changed) await ctx.emitCheckpoint("update", plan!.message);
  else if (afterUpdate && names.length === 0) await ctx.skipCheckpoint("update", "ntfy has no Anywhere address, so its Base URL stays as it is");
  else await ctx.skipCheckpoint("update", plan!.message);
}
