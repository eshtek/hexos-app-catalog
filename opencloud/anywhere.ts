// Type imports only: each script is compiled standalone, so runtime imports of sibling files wouldn't resolve.
import { isIP } from "node:net";
import { chownSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";

import type { ContextMount, HookContext } from "../_lib/hook_context";

/**
 * OpenCloud answers at one address only: its Web address (`opencloud.app_url`, the chart's OC_URL).
 * Opened at any other address it shows "Missing or invalid configuration", and its apps can't sign in.
 * So its Anywhere address only works once the Web address is that address, and then its home address
 * stops working. That is a trade the owner makes, so HexOS never moves it on its own:
 *
 * - "Enable Anywhere for OpenCloud" (useAnywhere) is the owner's click. It sets the Web address, and the
 *   linked office's address when the office has an Anywhere address too, in one update.
 * - "Keep Anywhere working for OpenCloud" (follow) runs again when the names change. It only follows
 *   an OpenCloud the owner moved, by the click or by typing the Anywhere address in the Web address.
 * - "Use its home address" (useHome) moves it back. A paused licence leaves the names on the box with
 *   no relay behind them, so follow never fires then, and this is the way home.
 *
 * OpenCloud checks a sign-in by calling its own Web address. From inside its container that went out to
 * the Anywhere relay and back, where Require sign-in refused it, so a browser past both sign-ins read
 * "Not logged in". So HexOS points the Anywhere name at OpenCloud's own container (`extra_hosts`), and
 * its sign-in service answers there on the https port (`idp.yaml` in its config folder).
 *
 * What HexOS set lives in hexos/anywhere.json in OpenCloud's data folder. Not in an env: a script
 * update writes `additional_envs` back whole. A Web address or office address the owner typed is
 * never written over: HexOS only changes an address that is a home address (an IP), one it set, or
 * one of the app's own Anywhere names.
 */

export interface AnywhereState {
  /** The Web address HexOS set. */
  url: string;
  /** The Web address before it, put back by useHome or when the names are gone. */
  previousUrl: string;
  /** The office address HexOS set, when it set one. */
  officeUrl?: string;
  /** The office address before it. */
  previousOfficeUrl?: string;
  /** Exact callback address written by HexOS on the owner's click. */
  editorCallback?: string;
}

export interface Current {
  appUrl: string;
  /** The office address, when an office is linked (`collaboration.enabled`). */
  officeUrl?: string;
}

/** What a step changes: the new addresses (absent = leave), and the state to keep (null = none). */
export interface Plan {
  appUrl?: string;
  officeUrl?: string;
  editorCallback?: string;
  state: AnywhereState | null;
  /** What the owner reads when the step ends. */
  message: string;
}

const HOSTNAME = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/i;

const trim = (url: string) => url.replace(/\/+$/, "");
export const same = (a: string | undefined, b: string | undefined) =>
  typeof a === "string" && typeof b === "string" && trim(a).toLowerCase() === trim(b).toLowerCase();

export function hostOf(url: unknown): string | undefined {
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

const ownAddress = "OpenCloud uses an address of your own, so HexOS leaves it as it is";

/**
 * The office part of a move to Anywhere: its new address and what it was, or why it stays. An office
 * address the owner typed stays theirs.
 */
function officeToAnywhere(
  current: Current,
  officeNames: readonly string[],
  state: AnywhereState | null,
  officeName: string,
): { officeUrl?: string; previousOfficeUrl?: string; note?: string } {
  if (current.officeUrl === undefined) return {};
  const target = addressOf(officeNames);
  if (!target) return { note: `Turn on HexOS Anywhere for ${officeName} too, then run this again, so documents open away from home.` };
  if (same(current.officeUrl, target)) {
    return { officeUrl: target, previousOfficeUrl: state?.officeUrl ? state.previousOfficeUrl : undefined };
  }
  const ours = state?.officeUrl !== undefined && same(current.officeUrl, state.officeUrl);
  if (ours || isHomeAddress(current.officeUrl) || isOneOf(current.officeUrl, officeNames)) {
    const previous = ours ? state!.previousOfficeUrl : isHomeAddress(current.officeUrl) ? current.officeUrl : undefined;
    return { officeUrl: target, previousOfficeUrl: previous };
  }
  return { note: `${officeName} uses an address of your own, so HexOS leaves it as it is.` };
}

const signInNote = "Use this address everywhere, at home too. OpenCloud's phone and computer apps only sign in with Require sign-in off.";

/** The owner's click: move OpenCloud, and its office when it can, to the Anywhere address. */
export function planUseAnywhere(
  current: Current,
  names: readonly string[],
  officeNames: readonly string[],
  state: AnywhereState | null,
  home: string,
  officeName = "your office app",
): Plan | { skip: string } {
  const target = addressOf(names);
  if (!target) return { skip: "Turn on HexOS Anywhere for OpenCloud first, then run this again" };
  const ours = state !== null && same(current.appUrl, state.url);
  if (!same(current.appUrl, target) && !ours && !isHomeAddress(current.appUrl) && !isOneOf(current.appUrl, names)) {
    return { skip: ownAddress };
  }
  const previousUrl = ours ? state!.previousUrl : isHomeAddress(current.appUrl) ? trim(current.appUrl) : home;
  const office = officeToAnywhere(current, officeNames, state, officeName);
  const next: AnywhereState = { url: target, previousUrl };
  if (office.officeUrl) {
    next.officeUrl = office.officeUrl;
    if (office.previousOfficeUrl) next.previousOfficeUrl = office.previousOfficeUrl;
  }
  return {
    ...(same(current.appUrl, target) ? {} : { appUrl: target }),
    ...(office.officeUrl && !same(current.officeUrl, office.officeUrl) ? { officeUrl: office.officeUrl } : {}),
    state: next,
    message: [`OpenCloud opens at ${target}.`, signInNote, office.note].filter(Boolean).join(" "),
  };
}

/**
 * The office part of a move home. Only an office address HexOS set, or with no record one of the
 * office's own Anywhere names, goes back.
 */
function officeHome(current: Current, officeNames: readonly string[], state: AnywhereState | null, officeHomeUrl: string | null) {
  if (current.officeUrl === undefined) return undefined;
  const ours = state?.officeUrl !== undefined && same(current.officeUrl, state.officeUrl);
  if (!ours && !(state?.officeUrl === undefined && isOneOf(current.officeUrl, officeNames))) return undefined;
  const back = (ours ? state!.previousOfficeUrl : undefined) ?? officeHomeUrl ?? undefined;
  return back && !same(back, current.officeUrl) ? back : undefined;
}

/** The owner's way back: OpenCloud, and the office HexOS moved, return to their home addresses. */
export function planUseHome(
  current: Current,
  names: readonly string[],
  officeNames: readonly string[],
  state: AnywhereState | null,
  home: string,
  officeHomeUrl: string | null,
): Plan | { skip: string } {
  const ours = state !== null && same(current.appUrl, state.url);
  if (!ours) {
    if (isHomeAddress(current.appUrl)) return { skip: "OpenCloud already uses its home address" };
    if (state !== null || !isOneOf(current.appUrl, names)) return { skip: ownAddress };
  }
  const back = (ours ? state!.previousUrl : undefined) ?? home;
  const officeUrl = officeHome(current, officeNames, state, officeHomeUrl);
  return {
    appUrl: back,
    ...(officeUrl ? { officeUrl } : {}),
    state: null,
    message: `OpenCloud opens at its home address again, ${back}. Devices set up with its Anywhere address need it again.`,
  };
}

/**
 * The follower, run again whenever the names change. It acts only on an OpenCloud the owner moved:
 * with no record it adopts a Web address already at the Anywhere address and changes nothing else.
 */
export function planFollow(
  current: Current,
  names: readonly string[],
  officeNames: readonly string[],
  state: AnywhereState | null,
  home: string,
  officeHomeUrl: string | null,
): Plan | { skip: string } {
  if (state === null) {
    const target = addressOf(names);
    if (target && same(current.appUrl, target)) {
      const adopted: AnywhereState = { url: target, previousUrl: home };
      const officeTarget = addressOf(officeNames);
      if (officeTarget && same(current.officeUrl, officeTarget)) adopted.officeUrl = officeTarget;
      return { state: adopted, message: `OpenCloud already opens at ${target}. HexOS keeps it up to date from now on.` };
    }
    return { skip: "OpenCloud keeps the address it has. Enable Anywhere for OpenCloud moves it" };
  }
  if (!same(current.appUrl, state.url)) {
    // The owner typed another Web address: it is theirs now, and HexOS forgets what it set
    return { state: null, message: "OpenCloud's Web address was changed by hand, so HexOS leaves it as it is." };
  }
  const target = addressOf(names);
  if (!target) return planUseHome(current, names, officeNames, state, home, officeHomeUrl);
  const next: AnywhereState = { ...state, url: target };
  let officeUrl: string | undefined;
  if (state.officeUrl !== undefined && same(current.officeUrl, state.officeUrl)) {
    const officeTarget = addressOf(officeNames);
    if (officeTarget) {
      next.officeUrl = officeTarget;
      if (!same(current.officeUrl, officeTarget)) officeUrl = officeTarget;
    } else {
      const back = state.previousOfficeUrl ?? officeHomeUrl ?? undefined;
      delete next.officeUrl;
      delete next.previousOfficeUrl;
      if (back && !same(back, current.officeUrl)) officeUrl = back;
    }
  }
  const appUrl = same(current.appUrl, target) ? undefined : target;
  if (!appUrl && !officeUrl && JSON.stringify(next) === JSON.stringify(state)) {
    return { skip: `OpenCloud already opens at ${target}` };
  }
  return { ...(appUrl ? { appUrl } : {}), ...(officeUrl ? { officeUrl } : {}), state: next, message: `OpenCloud opens at ${target}.` };
}

// ---- running on the box ----

const APPS_UID = 568;
const insecure = { tls: { rejectUnauthorized: false } } as RequestInit;
const OFFICES: Record<string, { appId: string; name: string }> = {
  collabora: { appId: "collabora", name: "Collabora" },
  eurooffice: { appId: "eurooffice-document-server", name: "Euro-Office" },
  onlyoffice: { appId: "onlyoffice-document-server", name: "ONLYOFFICE" },
};

type OpenCloudValues = { app_url?: unknown; insecure?: unknown; extra_hosts?: unknown; collaboration?: { enabled?: unknown; type?: unknown; url?: unknown; wopi_src?: unknown } };

const dataMount = (ctx: HookContext): ContextMount | undefined =>
  ctx.mounts.find((m) => m.containerPath === "/var/lib/opencloud") ??
  ctx.mounts.find((m) => m.hostPath.replace(/\/+$/, "").endsWith("/opencloud/data"));

const configMount = (ctx: HookContext): ContextMount | undefined =>
  ctx.mounts.find((m) => m.containerPath === "/etc/opencloud") ??
  ctx.mounts.find((m) => m.hostPath.replace(/\/+$/, "").endsWith("/opencloud/config"));

export interface HostEntry {
  hostname: string;
  ip_address: string;
}

const LOOPBACK = "127.0.0.1";
const isLoopback = (entry: HostEntry) => entry.ip_address === LOOPBACK;
const sameHost = (entry: HostEntry, name: string | undefined) => name !== undefined && entry.hostname.toLowerCase() === name;
const pointsHere = (hosts: readonly HostEntry[] | undefined, name: string | undefined) =>
  hosts?.some((entry) => isLoopback(entry) && sameHost(entry, name)) === true;

/** The container's host entries with `name` pointed at itself and HexOS's entries for the `former` names gone. */
export function withOwnName(hosts: readonly HostEntry[], name: string | undefined, former: readonly (string | undefined)[]): HostEntry[] {
  const kept = hosts.filter((entry) => !isLoopback(entry) || sameHost(entry, name) || !former.some((old) => sameHost(entry, old)));
  // An entry the owner made for the same name stays theirs
  return name === undefined || kept.some((entry) => sameHost(entry, name)) ? kept : [...kept, { hostname: name, ip_address: LOOPBACK }];
}

/**
 * OpenCloud's sign-in service on the https port of its own container only. A file, not
 * `additional_envs`: changing an answer rewrites that list from the script, and the name without the
 * port would leave OpenCloud unable to check any sign-in.
 */
export const SIGN_IN_SERVICE = `# Written by HexOS while OpenCloud uses its Anywhere address\nhttp:\n  addr: ${LOOPBACK}:443\n  tls: true\n`;

function readText(path: string): string | undefined {
  return existsSync(path) ? readFileSync(path, "utf-8") : undefined;
}

export function parseState(text: string | undefined): AnywhereState | null {
  if (!text) return null;
  try {
    const state = JSON.parse(text) as Partial<AnywhereState>;
    if (typeof state.url !== "string" || typeof state.previousUrl !== "string") return null;
    return {
      url: state.url,
      ...(typeof state.editorCallback === "string" ? { editorCallback: state.editorCallback } : {}),
      previousUrl: state.previousUrl,
      ...(typeof state.officeUrl === "string" ? { officeUrl: state.officeUrl } : {}),
      ...(typeof state.previousOfficeUrl === "string" ? { previousOfficeUrl: state.previousOfficeUrl } : {}),
    };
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
function writeWhole(path: string, text: string): void {
  const temporary = `${path}.hexos-tmp`;
  writeFileSync(temporary, text, { mode: 0o600 });
  chownSync(temporary, APPS_UID, APPS_UID);
  renameSync(temporary, path);
}

function writeState(folder: string, path: string, state: AnywhereState | null): void {
  if (state === null) {
    if (existsSync(path)) rmSync(path);
    return;
  }
  mkdirSync(folder, { recursive: true });
  chownSync(folder, APPS_UID, APPS_UID);
  writeWhole(path, `${JSON.stringify(state, null, 2)}\n`);
}

async function answers(url: string): Promise<boolean> {
  try {
    return (await fetch(url, { signal: AbortSignal.timeout(15_000), ...insecure })).ok;
  } catch {
    return false;
  }
}

type Planner = (
  current: Current,
  names: readonly string[],
  officeNames: readonly string[],
  state: AnywhereState | null,
  home: string,
  officeHomeUrl: string | null,
  officeName: string,
) => Plan | { skip: string };

/** Upgrade only on the owner's click. Follow an existing managed callback until either end is unlinked. */
export function withEditorCallback(
  plan: Plan | { skip: string }, state: AnywhereState | null, configured: unknown,
  linked: boolean | undefined, local: string | undefined, enable: boolean,
): Plan | { skip: string } {
  if (typeof configured !== "string") return plan;
  const owned = !!state?.editorCallback && same(configured, state.editorCallback);
  if ("skip" in plan && !state?.editorCallback) return plan;
  const next = "skip" in plan ? state : plan.state;
  const wanted = linked && next?.officeUrl && local ? local : undefined;
  const result: Plan = "skip" in plan
    ? { state: next && { ...next }, message: plan.skip }
    : { ...plan, state: next && { ...next } };
  if (result.state) delete result.state.editorCallback;
  // A skipped move claims nothing new: its message says HexOS left OpenCloud as it was
  if (wanted && (owned || (enable && !("skip" in plan) && configured === ""))) {
    if (result.state) result.state.editorCallback = wanted;
    if (!same(wanted, configured)) result.editorCallback = wanted;
  } else if (owned && (linked === false || !next?.officeUrl)) {
    result.editorCallback = "";
  } else if (owned && result.state) {
    result.state.editorCallback = configured;
  }
  const ownershipChanged = result.state?.editorCallback !== state?.editorCallback;
  return "skip" in plan && result.editorCallback === undefined && !ownershipChanged ? plan : result;
}

/** The container's host entries, or undefined on a chart from before the setting. */
const hostsOf = (values: OpenCloudValues) => (Array.isArray(values.extra_hosts) ? (values.extra_hosts as HostEntry[]) : undefined);

/** Whether OpenCloud's settings already hold every change the plan makes. */
async function landed(ctx: HookContext, plan: Plan, ownName: string | undefined): Promise<boolean> {
  const values = ((await ctx.getAppValues!())?.opencloud ?? {}) as OpenCloudValues;
  const has = (want: string | undefined, got: unknown) => want === undefined || (typeof got === "string" && same(want, got));
  return has(plan.appUrl, values.app_url) && has(plan.officeUrl, values.collaboration?.url) &&
    has(plan.editorCallback, values.collaboration?.wopi_src) &&
    (ownName === undefined || pointsHere(hostsOf(values), ownName));
}

async function run(ctx: HookContext, plan: Planner, enableCallback = false): Promise<void> {
  await ctx.registerCheckpoints([
    { id: "read", message: "Reading OpenCloud's address and its Anywhere address" },
    { id: "update", message: "Updating OpenCloud's address" },
    { id: "confirm", message: "Checking OpenCloud came back" },
  ]);
  if (typeof ctx.readRemoteAddresses !== "function" || typeof ctx.updateAppValues !== "function" || typeof ctx.getAppValues !== "function") {
    ctx.fail("This server's HexOS needs an update before OpenCloud can use its Anywhere address. Try again after it updates.");
  }
  const data = dataMount(ctx);
  if (!data) ctx.fail("HexOS couldn't find OpenCloud's data folder. Run this again.");
  const folder = `${data!.localPath}/hexos`;
  const statePath = `${folder}/anywhere.json`;

  const values = ((await ctx.getAppValues!())?.opencloud ?? {}) as OpenCloudValues;
  const collaboration = values.collaboration;
  const linked = collaboration?.enabled === true && typeof collaboration.url === "string";
  const office = linked && typeof collaboration!.type === "string" ? OFFICES[collaboration!.type] : undefined;
  const current: Current = {
    appUrl: typeof values.app_url === "string" ? values.app_url : "",
    ...(linked ? { officeUrl: collaboration!.url as string } : {}),
  };
  const names = (await ctx.readRemoteAddresses!()).names;
  const officeNames = office ? (await ctx.readRemoteAddresses!(office.appId)).names : [];
  const officeLan = office ? await ctx.getInstalledAppUrl(office.appId).catch(() => null) : null;
  const officeHomeUrl = officeLan ? trim(officeLan.replace(/^http:/, "https:")) : null;
  const home = `https://${ctx.host}:${ctx.port}`;
  const state = readState(statePath);
  await ctx.emitCheckpoint("read");

  const addressPlan = plan(current, names, officeNames, state, home, officeHomeUrl, office?.name ?? "your office app");
  const selectedOffice = "skip" in addressPlan ? current.officeUrl : addressPlan.officeUrl ?? current.officeUrl;
  const matchesEditor = office?.appId === "onlyoffice-document-server" && isOneOf(selectedOffice, officeNames);
  // An unavailable app lookup is inconclusive. Keep an existing callback until we know its link changed.
  const localEditor = matchesEditor && !officeLan ? undefined : matchesEditor;
  const ipVersion = ctx.host && isIP(ctx.host);
  const callback = ipVersion && ctx.port ? `https://${ipVersion === 6 ? `[${ctx.host}]` : ctx.host}:${ctx.port}` : undefined;
  const result = withEditorCallback(addressPlan, state, collaboration?.wopi_src, localEditor, callback, enableCallback);
  if ("skip" in result) {
    await ctx.skipCheckpoint("update", result.skip);
    await ctx.skipCheckpoint("confirm");
    return;
  }
  const hosts = hostsOf(values);
  const servicePath = configMount(ctx)?.localPath && `${configMount(ctx)!.localPath}/idp.yaml`;
  const service = servicePath ? readText(servicePath) : undefined;
  const isOurs = service === undefined || service === SIGN_IN_SERVICE;
  // The names come from the settings too: a restore can bring back a note that is missing or names an old address
  const former = [hostOf(state?.url), hostOf(current.appUrl)];
  const name = hostOf(result.appUrl ?? current.appUrl);
  // A move, and the owner's click, set the name; a follow that moves nothing keeps what is there
  const wantsName = enableCallback || result.appUrl !== undefined;
  // OpenCloud has to skip the certificate check on itself, as the script sets it, and an idp.yaml the owner wrote is theirs
  const canPoint = servicePath !== undefined && values.insecure === true && isOurs;
  const setsName = canPoint && wantsName && result.state != null;
  const leaves = former.filter((old) => old !== name || (values.insecure !== true && isOurs));
  const moveName = (entries: readonly HostEntry[]) => withOwnName(entries, setsName ? name : undefined, leaves);
  const wantedHosts = hosts && moveName(hosts);
  const nameChanges = JSON.stringify(wantedHosts) !== JSON.stringify(hosts);
  const ownName = pointsHere(wantedHosts, name) ? name : undefined;
  const writesService = ownName !== undefined && canPoint && service === undefined;
  const takeServiceBack = () => {
    if (writesService && readText(servicePath!) === SIGN_IN_SERVICE) rmSync(servicePath!, { force: true });
  };
  // Takes back only what this run wrote, and keeps it when another run already set what it says
  const takeBack = async () => {
    try {
      if (await landed(ctx, result, ownName).catch(() => false)) return;
      takeServiceBack();
      const ours = JSON.stringify(readState(statePath)) === JSON.stringify(result.state && parseState(JSON.stringify(result.state)));
      if (ours) writeState(folder, statePath, state);
    } catch {
      // The first error is the one the owner needs
    }
  };

  // The note and the file go first: when one can't be saved the run stops before OpenCloud changes, and
  // an update that fails puts both back, so the note never says HexOS set an address it didn't
  try {
    writeState(folder, statePath, result.state);
    // Before the name: OpenCloud can't check a sign-in at a name nothing answers
    if (writesService) writeWhole(servicePath!, SIGN_IN_SERVICE);
  } catch (error) {
    await takeBack();
    ctx.fail("HexOS couldn't save its files in OpenCloud's folders, so OpenCloud was left as it was. Run this again.", [
      { label: "Reason", value: error instanceof Error ? error.message : String(error) },
    ]);
  }
  let changed = false;
  if (result.appUrl !== undefined || result.officeUrl !== undefined || result.editorCallback !== undefined || nameChanges) {
    try {
      changed = await ctx.updateAppValues!((next) => {
        const opencloud = (next.opencloud ??= {}) as OpenCloudValues & Record<string, unknown>;
        if (result.editorCallback !== undefined) {
          if (!opencloud.collaboration || opencloud.collaboration.wopi_src !== collaboration?.wopi_src ||
              opencloud.collaboration.enabled !== collaboration?.enabled || opencloud.collaboration.type !== collaboration?.type ||
              opencloud.collaboration.url !== collaboration?.url || opencloud.app_url !== values.app_url) {
            throw new Error("The editor settings changed. Run this action again.");
          }
          opencloud.collaboration.wopi_src = result.editorCallback;
        }
        if (result.appUrl !== undefined) opencloud.app_url = result.appUrl;
        if (nameChanges) opencloud.extra_hosts = moveName(hostsOf(opencloud) ?? []);
        if (result.officeUrl !== undefined) opencloud.collaboration = { ...(opencloud.collaboration ?? {}), url: result.officeUrl };
      });
    } catch (error) {
      await takeBack();
      throw error;
    }
  }
  // The file stays while any name leads to the container itself, or no one could sign in after a restart.
  // Once none does, the service goes back to its own port the next time OpenCloud starts
  if (servicePath && service === SIGN_IN_SERVICE) {
    const left = hostsOf(((await ctx.getAppValues!())?.opencloud ?? {}) as OpenCloudValues);
    if (left && !left.some(isLoopback)) rmSync(servicePath, { force: true });
  }
  // An older copy of OpenCloud's folders came back without the file while its settings kept the name,
  // so no update restarts OpenCloud to read the file
  const restart = !changed && writesService;
  if (!changed && !restart) {
    await ctx.skipCheckpoint("update", result.message);
    await ctx.skipCheckpoint("confirm");
    return;
  }
  if (restart) {
    if (typeof ctx.restartApp !== "function") {
      ctx.fail("This server's HexOS can't restart OpenCloud. Stop OpenCloud and start it again, so people can sign in at its Anywhere address.");
    }
    try {
      await ctx.restartApp!();
    } catch (error) {
      // Without the file, the next run knows a restart is still needed
      takeServiceBack();
      throw error;
    }
  }
  await ctx.emitCheckpoint("update", result.message);
  for (let attempt = 0; attempt < 40; attempt++) {
    if (await answers(`${home}/.well-known/openid-configuration`)) {
      await ctx.emitCheckpoint("confirm");
      return;
    }
    await ctx.sleep(5_000);
  }
  ctx.fail("OpenCloud didn't come back after its address changed. Look at its logs on the app's card.");
}

export const useAnywhere = (ctx: HookContext) =>
  run(ctx, (current, names, officeNames, state, home, _officeHome, officeName) =>
    planUseAnywhere(current, names, officeNames, state, home, officeName), true,
  );
export const follow = (ctx: HookContext) => run(ctx, planFollow);
export const useHome = (ctx: HookContext) => run(ctx, planUseHome);
