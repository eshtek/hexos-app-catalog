// Type imports only: each script is compiled standalone, so runtime imports of sibling files wouldn't resolve.
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";

import type { ContextMount, HookContext } from "../_lib/hook_context";

/**
 * Vaultwarden answers at one address only: its Domain setting (the chart's DOMAIN). Clients that
 * registered a passkey or push notifications against that address stop working if they're later
 * reached at any other one. Even so, this keeps Domain pointed at the Anywhere address whenever one
 * exists - no click needed - and puts back whatever it was once no Anywhere address is left. A
 * Domain the owner typed by hand, that isn't a home address or one of HexOS's own, is never written
 * over.
 *
 * What HexOS set lives in hexos/anywhere.json in Vaultwarden's data folder, not in Domain itself, so
 * a script update or a later run always knows what to put back.
 */

export interface AnywhereState {
  /** The Domain HexOS set. */
  domain: string;
  /** The Domain before it, put back once no Anywhere address is left. */
  previousDomain: string;
}

const HOSTNAME = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/i;

const trim = (url: string) => url.replace(/\/+$/, "");
export const same = (a: string | undefined, b: string | undefined) =>
  typeof a === "string" && typeof b === "string" && trim(a).toLowerCase() === trim(b).toLowerCase();

function hostOf(url: unknown): string | undefined {
  if (typeof url !== "string" || !URL.canParse(url)) return undefined;
  return new URL(url).hostname.toLowerCase();
}

/** A home address: an IP, as the install's default `https://<LAN IP>:<port>` is. */
export function isHomeAddress(url: unknown): boolean {
  const host = hostOf(url);
  return host !== undefined && (/^[\d.]+$/.test(host) || host.startsWith("["));
}

/** The first name that is a plain hostname, as the https address HexOS writes. */
export function addressOf(names: readonly string[]): string | undefined {
  const name = names.find((candidate) => HOSTNAME.test(candidate));
  return name ? `https://${name.toLowerCase()}` : undefined;
}

const isOneOf = (url: unknown, names: readonly string[]) => {
  const host = hostOf(url);
  return host !== undefined && names.some((name) => name.toLowerCase() === host);
};

const signInNote =
  "Passkeys and push notifications set up at one address don't work at the other, so use this address everywhere, at home too.";

/** What to write, and what to remember, for the given names and Vaultwarden's current Domain. */
export function plan(
  current: string,
  names: readonly string[],
  state: AnywhereState | null,
  home: string,
): { domain?: string; state: AnywhereState | null; message: string } {
  const target = addressOf(names);
  if (target) {
    if (same(current, target)) return { state: state ?? { domain: target, previousDomain: home }, message: `Vaultwarden already opens at ${target}.` };
    const ours = state !== null && same(current, state.domain);
    if (!ours && !isHomeAddress(current) && !isOneOf(current, names)) {
      return { state, message: "Vaultwarden uses an address of your own, so HexOS leaves it as it is." };
    }
    const previousDomain = ours ? state!.previousDomain : isHomeAddress(current) ? trim(current) : home;
    return { domain: target, state: { domain: target, previousDomain }, message: `Vaultwarden opens at ${target}. ${signInNote}` };
  }
  if (state !== null && same(current, state.domain)) {
    return {
      domain: state.previousDomain,
      state: null,
      message: `Vaultwarden opens at its home address again, ${state.previousDomain}. Passkeys and push notifications set up with its Anywhere address need setting up again.`,
    };
  }
  return { state, message: state === null ? "Vaultwarden has no Anywhere address to use yet" : "Vaultwarden already uses its home address" };
}

// ---- running on the box ----

type VaultwardenValues = { network?: { domain?: unknown } };

const dataMount = (mounts: ContextMount[]): ContextMount | undefined =>
  mounts.find((m) => m.containerPath === "/data") ?? mounts.find((m) => m.hostPath.replace(/\/+$/, "").endsWith("/vaultwarden/data"));

export function parseState(text: string | undefined): AnywhereState | null {
  if (!text) return null;
  try {
    const state = JSON.parse(text) as Partial<AnywhereState>;
    return typeof state.domain === "string" && typeof state.previousDomain === "string"
      ? { domain: state.domain, previousDomain: state.previousDomain }
      : null;
  } catch {
    return null;
  }
}

function readState(path: string): AnywhereState | null {
  try {
    return parseState(readFileSync(path, "utf-8"));
  } catch {
    return null;
  }
}

/** Written whole through a temporary file, so a stopped run never leaves half of one. */
function writeState(folder: string, path: string, state: AnywhereState | null): void {
  if (state === null) {
    if (existsSync(path)) rmSync(path);
    return;
  }
  mkdirSync(folder, { recursive: true });
  const temporary = `${path}.hexos-tmp`;
  writeFileSync(temporary, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  renameSync(temporary, path);
}

async function alive(url: string): Promise<boolean> {
  try {
    return (await fetch(`${url}/alive`, { signal: AbortSignal.timeout(15_000) })).ok;
  } catch {
    return false;
  }
}

export async function anywhere(ctx: HookContext): Promise<void> {
  await ctx.registerCheckpoints([
    { id: "read", message: "Reading Vaultwarden's address and its Anywhere address" },
    { id: "update", message: "Updating Vaultwarden's address" },
    { id: "confirm", message: "Checking Vaultwarden came back" },
  ]);
  if (typeof ctx.readRemoteAddresses !== "function" || typeof ctx.updateAppValues !== "function" || typeof ctx.getAppValues !== "function") {
    ctx.fail("This server's HexOS needs an update before Vaultwarden can use its Anywhere address. Try again after it updates.");
  }
  const data = dataMount(ctx.mounts);
  if (!data) ctx.fail("HexOS couldn't find Vaultwarden's data folder. Run this again.");
  const folder = `${data!.localPath}/hexos`;
  const statePath = `${folder}/anywhere.json`;

  const values = ((await ctx.getAppValues!())?.vaultwarden ?? {}) as VaultwardenValues;
  const current = typeof values.network?.domain === "string" ? values.network.domain : "";
  const names = (await ctx.readRemoteAddresses!()).names;
  const home = `https://${ctx.host}:${ctx.port}`;
  const state = readState(statePath);
  await ctx.emitCheckpoint("read");

  const result = plan(current, names, state, home);
  // The note goes first: a note that can't be saved stops the run before Vaultwarden changes, and
  // an update that fails puts the note back, so the note never says HexOS set an address it didn't
  try {
    writeState(folder, statePath, result.state);
  } catch (error) {
    ctx.fail("HexOS couldn't save its note in Vaultwarden's folder, so Vaultwarden was left as it was. Run this again.", [
      { label: "Reason", value: error instanceof Error ? error.message : String(error) },
    ]);
  }
  if (result.domain === undefined || same(current, result.domain)) {
    await ctx.skipCheckpoint("update", result.message);
    await ctx.skipCheckpoint("confirm");
    return;
  }
  let changed = false;
  try {
    changed = await ctx.updateAppValues!((next) => {
      const vaultwarden = (next.vaultwarden ??= {}) as VaultwardenValues & Record<string, unknown>;
      vaultwarden.network = { ...(vaultwarden.network ?? {}), domain: result.domain };
    });
  } catch (error) {
    try {
      // Take back only our own note, and keep it when another run already set what it says
      const ours = JSON.stringify(readState(statePath)) === JSON.stringify(parseState(JSON.stringify(result.state)));
      if (ours) writeState(folder, statePath, state);
    } catch {
      // The update's own error is the one the owner needs
    }
    throw error;
  }
  if (!changed) {
    await ctx.skipCheckpoint("update", result.message);
    await ctx.skipCheckpoint("confirm");
    return;
  }
  await ctx.emitCheckpoint("update", result.message);
  for (let attempt = 0; attempt < 40; attempt++) {
    if (await alive(home)) {
      await ctx.emitCheckpoint("confirm");
      return;
    }
    await ctx.sleep(5_000);
  }
  ctx.fail("Vaultwarden didn't come back after its address changed. Look at its logs on the app's card.");
}
