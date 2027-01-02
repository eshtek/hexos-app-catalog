// Type imports only: each script is compiled standalone, so runtime imports of sibling files wouldn't resolve.
import type { HookContext } from "../_lib/hook_context";

/**
 * n8n opens at both of its addresses, but it builds every link it hands out (webhooks, forms, chats and the
 * redirect address of an account connection) from one, which is the home address until N8N_WEBHOOK_URL is set.
 * Those links then change at home too, so only the owner's click sets it, and `follow` acts only on a value
 * HexOS set. HEXOS_ANYWHERE_URL is that value: the script writes no `additional_envs`, so a script update
 * leaves both.
 */

const LINKS = "N8N_WEBHOOK_URL";
const OURS = "HEXOS_ANYWHERE_URL";
/** Each of these moves n8n's links, so one the owner set means the links are theirs. */
const OWNERS = [LINKS, "WEBHOOK_URL", "N8N_EDITOR_BASE_URL"];
const HOSTNAME = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/i;

type Env = { name: string; value: string };
type Change = (values: Record<string, unknown>, names: readonly string[]) => string;

/** The first Anywhere name that's a plain hostname, as the address n8n's links get. */
function addressOf(names: readonly string[]): string | undefined {
  const name = names.find((candidate) => HOSTNAME.test(candidate));
  return name ? `https://${name.toLowerCase()}` : undefined;
}

function read(values: Record<string, unknown>) {
  const app = values.n8n as { additional_envs?: Env[] };
  const envs = app.additional_envs ?? [];
  const mark = envs.find((env) => env.name === OURS)?.value;
  const isOurs = (env: Env) => env.name === OURS || (env.name === LINKS && env.value === mark);
  const moved = envs.some((env) => env.name === LINKS && isOurs(env));
  return { app, rest: envs.filter((env) => !isOurs(env)), moved, at: moved ? mark : undefined };
}

/** The owner's click. Each of these edits `values` and returns what the owner reads. */
export const toAnywhere: Change = (values, names) => {
  const { app, rest, at } = read(values);
  const target = addressOf(names);
  if (!target) return "Turn on HexOS Anywhere for n8n first, then run this again";
  if (rest.some((env) => OWNERS.includes(env.name))) {
    return "n8n's links use an address you set yourself in TrueNAS, so HexOS leaves it as it is";
  }
  // Writing the same address again could reorder the list, and any change restarts n8n
  if (at !== target) app.additional_envs = [...rest, { name: LINKS, value: target }, { name: OURS, value: target }];
  return `n8n's links use ${target} now. Connect accounts from there, and give each provider the new redirect address.`;
};

/** The owner's way back, also while the Anywhere address is still on. */
export const toHome: Change = (values) => {
  const { app, rest, moved } = read(values);
  if (!moved) return "n8n's links don't use an address HexOS set, so nothing changed";
  app.additional_envs = rest;
  return "n8n's links use its home address again";
};

/** The names changed: follow a rename, and go home once there is no Anywhere address. */
export const toNames: Change = (values, names) => {
  const { app, rest, moved, at } = read(values);
  if (!moved) return "n8n's links stay as they are. Enable Anywhere for n8n changes them";
  const target = addressOf(names);
  if (!target) return toHome(values, names);
  // Writing the same address again could reorder the list, and any change restarts n8n
  if (at !== target) app.additional_envs = [...rest, { name: LINKS, value: target }, { name: OURS, value: target }];
  return `n8n's links use ${target} now`;
};

async function run(ctx: HookContext, change: Change): Promise<void> {
  await ctx.registerCheckpoints([
    { id: "names", message: "Reading this app's Anywhere address" },
    { id: "update", message: "Setting the address n8n's links use" },
  ]);
  const remote = await ctx.readRemoteAddresses?.();
  if (!remote || typeof ctx.updateAppValues !== "function") {
    ctx.fail("This server's HexOS needs an update before n8n's links can use its Anywhere address. Try again after it updates.");
  }
  await ctx.emitCheckpoint("names");
  let message = "";
  const changed = await ctx.updateAppValues((values) => {
    message = change(values, remote.names);
  });
  if (changed) await ctx.emitCheckpoint("update", message);
  else await ctx.skipCheckpoint("update", message);
}

export const useAnywhere = (ctx: HookContext) => run(ctx, toAnywhere);
export const useHome = (ctx: HookContext) => run(ctx, toHome);
export const follow = (ctx: HookContext) => run(ctx, toNames);
