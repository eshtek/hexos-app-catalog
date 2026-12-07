// Type imports only: each script is compiled standalone, so runtime imports of sibling files wouldn't resolve.
import { readFileSync, writeFileSync } from "node:fs";

import type { HookContext } from "../_lib/hook_context";

/**
 * Gives a chat app private web search through SearXNG: Open WebUI (read at 0.12), AnythingLLM
 * (read at 1.19) and Vane (read at 1.12.2). SearXNG answers only html until its settings allow
 * json, and reads them at its start, so each link first adds json to settings.yml in its own folder
 * and restarts it.
 */

/** json among the formats, as a list item (quoted or not) or inside a one-line list. */
const ALLOWS_JSON = /^\s+- ["']?json["']?\s*(#.*)?$|^\s+formats:\s*\[[^\]#]*\bjson\b[^\]#]*\]/m;

const FORMATS = "search:\n  formats:\n    - html\n    - json\n";

/** Lets SearXNG answer json, the one format a chat app's search reads. */
async function allowJson(ctx: HookContext, app: string) {
  const config = ctx.mounts.find((mount) => mount.containerPath === "/etc/searxng") ?? ctx.mounts.find((mount) => mount.hostPath.endsWith("/searxng/config"));
  if (!config) ctx.fail("HexOS couldn't find SearXNG's settings folder");
  const path = `${config.localPath}/settings.yml`;
  const settings = readFileSync(path, "utf-8");
  if (ALLOWS_JSON.test(settings)) {
    await ctx.skipCheckpoint("formats", `SearXNG already answers ${app}`);
    return;
  }
  if (/^search:/m.test(settings)) ctx.fail(`SearXNG's settings already have a search section. Add json to its formats there, then run this again.`);
  if (typeof ctx.restartApp !== "function") ctx.fail("This server's HexOS needs an update first. Try again after it updates.");
  writeFileSync(path, `${settings.trimEnd()}\n\n${FORMATS}`);
  await ctx.restartApp();
  await ctx.waitForApp("/healthz", { maxAttempts: 30 });
  await ctx.emitCheckpoint("formats");
}

type SignInResult = { token: string } | { refused: string } | { unreachable: string };

const reasonOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Ends the link for something only the owner can change, so a collection doesn't offer Try again. */
function refuse(ctx: HookContext, message: string, context?: Array<{ label: string; value: string }>): never {
  if (ctx.skip) ctx.skip(message, context);
  return ctx.fail(message, context);
}

/** A token, or whether Open WebUI said no or didn't answer at all. */
async function signIn(url: string, email: string, password: string): Promise<SignInResult> {
  const response = await fetch(`${url}/api/v1/auths/signin`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, password }),
    signal: AbortSignal.timeout(30_000),
  }).catch((error: unknown) => new Error(reasonOf(error)));
  if (response instanceof Error) return { unreachable: response.message };
  if (!response.ok) return { refused: `${response.status} ${(await response.text().catch(() => "")).slice(0, 200)}` };
  const body = (await response.json().catch(() => undefined)) as { token?: string; next_step?: string } | undefined;
  if (body?.token) return { token: body.token };
  // A second step (two-factor), or an account an administrator hasn't approved yet
  return { refused: body?.next_step ? `Open WebUI asks this account for another step: ${body.next_step}` : "Open WebUI gave no token" };
}

function unreachable(ctx: HookContext, reason: string): never {
  return ctx.fail("Open WebUI stopped answering while HexOS signed in. Run this again.", [{ label: "Reason", value: reason }]);
}

/** Waits a little for an app that may still be starting: Open WebUI turns away every sign-in until it's up. */
async function appAnswers(ctx: HookContext, url: string, path: string): Promise<boolean> {
  for (let attempt = 0; attempt < 10; attempt++) {
    const response = await fetch(`${url}${path}`, { signal: AbortSignal.timeout(5_000) }).catch(() => undefined);
    await response?.body?.cancel();
    if (response?.ok) return true;
    await ctx.sleep(5_000);
  }
  return false;
}

/** The owner's answers, or undefined when they skip, the wait runs out, or this HexOS can't ask. */
async function askAccount(ctx: HookContext): Promise<{ email: string; password: string } | undefined> {
  if (typeof ctx.askForInputs !== "function") return undefined;
  const answers = await ctx
    .askForInputs(
      [
        { type: "question", id: "email", question: { question: "Open WebUI email", type: "text", key: "email", required: true } },
        { type: "question", id: "password", question: { question: "Open WebUI password", type: "password", key: "password", required: true } },
      ],
      { title: "Sign in to Open WebUI", description: "Enter an administrator's sign-in, so HexOS can turn on web search." },
    )
    .catch((error: unknown) => {
      if (error instanceof Error && error.name === "HookInputsUnanswered") return undefined;
      throw error;
    });
  const email = String(answers?.email ?? "").trim();
  const password = String(answers?.password ?? "");
  return email && password ? { email, password } : undefined;
}

/** An administrator's token: the run's sign-in, else the owner's, asked for. */
async function adminToken(ctx: HookContext, url: string): Promise<string> {
  if (!(await appAnswers(ctx, url, "/health"))) ctx.fail("Open WebUI isn't answering yet. Wait a minute for it to start, then run this again.");
  // One the owner already had in a collection run never took the run's sign-in, so it isn't tried
  if (ctx.signIn?.email && !ctx.keptApps?.includes(ctx.linkedApp?.("open-webui")?.name ?? "open-webui")) {
    const result = await signIn(url, ctx.signIn.email, ctx.signIn.password);
    if ("token" in result) return result.token;
    if ("unreachable" in result) unreachable(ctx, result.unreachable);
    // An Open WebUI the owner had before keeps the account they made, so they're asked for it
  }
  const account = await askAccount(ctx);
  if (!account) refuse(ctx, "HexOS needs an Open WebUI administrator's sign-in to turn on web search. Run this again to give it.");
  const result = await signIn(url, account.email, account.password);
  if ("unreachable" in result) unreachable(ctx, result.unreachable);
  if ("refused" in result) ctx.fail("Open WebUI didn't accept that sign-in. Run this again.", [{ label: "Reason", value: result.refused }]);
  return result.token;
}

/** Turns on web search through Open WebUI's API, which takes an administrator's sign-in: the run's, or the owner's when asked. */
export async function openWebui(ctx: HookContext) {
  await ctx.registerCheckpoints([
    { id: "formats", message: "Letting SearXNG answer Open WebUI" },
    { id: "configure", message: "Turning on web search in Open WebUI" },
  ]);
  const url = await ctx.getInstalledAppUrl("open-webui");
  if (!url) ctx.fail("Open WebUI isn't installed, or HexOS can't find its port");
  await allowJson(ctx, "Open WebUI");

  const token = await adminToken(ctx, url);
  const headers = { "Content-Type": "application/json", Authorization: `Bearer ${token}` };
  const current = (await fetch(`${url}/api/v1/retrieval/config`, { headers, signal: AbortSignal.timeout(30_000) })
    .then((response) => response.json())
    .catch((error: unknown) => new Error(reasonOf(error)))) as { web?: Record<string, unknown> } | Error;
  if (current instanceof Error) ctx.fail("Open WebUI stopped answering. Run this again.", [{ label: "Reason", value: current.message }]);
  const response = await fetch(`${url}/api/v1/retrieval/config/update`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      web: { ...current.web, ENABLE_WEB_SEARCH: true, WEB_SEARCH_ENGINE: "searxng", SEARXNG_QUERY_URL: `${ctx.baseUrl}/search?q=<query>` },
    }),
    signal: AbortSignal.timeout(30_000),
  }).catch((error: unknown) => new Error(reasonOf(error)));
  if (response instanceof Error) ctx.fail("Open WebUI stopped answering. Run this again.", [{ label: "Reason", value: response.message }]);
  if (!response.ok) ctx.fail("Open WebUI didn't turn on web search", [{ label: "Reason", value: (await response.text()).slice(0, 200) }]);
  await ctx.emitCheckpoint("configure");
}

/**
 * Points AnythingLLM's Web Search skill, on from its first start, at SearXNG instead of the
 * keyless You.com tier it uses with no engine chosen. It adds the query and json to the address
 * itself. The settings take no sign-in on a fresh AnythingLLM; one given a password refuses them,
 * and the owner picks SearXNG under Agent Skills.
 */
export async function anythingLlm(ctx: HookContext) {
  await ctx.registerCheckpoints([
    { id: "formats", message: "Letting SearXNG answer AnythingLLM" },
    { id: "configure", message: "Turning on private web search in AnythingLLM" },
  ]);
  const url = await ctx.getInstalledAppUrl("anything-llm");
  if (!url) ctx.fail("AnythingLLM isn't installed, or HexOS can't find its port");
  await allowJson(ctx, "AnythingLLM");

  const send = (path: string, body: Record<string, string>) =>
    fetch(`${url}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
  const refused = (response: Response) =>
    ctx.fail(
      response.status === 401 || response.status === 403
        ? `AnythingLLM has a password, so HexOS can't change its settings. In AnythingLLM, open Agent Skills, then Web Search, choose SearXNG and enter ${ctx.baseUrl}/search`
        : "AnythingLLM didn't take SearXNG's address",
      [{ label: "Reason", value: `${response.status} ${response.statusText}` }],
    );
  // The address first, so the engine is never chosen without one to search
  const address = await send("/api/system/update-env", { AgentSearXNGApiUrl: `${ctx.baseUrl}/search` });
  if (!address.ok) refused(address);
  const engine = await send("/api/admin/system-preferences", { agent_search_provider: "searxng-engine" });
  if (!engine.ok) refused(engine);
  await ctx.emitCheckpoint("configure");
}

/**
 * Points Vane's search at SearXNG. Vane reads SearXNG's address from its env only while it has
 * none, so a SearXNG that moved needs the API, which takes no sign-in. Vane adds the search path
 * and json to the address itself.
 */
export async function vane(ctx: HookContext) {
  await ctx.registerCheckpoints([
    { id: "formats", message: "Letting SearXNG answer Vane" },
    { id: "configure", message: "Pointing Vane's search at SearXNG" },
  ]);
  const url = await ctx.getInstalledAppUrl("vane");
  if (!url) ctx.fail("Vane isn't installed, or HexOS can't find its port");
  await allowJson(ctx, "Vane");

  // Vane may have been installed a moment ago. Its page, not /api/providers, which waits on every
  // connection, so one that's switched off holds it up
  if (!(await appAnswers(ctx, url, "/"))) ctx.fail("Vane isn't answering yet. Wait a minute for it to start, then run this again.");
  const response = await fetch(`${url}/api/config`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ key: "search.searxngURL", value: ctx.baseUrl }),
    signal: AbortSignal.timeout(30_000),
  }).catch((error: unknown) => new Error(reasonOf(error)));
  if (response instanceof Error) ctx.fail("Vane stopped answering. Run this again.", [{ label: "Reason", value: response.message }]);
  if (!response.ok) ctx.fail("Vane didn't take SearXNG's address", [{ label: "Reason", value: `${response.status} ${(await response.text().catch(() => "")).slice(0, 200)}` }]);
  await ctx.emitCheckpoint("configure");
}
