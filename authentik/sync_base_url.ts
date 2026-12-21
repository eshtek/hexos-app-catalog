// authentik/sync_base_url.ts
// Keeps AUTHENTIK_WEB__BASE_URL pointed at wherever this app is actually
// reachable: its HexOS Anywhere address once one is turned on, or this
// server's own LAN address otherwise. Authentik 2026.11 refuses to start
// without a Base URL, so the install question already sets the LAN address.
//
// Two hooks run this script:
// - sync-base-url: rerunsOn ["remote-address"], so the platform runs it again
//   whenever the app's Anywhere address is turned on, renamed or turned off,
//   and the owner can run it from the app's card.
// - resync-base-url: onAfterUpgrade. A script update writes additional_envs
//   back whole, which puts Base URL back to the install question's answer, so
//   this moves it to the Anywhere address again. (A remote-address hook may
//   only have userAction as its event, so this has to be a hook of its own.)
//
// An address the owner typed (their own domain in front of Authentik) is
// never written over. HexOS only changes a Base URL that is:
// - empty, or a home address (an IP, which is what the install question sets),
// - one of the app's current Anywhere addresses, or
// - the Anywhere address HexOS itself set last time, kept in HEXOS_ANYWHERE_BASE_URL
//   so a renamed or turned-off address is still recognised as HexOS's own.
//   That marker lives in additional_envs too, so a script update clears it
//   along with the Base URL it describes: the two always go together.
//
// Type imports only: each script is compiled standalone.
import { isIP } from "node:net";

import type { HookContext } from "../_lib/hook_context";

export const ENV_NAME = "AUTHENTIK_WEB__BASE_URL";
export const MARKER_NAME = "HEXOS_ANYWHERE_BASE_URL";

type Env = { name?: string; value?: string };

export interface Plan {
  /** The Base URL to write, or null to leave it as it is. */
  target: string | null;
  /** The marker to keep: the Anywhere address HexOS set, null to remove it, undefined to leave it. */
  marker?: string | null;
  /** What the owner reads when the step ends. */
  message: string;
  /** True when HexOS left the Base URL alone. */
  left?: boolean;
}

const trim = (url: string) => url.trim().replace(/\/+$/, "");
const same = (a: string | undefined, b: string | undefined) =>
  typeof a === "string" && typeof b === "string" && a.trim() !== "" && trim(a).toLowerCase() === trim(b).toLowerCase();

/** A URL whose host is an IP address: a home address, as the install question's default is. */
export function isHomeAddress(url: string): boolean {
  try {
    const host = new URL(url).hostname.replace(/^\[|\]$/g, "");
    return isIP(host) !== 0;
  } catch {
    return false;
  }
}

/** Decide what Base URL should be, from what it is now and the app's Anywhere names. */
export function planBaseUrl(opts: {
  current?: string;
  marker?: string;
  names: string[];
  lanUrl: string;
}): Plan {
  const current = opts.current?.trim() ?? "";
  const anywhere = opts.names.length > 0 ? `https://${opts.names[0]}` : null;

  const ours =
    current === "" ||
    isHomeAddress(current) ||
    same(current, opts.marker) ||
    opts.names.some((name) => same(current, `https://${name}`));

  if (!ours) {
    return {
      target: null,
      marker: null,
      left: true,
      message: `Base URL is ${current}, an address you set, so it was left as it is`,
    };
  }

  if (anywhere) {
    return { target: anywhere, marker: anywhere, message: `Base URL set to ${anywhere}` };
  }

  if (!opts.lanUrl) {
    return { target: null, left: true, message: "No address available yet" };
  }
  return { target: opts.lanUrl, marker: null, message: `Base URL set to ${opts.lanUrl}` };
}

function setEnv(envs: Env[], name: string, value: string | null): void {
  const index = envs.findIndex((e) => e?.name === name);
  if (value === null) {
    if (index >= 0) envs.splice(index, 1);
  } else if (index >= 0) {
    envs[index].value = value;
  } else {
    envs.push({ name, value });
  }
}

export async function run(ctx: HookContext): Promise<void> {
  await ctx.registerCheckpoints([{ id: "base-url", message: "Checking Base URL" }]);

  if (!ctx.readRemoteAddresses || !ctx.updateAppValues) {
    await ctx.skipCheckpoint?.("base-url", "This HexOS version can't update Base URL from a hook");
    return;
  }

  // Without the names, HexOS can't tell whether Anywhere is on, so it changes nothing rather than
  // guess: moving an app that has an Anywhere address back home would break it for remote devices.
  let names: string[];
  try {
    ({ names } = await ctx.readRemoteAddresses());
  } catch (err) {
    ctx.log(`Could not read Anywhere addresses: ${String(err)}`);
    await ctx.skipCheckpoint?.("base-url", "Couldn't read the Anywhere address, so Base URL was left as it is");
    return;
  }

  let plan: Plan | null = null;
  const changed = await ctx.updateAppValues((values) => {
    const authentik = ((values as Record<string, unknown>).authentik ??= {}) as { additional_envs?: Env[] };
    const envs = (authentik.additional_envs ??= []);
    plan = planBaseUrl({
      current: envs.find((e) => e?.name === ENV_NAME)?.value,
      marker: envs.find((e) => e?.name === MARKER_NAME)?.value,
      names,
      lanUrl: ctx.baseUrl,
    });
    if (plan.target !== null) setEnv(envs, ENV_NAME, plan.target);
    if (plan.marker !== undefined) setEnv(envs, MARKER_NAME, plan.marker);
  });

  const result = plan as Plan | null;
  if (!result) {
    await ctx.skipCheckpoint?.("base-url", "Couldn't read Authentik's settings");
    return;
  }
  if (result.left) {
    await ctx.skipCheckpoint?.("base-url", result.message);
    return;
  }
  await ctx.emitCheckpoint(
    "base-url",
    changed ? result.message : `Base URL already ${result.target}`,
  );
}
