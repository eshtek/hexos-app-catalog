import { isIP } from "node:net";

// Type imports only: each script is compiled standalone, so runtime imports of sibling files wouldn't resolve.
import type { HookContext } from "../_lib/hook_context";

/**
 * Vikunja's page calls its one address (`vikunja.url`) wherever it was opened, and a browser blocks that
 * call from the https Anywhere address to the http home address. Once Vikunja moves, a new browser can't
 * sign in at home, so only the owner's click moves it and `follow` acts only on an address HexOS set.
 * HEXOS_ANYWHERE_URL is that address: the script writes no `additional_envs`, so a script update leaves it.
 */

const OURS = "HEXOS_ANYWHERE_URL";
const HOSTNAME = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/i;

type Env = { name: string; value: string };
type Move = (values: Record<string, unknown>, names: readonly string[], home: string) => string;

const same = (a: string | undefined, b: string | undefined) =>
  a !== undefined && b !== undefined && a.replace(/\/+$/, "").toLowerCase() === b.replace(/\/+$/, "").toLowerCase();

/** The first Anywhere name that's a plain hostname, as the address Vikunja gets. */
function addressOf(names: readonly string[]): string | undefined {
  const name = names.find((candidate) => HOSTNAME.test(candidate));
  return name ? `https://${name.toLowerCase()}` : undefined;
}

/** The install writes `http://<LAN IP>:<port>`, and a server's IP can change, so any http IP counts. */
function isHome(url: string): boolean {
  if (!URL.canParse(url)) return false;
  const { protocol, hostname } = new URL(url);
  return protocol === "http:" && isIP(hostname.replace(/^\[|\]$/g, "")) !== 0;
}

function read(values: Record<string, unknown>) {
  const app = values.vikunja as { url?: string; additional_envs?: Env[] };
  const envs = app.additional_envs ?? [];
  return { app, envs, url: app.url ?? "", ours: envs.find((env) => env.name === OURS)?.value };
}

function move(values: Record<string, unknown>, url: string, ours: boolean): void {
  const { app, envs } = read(values);
  if (!same(app.url, url)) app.url = url;
  const rest = envs.filter((env) => env.name !== OURS);
  if (ours) app.additional_envs = [...rest, { name: OURS, value: url }];
  else if (rest.length !== envs.length) app.additional_envs = rest;
}

/** The owner's click. Each of these edits `values` and returns what the owner reads. */
export const toAnywhere: Move = (values, names) => {
  const { url, ours } = read(values);
  const target = addressOf(names);
  if (!target) return "Turn on HexOS Anywhere for Vikunja first, then run this again";
  if (!isHome(url) && !same(url, ours) && !names.some((name) => same(url, `https://${name}`))) {
    return "Vikunja uses an address of your own, so HexOS leaves it as it is. You can change it under Web address";
  }
  move(values, target, true);
  return `Vikunja uses ${target}. Sign in there from now on, at home too.`;
};

/** The owner's way back, also while the Anywhere address is still on. */
export const toHome: Move = (values, _names, home) => {
  if (isHome(read(values).url)) return "Vikunja already uses its home address";
  move(values, home, false);
  return `Vikunja uses its home address again, ${home}. Sign in there.`;
};

/** The names changed: follow a rename, and go home once there is no Anywhere address. */
export const toNames: Move = (values, names, home) => {
  const { url, ours } = read(values);
  if (!same(url, ours)) return "Vikunja keeps the address it has. Enable Anywhere for Vikunja moves it";
  return addressOf(names) ? toAnywhere(values, names, home) : toHome(values, names, home);
};

async function run(ctx: HookContext, change: Move): Promise<void> {
  await ctx.registerCheckpoints([
    { id: "names", message: "Reading this app's Anywhere address" },
    { id: "update", message: "Giving Vikunja its address" },
  ]);
  const remote = await ctx.readRemoteAddresses?.();
  if (!remote || typeof ctx.updateAppValues !== "function") {
    ctx.fail("This server's HexOS needs an update before Vikunja can use its Anywhere address. Try again after it updates.");
  }
  await ctx.emitCheckpoint("names");
  let message = "";
  const changed = await ctx.updateAppValues((values) => {
    message = change(values, remote.names, `http://${ctx.host}:${ctx.port}`);
  });
  if (changed) await ctx.emitCheckpoint("update", message);
  else await ctx.skipCheckpoint("update", message);
}

export const useAnywhere = (ctx: HookContext) => run(ctx, toAnywhere);
export const useHome = (ctx: HookContext) => run(ctx, toHome);
export const follow = (ctx: HookContext) => run(ctx, toNames);
