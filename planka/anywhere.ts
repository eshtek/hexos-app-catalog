// Type imports only: each script is compiled standalone, so runtime imports of sibling files wouldn't resolve.
import type { HookContext } from "../_lib/hook_context";

/**
 * Planka takes its live connection, which carries every project and board, only from the address in
 * its Base URL. Sails, which it runs on, reads that list from an env too, and the env replaces the
 * list. So it holds the home address beside the app's Anywhere addresses, read again on each run.
 * HEXOS_ANYWHERE_ORIGINS holds only the ones HexOS put there, so an address the owner added stays.
 * A list that isn't a JSON array stops the hook before it changes anything.
 */

const ALLOWED = "sails_sockets__onlyAllowOrigins";
const OURS = "HEXOS_ANYWHERE_ORIGINS";
const HOSTNAME = /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/i;

interface Env {
  name: string;
  value: string;
}

/** Puts the names' origins into the app's values, in place of the ones put there before. */
export function withAnywhereOrigins(values: Record<string, unknown>, names: readonly string[]) {
  const app = values.planka as { base_url: string; additional_envs?: Env[] };
  const envs = app.additional_envs ?? [];
  const listIn = (name: string): string[] => JSON.parse(envs.find((env) => env.name === name)?.value ?? "[]");
  const before = listIn(OURS);
  const anywhere = names.filter((name) => HOSTNAME.test(name)).map((name) => `https://${name}`);
  if (before.length === 0 && anywhere.length === 0) return;

  const home = new URL(app.base_url).origin;
  const wanted = [...new Set([home, ...anywhere])];
  const owners = listIn(ALLOWED).filter((origin) => !before.includes(origin));
  const list = [...new Set([...wanted, ...owners])];
  const ours = anywhere.length + owners.length > 0 ? wanted.filter((origin) => !owners.includes(origin)) : [];
  const rest = envs.filter((env) => env.name !== ALLOWED && env.name !== OURS);
  app.additional_envs = [
    ...rest,
    ...(anywhere.length + owners.length > 0 ? [{ name: ALLOWED, value: JSON.stringify(list) }] : []),
    ...(ours.length > 0 ? [{ name: OURS, value: JSON.stringify(ours) }] : []),
  ];
}

export async function anywhere(ctx: HookContext) {
  await ctx.registerCheckpoints([
    { id: "names", message: "Reading this app's Anywhere addresses" },
    { id: "update", message: "Telling Planka to accept connections from them" },
  ]);
  const read = await ctx.readRemoteAddresses?.();
  if (!read || typeof ctx.updateAppValues !== "function") {
    ctx.fail("This server's HexOS needs an update before Planka can open at an Anywhere address. Try again after it updates.");
  }
  await ctx.emitCheckpoint("names");
  const changed = await ctx.updateAppValues((values) => withAnywhereOrigins(values, read.names));
  if (changed) await ctx.emitCheckpoint("update");
  else await ctx.skipCheckpoint("update", "Planka already accepts these addresses");
}
