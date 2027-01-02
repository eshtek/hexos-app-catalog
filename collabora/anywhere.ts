// Type imports only: each script is compiled standalone, so runtime imports of sibling files wouldn't resolve.
import type { HookContext } from "../_lib/hook_context";

/**
 * Collabora tells Nextcloud one address for the browser to open documents at, its `server_name`, and
 * the browser loads the editor from there. At home that is `<LAN IP>:<port>` over http, which a page at
 * Nextcloud's Anywhere address can't load: the browser blocks http inside https, and away from home
 * nothing answers there. So Collabora has to announce its Anywhere address over https, and an https
 * Collabora only answers an https page around it: documents no longer open at Nextcloud's http home
 * address. OpenCloud at home lets in only the editor address it was given, so they stop there too.
 * That is a trade the owner makes, so HexOS never moves it on its own:
 *
 * - "Enable Anywhere for Collabora" (useAnywhere) is the owner's click.
 * - "Keep Anywhere working for Collabora" (follow) runs again when the names change or the setup was
 *   updated, which writes the home address back. It only follows a Collabora HexOS moved.
 * - "Use its home address" (useHome) moves it back.
 *
 * Collabora has no folder of its own, so what HexOS set is kept in an env, `HEXOS_ANYWHERE`, which a
 * script update keeps because the script's own list doesn't have it. An address the owner typed is never changed.
 *
 * Collabora lets only its own address and the files app's home address embed it. The other apps'
 * Anywhere names are beside its own, so it is also told to let those in. Read at Collabora 26.04.
 */

const MARKER = "HEXOS_ANYWHERE";
const TERMINATION = "--o:ssl.termination=";
const POLICY = "content_security_policy";
const HOSTNAME = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?){2,}$/i;

type Env = { name?: string; value?: string };
export type Values = Record<string, unknown> & {
  collabora?: { server_name?: string; extra_params?: string[]; additional_envs?: Env[] };
  network?: { certificate_id?: number | null };
};

/** The first name that is a plain hostname. */
export const nameOf = (names: readonly string[]) => names.find((name) => HOSTNAME.test(name))?.toLowerCase();

export const movedTo = (values: Values) => values.collabora?.additional_envs?.find((env) => env.name === MARKER)?.value;

/** A home address is an IP, as the script writes it, or nothing at all. */
const isHome = (serverName: string) => /^(\d+(\.\d+){3}|\[[0-9a-f:]+\])?(:\d+)?$/i.test(serverName);

// Each setting is changed where it stands, so a run with nothing new changes nothing
function withEnv(envs: Env[], name: string, value?: string): Env[] {
  if (!value) return envs.filter((env) => env.name !== name);
  if (envs.some((env) => env.name === name)) return envs.map((env) => (env.name === name ? { ...env, value } : env));
  return [...envs, { name, value }];
}

/** Lets every address beside this one embed Collabora. */
const embed = (name: string) => `frame-ancestors https://*.${name.slice(name.indexOf(".") + 1)}`;

function set(values: Values, serverName: string, https: boolean, name?: string) {
  const before = movedTo(values);
  const collabora = (values.collabora ??= {});
  collabora.server_name = serverName;
  const params = collabora.extra_params ?? [];
  const termination = TERMINATION + https;
  collabora.extra_params = params.some((param) => param.startsWith(TERMINATION))
    ? params.map((param) => (param.startsWith(TERMINATION) ? termination : param))
    : [...params, termination];
  const envs = collabora.additional_envs ?? [];
  // The owner may have a policy too, which is kept beside the part written here
  const policy = (envs.find((env) => env.name === POLICY)?.value ?? "").split(";").map((part) => part.trim());
  const kept = policy.filter((part) => part && !(before && part === embed(before)));
  collabora.additional_envs = withEnv(withEnv(envs, MARKER, name), POLICY, [...kept, ...(name ? [embed(name)] : [])].join("; "));
}

/** With its port, since TrueNAS's chart adds Collabora's own port to a name that has none. */
const publicAddress = (name: string) => `${name}:443`;
/** An address as it was set, by its name alone when it is an https one. */
const addressOf = (values: Values) => (values.collabora?.server_name ?? "").toLowerCase().replace(/:443$/, "");

export const moveTo = (values: Values, name: string) => set(values, publicAddress(name), true, name);

/** Back home. With a certificate Collabora still serves https there, as OpenCloud needs. */
export const moveHome = (values: Values, home: string) => set(values, home, !!values.network?.certificate_id);

type Plan = { skip: string } | { change: (values: Values) => void; announces: string; message: string };

const own = "Collabora uses an address of your own, so HexOS leaves it as it is";
const again = "If Nextcloud uses Collabora, it needs connecting again. Run Connect to Collabora from Nextcloud's Connections tab.";

export function planUseAnywhere(values: Values, names: readonly string[]): Plan {
  const name = nameOf(names);
  if (!name) return { skip: "Turn on HexOS Anywhere for Collabora first, then run this again" };
  const now = addressOf(values);
  if (!isHome(now) && now !== movedTo(values) && !names.some((each) => each.toLowerCase() === now)) return { skip: own };
  return { change: (next) => moveTo(next, name), announces: publicAddress(name), message: `Documents now load from https://${name}. At home, open your files app at its Anywhere address to edit. ${again} If OpenCloud uses it, run Enable Anywhere for OpenCloud from OpenCloud's page.` };
}

export function planFollow(values: Values, names: readonly string[], home: string): Plan {
  const moved = movedTo(values);
  if (!moved) return { skip: "Collabora keeps the address it has. Enable Anywhere for Collabora moves it" };
  const now = addressOf(values);
  // A script update writes the home address back, so that isn't the owner's choice
  if (!isHome(now) && now !== moved) return { skip: own };
  const name = nameOf(names);
  if (!name) return { change: (next) => moveHome(next, home), announces: home, message: "Collabora has no Anywhere address now, so documents load from its home address again." };
  return { change: (next) => moveTo(next, name), announces: publicAddress(name), message: `Documents load from https://${name}.` };
}

export function planUseHome(values: Values, names: readonly string[], home: string): Plan {
  const now = addressOf(values);
  const moved = movedTo(values);
  if (!moved && isHome(now)) return { skip: "Collabora already uses its home address" };
  if (!isHome(now) && now !== moved && !names.some((each) => each.toLowerCase() === now)) return { skip: own };
  return { change: (next) => moveHome(next, home), announces: home, message: `Documents load from Collabora's home address again, for use at home only. ${again} If you moved OpenCloud to its Anywhere address, move it back from OpenCloud's page too.` };
}

/** Whether Collabora is up and tells its visitors this address. */
async function announces(ctx: HookContext, address: string): Promise<boolean> {
  for (const scheme of ["http", "https"]) {
    const text = await fetch(`${scheme}://${ctx.host}:${ctx.port}/hosting/discovery`, {
      signal: AbortSignal.timeout(15_000),
      tls: { rejectUnauthorized: false },
    } as RequestInit).then(
      (response) => (response.ok ? response.text() : ""),
      () => "",
    );
    // Collabora leaves 443 out of what it announces
    if (text.includes(`://${address.replace(/:443$/, "")}/`)) return true;
  }
  return false;
}

async function run(ctx: HookContext, plan: (values: Values, names: readonly string[], home: string) => Plan): Promise<void> {
  await ctx.registerCheckpoints([
    { id: "read", message: "Reading Collabora's address and its Anywhere address" },
    { id: "update", message: "Updating Collabora's address" },
    { id: "confirm", message: "Checking Collabora came back" },
  ]);
  if (typeof ctx.readRemoteAddresses !== "function" || typeof ctx.updateAppValues !== "function" || typeof ctx.getAppValues !== "function") {
    ctx.fail("This server's HexOS needs an update before Collabora can use its Anywhere address. Try again after it updates.");
  }
  const { names } = await ctx.readRemoteAddresses!();
  const result = plan(((await ctx.getAppValues!()) ?? {}) as Values, names, `${ctx.host}:${ctx.port}`);
  await ctx.emitCheckpoint("read");
  if ("skip" in result) {
    await ctx.skipCheckpoint("update", result.skip);
    await ctx.skipCheckpoint("confirm");
    return;
  }
  const changed = await ctx.updateAppValues!((values) => result.change(values as Values));
  if (changed) await ctx.emitCheckpoint("update");
  else await ctx.skipCheckpoint("update", "Collabora already uses this address");
  for (let attempt = 0; attempt < 40; attempt++) {
    if (await announces(ctx, result.announces)) {
      await ctx.emitCheckpoint("confirm", result.message);
      return;
    }
    await ctx.sleep(5_000);
  }
  ctx.fail("Collabora didn't come back after its address changed. Look at its logs on the app's card.");
}

export const useAnywhere = (ctx: HookContext) => run(ctx, planUseAnywhere);
export const follow = (ctx: HookContext) => run(ctx, planFollow);
export const useHome = (ctx: HookContext) => run(ctx, planUseHome);
