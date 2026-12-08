// Type imports only: each script is compiled standalone, so runtime imports of sibling files wouldn't resolve.
import { X509Certificate, createPrivateKey } from "node:crypto";
import { existsSync, lstatSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";

import type { HookContext, HookInputDeclaration } from "../_lib/hook_context";

/**
 * Makes the owner's sign-in OpenCloud's administrator. OpenCloud reads the chart's admin password
 * only when it first creates its accounts. So this signs in with that saved password once through
 * OpenCloud's own login, makes the owner's account, then
 * deletes the built-in admin, so OpenCloud has one administrator with the owner's sign-in. If that's
 * refused, the built-in admin gets a long random password nobody keeps instead. Family accounts are
 * made in OpenCloud itself. A later install with another sign-in adds it as an administrator. Read
 * at OpenCloud 9.0.
 */

const CLIENT_ID = "web";

// OpenCloud serves https only, on the box's default certificate. `tls` is Bun's fetch option.
const insecure = { tls: { rejectUnauthorized: false } } as RequestInit;

type SignIn = { username: string; password: string; email?: string };
type User = { id: string; onPremisesSamAccountName: string };

function b64url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function randomPassword(length = 40): string {
  const letters = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789";
  return Array.from(crypto.getRandomValues(new Uint8Array(length)), (byte) => letters[byte % letters.length]).join("");
}

/** Signs in the way the web page does. Returns an access token, or null when the password is wrong. */
export async function login(url: string, username: string, password: string): Promise<string | null> {
  const redirect = `${url}/oidc-callback.html`;
  const scope = "openid profile email";
  const logon = await fetch(`${url}/signin/v1/identifier/_/logon`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "Kopano-Konnect-XSRF": "1", Referer: `${url}/signin/v1/identifier`, Origin: url },
    body: JSON.stringify({ params: [username, password, "1"], hello: { scope, client_id: CLIENT_ID, redirect_uri: redirect, flow: "oidc" } }),
    signal: AbortSignal.timeout(20_000),
    ...insecure,
  });
  if (logon.status === 204 || logon.status === 401 || logon.status === 403) return null;
  if (!logon.ok) throw new Error(`the sign-in page answered HTTP ${logon.status}`);
  const cookie = logon.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
  const query = new URLSearchParams({
    client_id: CLIENT_ID,
    response_type: "code",
    redirect_uri: redirect,
    scope,
    state: b64url(crypto.getRandomValues(new Uint8Array(12))),
    code_challenge: challenge,
    code_challenge_method: "S256",
    prompt: "none",
  });
  const authorize = await fetch(`${url}/signin/v1/identifier/_/authorize?${query}`, {
    headers: { Cookie: cookie },
    redirect: "manual",
    signal: AbortSignal.timeout(20_000),
    ...insecure,
  });
  const code = new URL(authorize.headers.get("location") ?? "", url).searchParams.get("code");
  if (!code) throw new Error(`the sign-in gave no code (HTTP ${authorize.status})`);
  const token = await fetch(`${url}/konnect/v1/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: redirect, client_id: CLIENT_ID, code_verifier: verifier }),
    signal: AbortSignal.timeout(20_000),
    ...insecure,
  });
  if (!token.ok) throw new Error(`the token request answered HTTP ${token.status}`);
  return ((await token.json()) as { access_token?: string }).access_token ?? null;
}

async function graph<T>(url: string, token: string, path: string, method = "GET", body?: unknown): Promise<{ status: number; data: T }> {
  const answer = await fetch(`${url}/graph${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(20_000),
    ...insecure,
  });
  const text = await answer.text();
  return { status: answer.status, data: (text ? JSON.parse(text) : {}) as T };
}

async function findUser(url: string, token: string, username: string): Promise<User | undefined> {
  const found = await graph<{ value?: User[] }>(url, token, `/v1.0/users?$search=${encodeURIComponent(`"${username}"`)}`);
  return found.data.value?.find((user) => user.onPremisesSamAccountName === username);
}

async function giveAdminRole(url: string, token: string, userId: string): Promise<void> {
  const apps = await graph<{ value?: Array<{ id: string; appRoles?: Array<{ id: string; displayName: string }> }> }>(url, token, "/v1.0/applications");
  const app = apps.data.value?.[0];
  const role = app?.appRoles?.find((each) => each.displayName === "Admin");
  if (!app || !role) throw new Error("OpenCloud lists no Admin role");
  const has = await graph<{ value?: Array<{ appRoleId: string }> }>(url, token, `/v1.0/users/${userId}/appRoleAssignments`);
  if (has.data.value?.some((assignment) => assignment.appRoleId === role.id)) return;
  const given = await graph(url, token, `/v1.0/users/${userId}/appRoleAssignments`, "POST", { principalId: userId, appRoleId: role.id, resourceId: app.id });
  if (given.status >= 300) throw new Error(`giving the Admin role answered HTTP ${given.status}`);
}

async function changeOwnPassword(url: string, token: string, current: string, next: string): Promise<void> {
  const changed = await graph(url, token, "/v1.0/me/changePassword", "POST", { currentPassword: current, newPassword: next });
  if (changed.status >= 300) throw new Error(`changing the password answered HTTP ${changed.status}`);
}

/** Makes or updates the owner's account with the Admin role, signed in as an administrator. */
async function makeAdministrator(url: string, token: string, signIn: SignIn): Promise<void> {
  const username = signIn.username.toLowerCase();
  let user = await findUser(url, token, username);
  if (user) {
    const updated = await graph(url, token, `/v1.0/users/${user.id}`, "PATCH", { passwordProfile: { password: signIn.password } });
    if (updated.status >= 300) throw new Error(`setting ${username}'s password answered HTTP ${updated.status}`);
  } else {
    const made = await graph<User & { error?: { message?: string } }>(url, token, "/v1.0/users", "POST", {
      onPremisesSamAccountName: username,
      displayName: signIn.username,
      ...(signIn.email ? { mail: signIn.email } : {}),
      passwordProfile: { password: signIn.password },
    });
    if (made.status >= 300) throw new Error(`creating ${username} answered HTTP ${made.status}: ${made.data.error?.message ?? ""}`);
    user = made.data;
  }
  await giveAdminRole(url, token, user.id);
}

/** A fresh OpenCloud: the owner's account replaces the built-in admin. */
async function replaceBuiltinAdmin(url: string, builtin: { token: string; password: string }, signIn: SignIn): Promise<void> {
  const username = signIn.username.toLowerCase();
  if (username === "admin") return changeOwnPassword(url, builtin.token, builtin.password, signIn.password);
  await makeAdministrator(url, builtin.token, signIn);
  // Only once the new administrator works does the built-in one go. It stays gone across restarts.
  const token = await login(url, username, signIn.password);
  if (!token) throw new Error(`${username} was made but can't sign in`);
  const admin = await findUser(url, token, "admin");
  const removed = admin ? await graph(url, token, `/v1.0/users/${admin.id}`, "DELETE") : { status: 204 };
  if (removed.status >= 300) await changeOwnPassword(url, builtin.token, builtin.password, randomPassword());
}

const signInQuestions: HookInputDeclaration[] = [
  { type: "question", id: "username", question: { question: "OpenCloud username", type: "text", key: "username", required: true } },
  { type: "question", id: "password", question: { question: "OpenCloud password", type: "password", key: "password", required: true } },
];

async function ask(ctx: HookContext, prompt: { title: string; description: string }): Promise<SignIn | undefined> {
  if (typeof ctx.askForInputs !== "function") return undefined;
  const answers = await ctx.askForInputs(signInQuestions, prompt).catch((error: unknown) => {
    if (error instanceof Error && error.name === "HookInputsUnanswered") return undefined;
    throw error;
  });
  const username = typeof answers?.username === "string" ? answers.username.trim() : "";
  const password = typeof answers?.password === "string" ? answers.password : "";
  return username && password ? { username, password } : undefined;
}

/** ctx.waitForApp asks over plain http, which OpenCloud answers with a 400, so this asks over https. */
async function waitForOpenCloud(ctx: HookContext, url: string, minutes: number): Promise<{ issuer: string } | { last: string }> {
  const until = Date.now() + minutes * 60_000;
  let last = "no answer";
  while (Date.now() < until) {
    try {
      const answer = await fetch(`${url}/.well-known/openid-configuration`, { signal: AbortSignal.timeout(8_000), ...insecure });
      if (answer.ok) return { issuer: ((await answer.json()) as { issuer?: string }).issuer?.replace(/\/+$/, "") || url };
      last = `HTTP ${answer.status}`;
    } catch (error) {
      last = (error as Error).message;
    }
    await ctx.sleep(5_000);
  }
  return { last };
}

/** OpenCloud's sign-in page answers before its accounts are ready, so a fresh install gets a minute or two. */
async function whenReady<T>(ctx: HookContext, step: () => Promise<T>): Promise<T> {
  let last: unknown;
  for (let attempt = 0; attempt < 12; attempt++) {
    try {
      return await step();
    } catch (error) {
      last = error;
      await ctx.sleep(10_000);
    }
  }
  throw last;
}

/** Ends the run without the sign-in it needs: a collection goes on, anywhere else it fails with this. */
function stop(ctx: HookContext, message: string): never {
  if (ctx.skip) ctx.skip(message);
  return ctx.fail(message);
}

const isBlank = (value: unknown): boolean => typeof value === "string" && value.trim() === "";

/** Whether OpenCloud answers at all. */
async function answers(url: string): Promise<boolean> {
  try {
    return (await fetch(`${url}/.well-known/openid-configuration`, { signal: AbortSignal.timeout(8_000), ...insecure })).ok;
  } catch {
    return false;
  }
}

/** A minute without an answer, so a restart of a working OpenCloud isn't taken for one that never started. */
async function neverAnswers(ctx: HookContext, url: string): Promise<boolean> {
  for (let probe = 0; probe < 6; probe++) {
    if (probe > 0) await ctx.sleep(10_000);
    if (await answers(url)) return false;
  }
  return true;
}

/** A file's bytes, or undefined when there's none. Only a file that isn't there says so: one that can't be read proves nothing. */
function readIfThere(path: string): Buffer | undefined {
  try {
    return lstatSync(path).isFile() ? readFileSync(path) : undefined;
  } catch (error) {
    if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return undefined;
    throw error;
  }
}

/** Whether a file holds the text. Bolt keeps keys as they are, so a name in the database is in the file. */
const fileHas = (path: string, text: string): boolean => readIfThere(path)?.includes(text) ?? false;

const parses = (read: () => unknown): boolean => {
  try {
    read();
    return true;
  } catch {
    return false;
  }
};

/** OpenCloud's own sign-in user, which its first start puts in its accounts before anyone can sign in. */
const hasIdpUser = (data: string): boolean => fileHas(`${data}/idm/idm.boltdb`, "uid=idp,ou=sysusers,o=libregraph-idm");

/** Accounts OpenCloud made without that user, so every sign-in answers HTTP 500. It never adds it to a database that exists. */
const accountsWithoutIdp = (data: string): boolean => readIfThere(`${data}/idm/idm.boltdb`) !== undefined && !hasIdpUser(data);

/**
 * Accounts without OpenCloud's own sign-in user while OpenCloud answers, watched for a minute. A first
 * start adds that user seconds after the database appears, so only one that stays without it for
 * three looks in a row (twenty seconds) died. A database that appears during the minute counts too.
 */
async function accountsStayWithoutIdp(ctx: HookContext, url: string, data: string): Promise<boolean> {
  let without = 0;
  for (let probe = 0; probe < 6; probe++) {
    if (probe > 0) await ctx.sleep(10_000);
    if (hasIdpUser(data)) return false;
    without = accountsWithoutIdp(data) ? without + 1 : 0;
  }
  return without >= 3 && answers(url);
}

/**
 * The search index OpenCloud makes once in bleve-v5 and opens at every start. A start that died while
 * making it leaves a store without its mapping, which OpenCloud dies on ("error parsing mapping JSON").
 */
const searchWithoutMapping = (data: string): boolean =>
  !!lstatSync(`${data}/search/bleve-v5`, { throwIfNoEntry: false })?.isDirectory() && !fileHas(`${data}/search/bleve-v5/store/root.bolt`, "_mapping");

/**
 * A certificate and key OpenCloud made for itself. It makes them only when neither is there, the
 * certificate first, so a start that died during or between the two writes leaves a pair it never
 * makes again and can't load ("failed to find any PEM data"). Both go when they don't load together.
 */
function brokenCertificate(folder: string): string[] {
  const [cert, key] = [`${folder}/server.crt`, `${folder}/server.key`];
  const [certBytes, keyBytes] = [readIfThere(cert), readIfThere(key)];
  if (!certBytes && !keyBytes) return [];
  const pairs = () => {
    if (!new X509Certificate(certBytes!).checkPrivateKey(createPrivateKey(keyBytes!))) throw new Error("the key isn't the certificate's");
  };
  if (certBytes && keyBytes && parses(pairs)) return [];
  return [certBytes && cert, keyBytes && key].filter((path): path is string => !!path);
}

/**
 * The sign-in service's own keys. Its encryption secret is made only when the file is missing, and
 * it refuses one that isn't 32 bytes. Its signing key is made again when the file is missing or empty,
 * so only one that has bytes and doesn't parse is broken.
 */
function brokenIdpKeys(idp: string): string[] {
  const broken = brokenCertificate(idp);
  const secret = readIfThere(`${idp}/encryption.key`);
  if (secret && secret.length !== 32) broken.push(`${idp}/encryption.key`);
  const signing = readIfThere(`${idp}/private-key.pem`);
  if (signing?.length && !parses(() => createPrivateKey(signing))) broken.push(`${idp}/private-key.pem`);
  return broken;
}

/** The federation stores, written once as {} and read as JSON at every start. An empty shares file reads as none. */
function brokenFederationStores(data: string): string[] {
  return (
    [
      ["ocminvites.json", false],
      ["ocmshares.json", true],
    ] as const
  )
    .map(([name, emptyReadsAsNone]) => [`${data}/storage/ocm/${name}`, emptyReadsAsNone] as const)
    .filter(([path, emptyReadsAsNone]) => {
      const text = readIfThere(path)?.toString("utf8");
      if (text === undefined || (emptyReadsAsNone && text.trim() === "")) return false;
      return !parses(() => JSON.parse(text));
    })
    .map(([path]) => path);
}

/**
 * A first start that died: a search index without its mapping and accounts without OpenCloud's own
 * sign-in user, which no one ever signed in to. A working OpenCloud has both, so it is never taken for one.
 */
export function failedFirstStart(data: string): boolean {
  return searchWithoutMapping(data) && !hasIdpUser(data);
}

/**
 * What a start that died left in OpenCloud's data folder that OpenCloud won't make again, as the paths
 * to move aside: the files above that don't load, a search index without its mapping, and accounts
 * without OpenCloud's own sign-in user. Unless OpenCloud is restarted anyway, a search index alone only
 * counts when no one ever signed in, and accounts alone don't count. A working OpenCloud has none of
 * them, so nothing of it is listed.
 */
export function leftBroken(data: string, restarting = false): string[] {
  const files = [...brokenCertificate(`${data}/proxy`), ...brokenIdpKeys(`${data}/idp`), ...brokenFederationStores(data)];
  const search = searchWithoutMapping(data);
  const accounts = hasIdpUser(data);
  if (!restarting && files.length === 0 && !(search && !accounts)) return [];
  const idm = !accounts && lstatSync(`${data}/idm`, { throwIfNoEntry: false })?.isDirectory();
  return [...(search ? [`${data}/search`] : []), ...(idm ? [`${data}/idm`] : []), ...files];
}

/** What leftBroken lists twice, ten seconds apart, so a file OpenCloud is still writing isn't taken for one a start left. */
async function stillBroken(ctx: HookContext, data: string, restarting: boolean): Promise<string[]> {
  const first = leftBroken(data, restarting);
  if (first.length === 0) return [];
  await ctx.sleep(10_000);
  const second = leftBroken(data, restarting);
  return first.filter((path) => second.includes(path));
}

function dataFolder(ctx: HookContext): string | undefined {
  const data =
    ctx.mounts.find((m) => m.containerPath === "/var/lib/opencloud") ??
    ctx.mounts.find((m) => m.hostPath.replace(/\/+$/, "").endsWith("/opencloud/data"));
  return data?.localPath;
}

/** The folders OpenCloud makes again when they're missing, whose places an empty file holds until the restart. */
const HELD = ["search", "idm"];

/** Removes the empty files that held the moved folders' places, and nothing else. */
function releasePlaces(paths: string[]): string[] {
  return paths.filter((path) => {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat?.isFile() || stat.size !== 0) return false;
    rmSync(path);
    return true;
  });
}

type Moved = { held: string[]; renamed: Array<[from: string, to: string]> };

/** Puts what was moved back, so a run that can't finish the repair leaves its marks for the next one. */
function putBack(moved: Moved): void {
  releasePlaces(moved.held);
  for (const [from, to] of moved.renamed) if (!existsSync(from)) renameSync(to, from);
}

/**
 * Renames what a failed start left to a `.broken-<time>` sibling, never deletes it. An empty file holds
 * each moved folder's place, so the restarting container can't make it again before the restart.
 * OpenCloud makes the moved files again at its next start.
 */
function moveAside(ctx: HookContext, data: string, paths: string[], hold: boolean): Moved {
  const stamp = new Date().toISOString().replace(/[-:]|\.\d+/g, "");
  const moved: Moved = { held: [], renamed: [] };
  try {
    for (const path of paths) {
      const name = path.slice(data.length + 1);
      if (lstatSync(path, { throwIfNoEntry: false })) {
        renameSync(path, `${path}.broken-${stamp}`);
        moved.renamed.push([path, `${path}.broken-${stamp}`]);
        ctx.log(`Moved OpenCloud's ${name} from a start that failed aside`);
      }
      if (hold && HELD.includes(name)) {
        writeFileSync(path, "", { flag: "wx" });
        moved.held.push(path);
      }
    }
  } catch (error) {
    putBack(moved);
    ctx.fail("HexOS couldn't move OpenCloud's failed first start aside, so OpenCloud was left as it is. Run Pre-configure OpenCloud to try again.", [
      { label: "Error", value: (error as Error).message },
    ]);
  }
  return moved;
}

const CANT_RESTART = "OpenCloud's first start failed, and this server can't restart it yet. Update HexOS, then run Pre-configure OpenCloud again.";

type Repair = { replaced?: string; firstStart: boolean };

/**
 * Moves the broken paths aside and starts OpenCloud again on a clean slate: a blank password gets a
 * random one (the update restarts it), anything else a restart. What was moved goes back when nothing
 * restarted OpenCloud. Returns undefined when nothing was changed.
 */
async function startClean(
  ctx: HookContext,
  data: string | undefined,
  broken: string[],
  saved: unknown,
  blank: boolean,
  hold = true,
): Promise<Repair | undefined> {
  if (broken.length > 0 && !blank && !ctx.restartApp) ctx.fail(CANT_RESTART);
  const moved: Moved = broken.length > 0 ? moveAside(ctx, data!, broken, hold) : { held: [], renamed: [] };
  // The next start makes OpenCloud's accounts, with the built-in admin a little after its sign-in page answers
  const firstStart = !!data && !hasIdpUser(data);
  let changed = false;
  try {
    if (blank) {
      changed = await ctx.updateAppValues!((next) => {
        const opencloud = next.opencloud as { admin_password?: unknown } | undefined;
        if (opencloud && isBlank(opencloud.admin_password)) opencloud.admin_password = randomPassword();
      });
      if (changed) ctx.log("Gave OpenCloud the first admin password its settings were missing");
    }
    if (broken.length > 0 && !changed) {
      if (!ctx.restartApp) {
        putBack(moved);
        ctx.fail(CANT_RESTART);
      }
      await ctx.restartApp();
    }
  } catch (error) {
    // Nothing restarted OpenCloud on what was moved, so it goes back for the next run to find
    if (!changed) putBack(moved);
    throw error;
  } finally {
    releasePlaces(moved.held);
  }
  if (broken.length === 0 && !changed) return undefined;
  return { replaced: changed ? (saved as string) : undefined, firstStart };
}

/**
 * Accounts a start that died made without OpenCloud's own sign-in user go aside, and OpenCloud starts
 * again to make them whole. OpenCloud is running, not restarting on its own, so nothing holds the folder's place.
 */
async function repairAccounts(ctx: HookContext, url: string, data: string | undefined): Promise<boolean> {
  if (!data || !(await accountsStayWithoutIdp(ctx, url, data))) return false;
  ctx.log("OpenCloud answers, but its accounts were made without its own sign-in user");
  await startClean(ctx, data, [`${data}/idm`], undefined, false, false);
  return true;
}

/**
 * Repairs an OpenCloud whose first start failed. Script 1.0.4 left a blank chart password on chart
 * 1.2.66 and later, which OpenCloud won't start on, and the start that died leaves files OpenCloud
 * won't make again even after a password is set. A blank password gets a random one, and what the
 * failed start left is moved aside, whatever the password is now. An OpenCloud that answers is only
 * repaired when its accounts lack its own sign-in user. Returns undefined when nothing was changed.
 */
async function repairFailedStart(ctx: HookContext, url: string): Promise<Repair | undefined> {
  if (!ctx.getAppValues) return undefined;
  const data = dataFolder(ctx);
  if (!(await neverAnswers(ctx, url))) return (await repairAccounts(ctx, url, data)) ? { firstStart: true } : undefined;
  // A run that died while it held the folders' places leaves them, and OpenCloud can't make its folders over them
  const released = !!data && releasePlaces(HELD.map((name) => `${data}/${name}`)).length > 0;
  if (released) ctx.log("Removed the empty files a stopped repair left in OpenCloud's data folder");
  const values = await whenReady(ctx, () => ctx.getAppValues!());
  const saved = (values.opencloud as { admin_password?: unknown } | undefined)?.admin_password;
  const blank = typeof saved === "string" && isBlank(saved) && !!ctx.updateAppValues;
  const broken = data ? await stillBroken(ctx, data, blank) : [];
  // Without those files OpenCloud's next start is the clean one the stopped repair was making
  if (!blank && broken.length === 0) return released ? { firstStart: !hasIdpUser(data!) } : undefined;
  if (!data && saved === "") ctx.fail("HexOS couldn't find OpenCloud's data folder, so OpenCloud was left as it is. Run Pre-configure OpenCloud to try again.");
  return startClean(ctx, data, broken, saved, blank);
}

export async function configure(ctx: HookContext): Promise<void> {
  await ctx.registerCheckpoints([
    { id: "up", message: "Waiting for OpenCloud" },
    { id: "admin", message: "Making your administrator account" },
  ]);
  if (!ctx.host || !ctx.port) ctx.fail("HexOS couldn't find OpenCloud's address on this server. Run Pre-configure OpenCloud to try again.");
  const repair = await repairFailedStart(ctx, `https://${ctx.host}:${ctx.port}`);
  // After an upgrade the hook only repairs a failed start: the sign-in is chosen at install or from the card
  if (ctx.event === "onAfterUpgrade" && !repair) {
    await ctx.skipCheckpoint("up", "OpenCloud needed no repair");
    await ctx.skipCheckpoint("admin", "OpenCloud's sign-in stays as it is");
    return;
  }
  const replaced = repair?.replaced;
  const notUp = "OpenCloud didn't start in time. Open OpenCloud in HexOS and run Pre-configure OpenCloud to try again.";
  let up = await waitForOpenCloud(ctx, `https://${ctx.host}:${ctx.port}`, repair ? 4 : 8);
  // The start right after the repair's restart can die as well and leave its files broken again, so they go aside once more
  const data = dataFolder(ctx);
  if ("last" in up && repair && data && ctx.restartApp) {
    const again = await stillBroken(ctx, data, true);
    if (again.length > 0) {
      ctx.log("OpenCloud's repaired start failed as well, so what it left goes aside too");
      await startClean(ctx, data, again, undefined, false);
      repair.firstStart ||= !hasIdpUser(data);
    }
    up = await waitForOpenCloud(ctx, `https://${ctx.host}:${ctx.port}`, 4);
  }
  if ("last" in up) ctx.fail(notUp, [{ label: "Last answer", value: up.last }]);
  // The repaired start can die while it makes the accounts too, which leaves them without OpenCloud's own sign-in user
  if (repair && (await repairAccounts(ctx, `https://${ctx.host}:${ctx.port}`, data))) {
    repair.firstStart = true;
    up = await waitForOpenCloud(ctx, `https://${ctx.host}:${ctx.port}`, 8);
    if ("last" in up) ctx.fail(notUp, [{ label: "Last answer", value: up.last }]);
  }
  await ctx.emitCheckpoint("up");
  const url = up.issuer;
  const done = `Sign in at ${url} with the sign-in you chose.`;

  // The chart's first-start password, or admin/admin on an install from before the chart took one
  const builtin = await whenReady(ctx, async () => {
    const values = ctx.getAppValues ? await ctx.getAppValues() : undefined;
    const saved = (values?.opencloud as { admin_password?: unknown } | undefined)?.admin_password;
    // A blank value is tried last, and only where OpenCloud started with it
    const tries = [typeof saved === "string" && !isBlank(saved) ? saved : "admin", "admin", replaced, saved];
    for (const password of new Set(tries.filter((value): value is string => typeof value === "string" && value !== ""))) {
      const token = await login(url, "admin", password);
      if (token) return { token, password };
    }
    // OpenCloud's first start makes the built-in admin with the new password, a little after it answers
    if (repair?.firstStart) throw new Error("OpenCloud's built-in admin isn't ready yet");
    return null;
  });
  if (builtin) {
    const signIn =
      ctx.signIn ??
      (await ask(ctx, { title: "Choose your OpenCloud sign-in", description: "OpenCloud makes this its administrator. You'll sign in to OpenCloud with it." }));
    if (!signIn) stop(ctx, "OpenCloud has no sign-in chosen yet, so it still has its default one. Open OpenCloud in HexOS and run Pre-configure OpenCloud to choose one.");
    await whenReady(ctx, () => replaceBuiltinAdmin(url, builtin, signIn));
    await ctx.emitCheckpoint("admin", done, 100);
    return;
  }

  // Run from the card, an administrator already chosen stays as it is
  if (!ctx.signIn) {
    await ctx.skipCheckpoint("admin", "OpenCloud already has its administrator");
    return;
  }
  if (await login(url, ctx.signIn.username.toLowerCase(), ctx.signIn.password)) {
    await ctx.emitCheckpoint("admin", done, 100);
    return;
  }

  // OpenCloud has accounts from before and doesn't know this sign-in, so it gets a new administrator
  const current = await ask(ctx, { title: "Sign in to OpenCloud", description: "OpenCloud already has accounts. Enter an administrator's sign-in, so yours can become an administrator too." });
  const token = current && (await login(url, current.username.toLowerCase(), current.password));
  if (!token) stop(ctx, "OpenCloud already has accounts, and HexOS couldn't sign in to add yours. Its sign-ins stay as they are.");
  await makeAdministrator(url, token, ctx.signIn);
  await ctx.emitCheckpoint("admin", done, 100);
}
